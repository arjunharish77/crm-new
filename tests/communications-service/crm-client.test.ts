import { describe, expect, it } from "vitest";
import { z } from "zod";
import { verifyCommRequest } from "../../packages/communication-contracts/src/signature";
import { COMM_INTERNAL_MAX_BODY_BYTES, PingResponse } from "../../packages/communication-contracts/src/index";
import { createCrmClient, createCrmPingCheck } from "../../apps/communications/src/crm-client";

// Communications P1 WP-3: the sender's signed CRM client and its crm_ping readiness check, against
// stand-in fetch functions (no network).
const current = { id: "k2", secret: "SenderCurrentSecret-".padEnd(48, "c") };
const keys = { current, previous: null };
const okPing = { ok: true, version: "sha-abc1234", contractVersion: 1, serverTime: "2026-12-13T10:00:00.000Z" };

type Seen = { url: string; init: RequestInit };
function standIn(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fn = (async (url: URL | string, init: RequestInit) => {
    const entry = { url: String(url), init };
    seen.push(entry);
    return respond(entry);
  }) as unknown as typeof fetch;
  return { fn, seen };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("createCrmClient", () => {
  it("signs POST path + body with the current key; the CRM-side verifier accepts exactly that", async () => {
    const crm = standIn(() => json(200, okPing));
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: crm.fn });
    const result = await client.call("ping", { contractVersion: 1 }, PingResponse, { requestId: "req-abcdefgh" });
    expect(result).toEqual({ ok: true, status: 200, data: okPing });
    const { url, init } = crm.seen[0];
    expect(url).toBe("http://web:3000/api/internal/communications/ping");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-request-id"]).toBe("req-abcdefgh");
    const verdict = await verifyCommRequest(headers["x-comm-signature"], { method: "POST", path: "/api/internal/communications/ping", body: String(init.body) }, { current }, async () => true);
    expect(verdict).toMatchObject({ ok: true, keyId: "k2" });
    expect(JSON.stringify(result)).not.toContain(current.secret);
  });

  it("refuses locally: no keys, an invalid operation name, a body over the CRM's 256 KiB limit", async () => {
    const crm = standIn(() => json(200, okPing));
    expect(await createCrmClient({ baseUrl: "http://web:3000", keys: () => null, fetch: crm.fn }).call("ping", {}, PingResponse)).toEqual({ ok: false, code: "CRM_KEYS_UNAVAILABLE" });
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: crm.fn });
    expect(await client.call("../voice-bot", {}, PingResponse)).toEqual({ ok: false, code: "CRM_REQUEST_INVALID" });
    expect(await client.call("ping", { pad: "x".repeat(COMM_INTERNAL_MAX_BODY_BYTES) }, PingResponse)).toEqual({ ok: false, code: "CRM_REQUEST_TOO_LARGE" });
    expect(crm.seen).toHaveLength(0);
  });

  it("maps transport and HTTP failures to stable codes", async () => {
    const run = (respond: () => Response | Promise<Response>, timeoutMs?: number) =>
      createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: standIn(respond).fn, timeoutMs }).call("ping", { contractVersion: 1 }, PingResponse);
    expect(await run(() => { throw new TypeError("fetch failed"); })).toEqual({ ok: false, code: "CRM_UNREACHABLE" });
    expect(await run(() => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); })).toEqual({ ok: false, code: "CRM_TIMEOUT" });
    expect(await run(() => json(404, { error: "NOT_FOUND", requestId: "r" }))).toEqual({ ok: false, code: "CRM_NOT_FOUND", status: 404, crmError: "NOT_FOUND" });
    expect(await run(() => new Response("<html>404</html>", { status: 404 }))).toEqual({ ok: false, code: "CRM_NOT_FOUND", status: 404 });
    expect(await run(() => json(503, { error: "NONCE_STORE_UNAVAILABLE" }))).toEqual({ ok: false, code: "CRM_UNAVAILABLE", status: 503, crmError: "NONCE_STORE_UNAVAILABLE" });
    expect(await run(() => json(400, { error: "INVALID_REQUEST" }))).toMatchObject({ ok: false, code: "CRM_REJECTED", crmError: "INVALID_REQUEST" });
    // An operation's own refusal (WP-5) is surfaced too; an unknown code is not.
    expect(await run(() => json(409, { error: "CLAIM_SUPERSEDED" }))).toEqual({ ok: false, code: "CRM_REJECTED", status: 409, crmError: "CLAIM_SUPERSEDED" });
    expect(await run(() => json(409, { error: "OUTCOME_CONFLICT" }))).toEqual({ ok: false, code: "CRM_REJECTED", status: 409, crmError: "OUTCOME_CONFLICT" });
    expect(await run(() => json(409, { error: "SOMETHING_ELSE" }))).toEqual({ ok: false, code: "CRM_REJECTED", status: 409 });
    expect(await run(() => json(200, { ...okPing, extra: 1 }))).toEqual({ ok: false, code: "CRM_BAD_RESPONSE", status: 200 });
    expect(await run(() => new Response("not json", { status: 200 }))).toEqual({ ok: false, code: "CRM_BAD_RESPONSE", status: 200 });
  });

  it("really times out a hanging CRM", async () => {
    const hanging = ((_url: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as unknown as typeof fetch;
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: hanging, timeoutMs: 50 });
    expect(await client.call("ping", { contractVersion: 1 }, PingResponse)).toEqual({ ok: false, code: "CRM_TIMEOUT" });
  });

  it("uses only the base URL's origin for the signed path", async () => {
    const crm = standIn(() => json(200, { ok: true }));
    await createCrmClient({ baseUrl: "http://web:3000/ignored", keys: () => keys, fetch: crm.fn }).call("claim", {}, z.object({ ok: z.boolean() }));
    expect(crm.seen[0].url).toBe("http://web:3000/api/internal/communications/claim");
  });
});

describe("createCrmPingCheck", () => {
  it("ready on a valid ping; failure codes pass through; a success is cached briefly, a failure never", async () => {
    let status = 200;
    const crm = standIn(() => (status === 200 ? json(200, okPing) : json(status, { error: "NOT_FOUND" })));
    let clock = 0;
    const check = createCrmPingCheck(createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: crm.fn }), { cacheMs: 10_000, now: () => clock });
    status = 404;
    expect(await check()).toEqual({ ok: false, code: "CRM_NOT_FOUND" });
    expect(await check()).toEqual({ ok: false, code: "CRM_NOT_FOUND" });
    expect(crm.seen).toHaveLength(2);
    status = 200;
    expect(await check()).toEqual({ ok: true });
    clock = 5_000;
    expect(await check()).toEqual({ ok: true });
    expect(crm.seen).toHaveLength(3); // cached
    clock = 20_000;
    status = 404;
    expect(await check()).toEqual({ ok: false, code: "CRM_NOT_FOUND" });
  });
});
