import { createHash, createHmac } from "crypto";
import { readFileSync } from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PingRequest } from "@comm/contracts/envelopes";
import { COMM_INTERNAL_MAX_BODY_BYTES } from "@comm/contracts/internal-api";
import { signCommRequest, type CommSigningKey } from "@comm/contracts/signature";
import { commInternalRoute, type CommInternalRouteOptions } from "@/lib/server/comm-internal-route";

// Communications P1 WP-3 (p1-1 Task P1-1.6): the signed internal route wrapper, with real crypto
// and an in-memory nonce store standing in for CommServiceNonce (the PG16 uniqueness proof is
// scripts/comm-internal-nonce-smoke.ts).
const current: CommSigningKey = { id: "k2", secret: "CurrentSigningSecret-".padEnd(48, "c") };
const previous: CommSigningKey = { id: "k1", secret: "PreviousSigningSecret-".padEnd(48, "p") };
const PATH = "/api/internal/communications/ping";
const BODY = JSON.stringify({ contractVersion: 1 });

function memoryNonceStore() {
  const seen = new Set<string>();
  const calls: string[] = [];
  return {
    calls,
    remember: async (keyId: string, nonce: string) => {
      calls.push(`${keyId}:${nonce}`);
      if (seen.has(`${keyId}:${nonce}`)) return false;
      seen.add(`${keyId}:${nonce}`);
      return true;
    },
  };
}

function build(options: { header?: string | null; body?: string; method?: string; url?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
  if (options.header !== null) headers["x-comm-signature"] = options.header ?? signCommRequest(current, { method: "POST", path: PATH, body: options.body ?? BODY });
  return new Request(options.url ?? `http://web:3000${PATH}`, { method: options.method ?? "POST", body: options.body ?? BODY, headers });
}

let logs: string[];
let store: ReturnType<typeof memoryNonceStore>;
type Handler = (body: any, context: any) => Promise<Record<string, unknown> | Response>;
let handler: ReturnType<typeof vi.fn<Handler>>;
beforeEach(() => {
  logs = [];
  for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  store = memoryNonceStore();
  handler = vi.fn<Handler>(async () => ({ ok: true }));
});
afterEach(() => vi.restoreAllMocks());

const options = (overrides: CommInternalRouteOptions = {}): CommInternalRouteOptions => ({
  enabled: true,
  keys: () => ({ ok: true, keys: { current, previous } }),
  rememberNonce: store.remember,
  ...overrides,
});
const call = (request: Request, overrides: CommInternalRouteOptions = {}, schema: z.ZodType<any> = PingRequest) =>
  commInternalRoute(request, schema, handler, options(overrides));

async function expectNotFound(response: Response) {
  expect(response.status).toBe(404);
  const body = await response.json();
  expect(Object.keys(body).sort()).toEqual(["error", "requestId"]);
  expect(body.error).toBe("NOT_FOUND");
  expect(handler).not.toHaveBeenCalled();
  return body;
}

describe("commInternalRoute: accepted requests", () => {
  it("a fresh request signed with the current key reaches the handler, with no-store and a request id", async () => {
    const response = await call(build({ headers: { "x-request-id": "req-12345678" } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe("req-12345678");
    expect(handler).toHaveBeenCalledWith({ contractVersion: 1 }, { requestId: "req-12345678", keyId: "k2", path: PATH });
    expect(store.calls).toHaveLength(1);
  });

  it("previous-key grace: a request signed with the previous key is accepted during rotation (and logged by key id only)", async () => {
    const header = signCommRequest(previous, { method: "POST", path: PATH, body: BODY });
    const response = await call(build({ header }));
    expect(response.status).toBe(200);
    expect(logs.some(line => line.includes("comm_internal.previous_key_used") && line.includes('"keyId":"k1"'))).toBe(true);
    // Once the previous key is removed from the CRM file, the same kind of request is refused.
    handler.mockClear();
    const after = await call(build({ header: signCommRequest(previous, { method: "POST", path: PATH, body: BODY }) }), { keys: () => ({ ok: true, keys: { current, previous: null } }) });
    await expectNotFound(after);
  });
});

describe("commInternalRoute: refusals are a uniform 404 and never reach the handler", () => {
  it("flag off -> 404 even with a valid signature, and the nonce store is not touched", async () => {
    await expectNotFound(await call(build(), { enabled: false }));
    expect(store.calls).toHaveLength(0);
    expect(logs).toEqual([]); // the disabled state is normal: no log line
  });

  it("missing header, malformed header, unknown key id", async () => {
    await expectNotFound(await call(build({ header: null })));
    await expectNotFound(await call(build({ header: "k=k2,t=1,n=short,v1=zz" })));
    const stranger = signCommRequest({ id: "k9", secret: "x".repeat(48) }, { method: "POST", path: PATH, body: BODY });
    await expectNotFound(await call(build({ header: stranger })));
    expect(store.calls).toHaveLength(0);
  });

  it("expired: a timestamp 61 s old (or ahead) is refused", async () => {
    const now = Math.floor(Date.now() / 1000);
    await expectNotFound(await call(build({ header: signCommRequest(current, { method: "POST", path: PATH, body: BODY }, { timestamp: now - 61 }) })));
    await expectNotFound(await call(build({ header: signCommRequest(current, { method: "POST", path: PATH, body: BODY }, { timestamp: now + 61 }) })));
    expect(logs.filter(line => line.includes('"reason":"STALE"'))).toHaveLength(2);
  });

  it("tampered body, a signature for another path, another method", async () => {
    const header = signCommRequest(current, { method: "POST", path: PATH, body: BODY });
    await expectNotFound(await call(build({ header, body: JSON.stringify({ contractVersion: 1, x: 1 }) })));
    const forClaim = signCommRequest(current, { method: "POST", path: "/api/internal/communications/claim", body: BODY });
    await expectNotFound(await call(build({ header: forClaim })));
    await expectNotFound(await call(build({ method: "PUT" })));
  });

  it("wrong audience: an HMAC over the same request with another audience constant (e.g. a voice-bot style signature) fails", async () => {
    const t = Math.floor(Date.now() / 1000);
    const n = "nonce-wrongaudience01";
    const hash = createHash("sha256").update(BODY).digest("hex");
    const v1 = createHmac("sha256", current.secret).update(`crm-internal-voice.${t}.${n}.POST.${PATH}.${hash}`).digest("hex");
    await expectNotFound(await call(build({ header: `k=${current.id},t=${t},n=${n},v1=${v1}` })));
    expect(logs.some(line => line.includes('"reason":"BAD_SIGNATURE"'))).toBe(true);
  });

  it("audience by path: outside /api/internal/communications/ or with a query string", async () => {
    const other = "/api/internal/voice-bot/sessions/claim";
    await expectNotFound(await call(build({ url: `http://web:3000${other}`, header: signCommRequest(current, { method: "POST", path: other, body: BODY }) })));
    await expectNotFound(await call(build({ url: `http://web:3000${PATH}?x=1` })));
    expect(logs.some(line => line.includes('"reason":"WRONG_PATH"'))).toBe(true);
    expect(logs.some(line => line.includes('"reason":"QUERY_NOT_ALLOWED"'))).toBe(true);
  });

  it("replayed: the same signed request a second time is refused by the nonce store", async () => {
    const header = signCommRequest(current, { method: "POST", path: PATH, body: BODY });
    expect((await call(build({ header }))).status).toBe(200);
    handler.mockClear();
    await expectNotFound(await call(build({ header })));
    expect(logs.some(line => line.includes('"reason":"REPLAYED"'))).toBe(true);
  });

  it("keys not configured, or a key under 32 characters, refuse everything", async () => {
    await expectNotFound(await call(build(), { keys: () => ({ ok: false, code: "NOT_CONFIGURED" }) }));
    const short = { id: "k2", secret: "s".repeat(31) };
    const header = `k=k2,t=${Math.floor(Date.now() / 1000)},n=nonce-shortkey000001,v1=${"0".repeat(64)}`;
    await expectNotFound(await call(build({ header }), { keys: () => ({ ok: true, keys: { current: short, previous: null } }) }));
    expect(logs.some(line => line.includes('"reason":"NOT_CONFIGURED"'))).toBe(true);
  });

  it("body too large: refused before any signature work, by Content-Length or while streaming", async () => {
    const big = JSON.stringify({ contractVersion: 1, pad: "x".repeat(COMM_INTERNAL_MAX_BODY_BYTES) });
    const header = signCommRequest(current, { method: "POST", path: PATH, body: big });
    await expectNotFound(await call(build({ header, body: big }))); // no Content-Length on a constructed Request: streamed cap
    await expectNotFound(await call(build({ header, body: big, headers: { "content-length": String(Buffer.byteLength(big)) } })));
    expect(store.calls).toHaveLength(0);
    expect(logs.filter(line => line.includes('"reason":"BODY_TOO_LARGE"'))).toHaveLength(2);
    // Exactly at the limit is still read (then judged by the signature).
    const edge = "x".repeat(COMM_INTERNAL_MAX_BODY_BYTES);
    expect((await call(build({ header: signCommRequest(current, { method: "POST", path: PATH, body: edge }), body: edge }))).status).toBe(400);
  });
});

describe("commInternalRoute: after the signature is proven", () => {
  it("invalid JSON and a strict-schema violation are 400 with stable codes and no echoed values", async () => {
    const bad = "{not json";
    const r1 = await call(build({ body: bad, header: signCommRequest(current, { method: "POST", path: PATH, body: bad }) }));
    expect(r1.status).toBe(400);
    expect((await r1.json()).error).toBe("INVALID_REQUEST");
    const extra = JSON.stringify({ contractVersion: 1, tenantId: "tenant-SECRETVALUE" });
    const r2 = await call(build({ body: extra, header: signCommRequest(current, { method: "POST", path: PATH, body: extra }) }));
    expect(r2.status).toBe(400);
    const text = JSON.stringify(await r2.json());
    expect(text).toContain("INVALID_REQUEST");
    expect(text).not.toContain("SECRETVALUE");
    expect(logs.join("\n")).not.toContain("SECRETVALUE");
    expect(handler).not.toHaveBeenCalled();
  });

  it("another contract version is CONTRACT_VERSION_UNSUPPORTED", async () => {
    const v2 = JSON.stringify({ contractVersion: 2 });
    const response = await call(build({ body: v2, header: signCommRequest(current, { method: "POST", path: PATH, body: v2 }) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "CONTRACT_VERSION_UNSUPPORTED", supported: 1 });
  });

  it("a failing nonce store fails closed with 503 NONCE_STORE_UNAVAILABLE", async () => {
    const response = await call(build(), { rememberNonce: async () => { throw new Error("connect ECONNREFUSED"); } });
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("NONCE_STORE_UNAVAILABLE");
    expect(handler).not.toHaveBeenCalled();
  });

  it("a handler error is 500 INTERNAL_ERROR and logged through the redactor", async () => {
    handler.mockRejectedValueOnce(new Error("boom with Bearer abcdefghijklmnop1234"));
    const response = await call(build());
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("INTERNAL_ERROR");
    const joined = logs.join("\n");
    expect(joined).toContain("comm_internal.handler_failed");
    expect(joined).not.toContain("abcdefghijklmnop1234");
  });
});

describe("commInternalRoute: no secret in any log line", () => {
  it("across accepted, refused, replayed and failing requests, logs never hold the key, signature, nonce or body", async () => {
    const secretBody = JSON.stringify({ contractVersion: 1, note: "BODY-CONTENT-MARKER" });
    const schema = z.strictObject({ contractVersion: z.literal(1), note: z.string() });
    const header = signCommRequest(current, { method: "POST", path: PATH, body: secretBody }, { nonce: "nonce-LOGMARKER-000001" });
    await call(build({ header, body: secretBody }), {}, schema);
    await call(build({ header, body: secretBody }), {}, schema); // replay
    await call(build({ header, body: secretBody.replace("MARKER", "MARKEX") }), {}, schema); // tampered
    await call(build({ header: signCommRequest(previous, { method: "POST", path: PATH, body: secretBody }), body: secretBody }), {}, schema);
    handler.mockRejectedValueOnce(new Error("failed"));
    await call(build({ body: secretBody, header: signCommRequest(current, { method: "POST", path: PATH, body: secretBody }) }), {}, schema);
    const joined = logs.join("\n");
    expect(logs.length).toBeGreaterThan(2);
    for (const forbidden of [current.secret, previous.secret, "LOGMARKER", "BODY-CONTENT", header.split("v1=")[1]]) expect(joined).not.toContain(forbidden);
  });
});

describe("the ping route and the public edge", () => {
  it("POST /api/internal/communications/ping is 404 while COMM_INTERNAL_API_ENABLED is unset, even when signed", async () => {
    vi.stubEnv("COMM_INTERNAL_API_ENABLED", "");
    const { POST } = await import("@/app/api/internal/communications/ping/route");
    const response = await POST(build());
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("NOT_FOUND");
    vi.unstubAllEnvs();
  });

  it("Caddy still answers 404 for /api/internal/* publicly", () => {
    expect(readFileSync("deploy/vps/caddy/Caddyfile", "utf8")).toMatch(/respond \/api\/internal\/\* 404/);
  });
});
