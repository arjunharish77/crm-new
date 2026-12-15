import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { verifyCommRequest } from "../../packages/communication-contracts/src/index";
import { createCrmClient } from "../../apps/communications/src/crm-client";
import { createCrmOperations } from "../../apps/communications/src/crm-client/operations";
import { CrmOperationError } from "../../apps/communications/src/dispatch/types";
import { LATENCY_TARGET_NAMES, LIMITER_SETTING_NAMES } from "../../apps/communications/src/limits/settings";
import { createSesDispatchSender, createSesQuotaSource, dispatchBlocker } from "../../apps/communications/src/sender-dispatch";
import type { SesAdapter, SesSendResult } from "../../apps/communications/src/ses/adapter";
import { claimFor } from "./dispatch/fakes";
import { settingsFor } from "./ses/fixtures";

// Wiring WP-6 ↔ WP-3 / WP-7 (hermetic): the CRM operations adapter over the real signed client,
// the SES sender and quota adapters, the start conditions, and the settings documentation.

const key = { id: "k1", secret: "s".repeat(48) };
type Seen = { path: string; body: any; signature: string | null };

function crmWith(reply: (path: string, body: any) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? "{}"));
    seen.push({ path: url.pathname, body, signature: new Headers(init?.headers).get("x-comm-signature") });
    const answer = reply(url.pathname, body);
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: key, previous: null }), fetch: fetchImpl });
  return { ops: createCrmOperations(client), seen };
}

describe("CRM operations adapter (dispatcher → signed client)", () => {
  it("claim / eligibility / payload / outcome post the contract envelopes, signed, and parse the replies", async () => {
    const claim = claimFor();
    const { ops, seen } = crmWith(path => {
      if (path.endsWith("/claim")) return { status: 200, body: { contractVersion: 1, claims: [claim] } };
      if (path.endsWith("/eligibility")) return { status: 200, body: { contractVersion: 1, ok: false, errorCode: "SUPPRESSED" } };
      if (path.endsWith("/payload")) return { status: 200, body: { contractVersion: 1, subject: "S", html: "<p>h</p>", text: "t" } };
      return { status: 200, body: { contractVersion: 1, status: "SENT", applied: true, duplicate: false } };
    });
    expect(await ops.claim({ workload: "auth", batchSize: 10 })).toEqual([claim]);
    expect(await ops.eligibility({ claimId: claim.claimId, generation: 1 })).toEqual({ ok: false, errorCode: "SUPPRESSED" });
    expect(await ops.payload({ claimId: claim.claimId, generation: 1 })).toEqual({ subject: "S", html: "<p>h</p>", text: "t" });
    await ops.reportOutcome({ claimId: claim.claimId, generation: 1, attemptId: "att_1", outcome: "ACCEPTED", providerMessageId: "m-1" });
    expect(seen.map(s => s.path)).toEqual([
      "/api/internal/communications/claim",
      "/api/internal/communications/eligibility",
      "/api/internal/communications/payload",
      "/api/internal/communications/outcome",
    ]);
    expect(seen[0].body).toEqual({ contractVersion: 1, workload: "auth", batchSize: 10 });
    expect(seen[3].body).toEqual({ contractVersion: 1, claimId: claim.claimId, generation: 1, attemptId: "att_1", outcome: "ACCEPTED", providerMessageId: "m-1" });
    for (const s of seen) {
      const verified = await verifyCommRequest(s.signature, { method: "POST", path: s.path, body: JSON.stringify(s.body) }, { current: key }, async () => true, Math.floor(Date.now() / 1000));
      expect(verified).toMatchObject({ ok: true });
    }
  });

  it("release posts the contract envelope and parses the reply; a refusal is a non-retryable CrmOperationError", async () => {
    const { ops, seen } = crmWith(() => ({ status: 200, body: { contractVersion: 1, released: true, status: "QUEUED" } }));
    expect(await ops.releaseClaim({ claimId: "pc_abcabcabcabcabcabcabcabc", generation: 3, reason: "QUOTA_PAUSED" })).toEqual({ released: true, status: "QUEUED" });
    expect(seen.map(s => [s.path, s.body])).toEqual([["/api/internal/communications/release", { contractVersion: 1, claimId: "pc_abcabcabcabcabcabcabcabc", generation: 3, reason: "QUOTA_PAUSED" }]]);
    const refused = crmWith(() => ({ status: 409, body: { error: "UNKNOWN_ACCEPTANCE_OPEN" } }));
    await expect(refused.ops.releaseClaim({ claimId: "pc_abcabcabcabcabcabcabcabc", generation: 3, reason: "RATE_LIMITED" })).rejects.toMatchObject({ code: "UNKNOWN_ACCEPTANCE_OPEN", retryable: false, status: 409 });
  });

  it("4xx refusals are not retryable; 404, 5xx and network failures are", async () => {
    const statuses: Record<number, boolean> = { 409: false, 422: false, 400: false, 404: true, 500: true, 503: true };
    for (const [status, retryable] of Object.entries(statuses)) {
      const { ops } = crmWith(() => ({ status: Number(status), body: { error: "CLAIM_SUPERSEDED" } }));
      const error = await ops.reportOutcome({ claimId: "c_1", generation: 1, attemptId: "a_1", outcome: "TRANSIENT", errorCode: "SES_THROTTLED" }).catch(e => e);
      expect(error, status).toBeInstanceOf(CrmOperationError);
      expect(error.retryable, status).toBe(retryable);
      expect(error.status, status).toBe(Number(status));
    }
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: key, previous: null }), fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    const error = await createCrmOperations(client).claim({ workload: "auth", batchSize: 1 }).catch(e => e);
    expect(error).toMatchObject({ code: "CRM_UNREACHABLE", retryable: true });
  });

  it("a malformed 200 is CRM_BAD_RESPONSE (retryable), never a silent success", async () => {
    const { ops } = crmWith(() => ({ status: 200, body: { contractVersion: 1, claims: [{ nope: true }] } }));
    await expect(ops.claim({ workload: "auth", batchSize: 1 })).rejects.toMatchObject({ code: "CRM_BAD_RESPONSE", retryable: true });
  });
});

describe("SES adapters for the dispatcher", () => {
  const fake = (result: SesSendResult) => {
    const calls: unknown[] = [];
    const adapter = { send: async (request: unknown) => (calls.push(request), result) } as unknown as SesAdapter;
    return { adapter, calls };
  };
  const request = {
    scope: "PLATFORM" as const,
    category: "AUTHENTICATION" as const,
    workload: "auth" as const,
    intentRef: "intent_1",
    attemptId: "att_1",
    correlationId: "att.att_1",
    to: "success@simulator.amazonses.com",
    from: "Unnatify <no-reply@auth.unnatify.com>",
    configurationSet: "unnatify-prod-platform-auth",
    subject: "S",
    text: "t",
  };

  it("maps ACCEPTED and failures (keeping retryAfterSeconds) and passes the CRM's cross-checks to the adapter", async () => {
    const ok = fake({ outcome: "ACCEPTED", failureClass: null, providerMessageId: "m-1", configurationSet: "x", tenantName: "t", recipientKind: "SIMULATOR", networkCallMade: true, pauseSending: false, alert: null });
    expect(await createSesDispatchSender(ok.adapter).send(request)).toEqual({ outcome: "ACCEPTED", providerMessageId: "m-1", networkCallMade: true });
    expect(ok.calls[0]).toMatchObject({ from: request.from, configurationSet: request.configurationSet, intentRef: "intent_1", attemptId: "att_1" });
    expect(ok.calls[0]).not.toHaveProperty("correlationId");
    const held = fake({ outcome: "TRANSIENT", failureClass: "ACCOUNT_PAUSED", errorCode: "SES_SENDING_PAUSED", retryable: true, retryAfterSeconds: 300, networkCallMade: true, pauseSending: true, alert: null, providerErrorName: null, configurationSet: "x" });
    expect(await createSesDispatchSender(held.adapter).send(request)).toEqual({ outcome: "TRANSIENT", errorCode: "SES_SENDING_PAUSED", retryAfterSeconds: 300, networkCallMade: true });
  });

  it("review I-2: a claim naming the test configuration set is sent as a test send; others are not", async () => {
    const ok = fake({ outcome: "ACCEPTED", failureClass: null, providerMessageId: "m-2", configurationSet: "x", tenantName: "t", recipientKind: "SIMULATOR", networkCallMade: true, pauseSending: false, alert: null });
    const sender = createSesDispatchSender(ok.adapter, { testConfigurationSet: "unnatify-prod-platform-test" });
    await sender.send({ ...request, configurationSet: "unnatify-prod-platform-test" });
    await sender.send(request);
    expect(ok.calls[0]).toMatchObject({ configurationSet: "unnatify-prod-platform-test", test: true });
    expect(ok.calls[1]).not.toHaveProperty("test");
    // Without the setting nothing is marked as a test send.
    await createSesDispatchSender(ok.adapter).send({ ...request, configurationSet: "unnatify-prod-platform-test" });
    expect(ok.calls[2]).not.toHaveProperty("test");
  });

  it("refuses non-sendable workloads without calling SES", async () => {
    const ok = fake({ outcome: "ACCEPTED", failureClass: null, providerMessageId: "m", configurationSet: "x", tenantName: "t", recipientKind: "SIMULATOR", networkCallMade: true, pauseSending: false, alert: null });
    expect(await createSesDispatchSender(ok.adapter).send({ ...request, workload: "campaign" })).toEqual({ outcome: "REJECTED", errorCode: "WORKLOAD_NOT_SENDABLE", networkCallMade: false });
    expect(ok.calls).toHaveLength(0);
  });

  it("the quota source reads GetAccount through accountStatus() and throws when it failed", async () => {
    const status = { productionAccessEnabled: true, sendingEnabled: true, enforcementStatus: "HEALTHY", maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: 3, readAt: 1 };
    const good = createSesQuotaSource({ accountStatus: async () => ({ ok: true, status }) } as unknown as SesAdapter);
    expect(await good.read()).toEqual({ maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: 3, sendingEnabled: true });
    const bad = createSesQuotaSource({ accountStatus: async () => ({ ok: false, failure: { errorCode: "SES_ACCESS_DENIED" } }) } as unknown as SesAdapter);
    await expect(bad.read()).rejects.toThrow("GETACCOUNT_FAILED:SES_ACCESS_DENIED");
  });
});

describe("dispatcher start conditions", () => {
  const ready = { serviceEnabled: true, ses: settingsFor(), workloads: ["auth" as const], databaseReady: true, redisReady: true, signingKeysReady: true };
  it("starts only when enabled, mode not off, workloads set and every file usable", () => {
    expect(dispatchBlocker(ready)).toBeNull();
    expect(dispatchBlocker({ ...ready, serviceEnabled: false })).toBe("COMM_SERVICE_DISABLED");
    expect(dispatchBlocker({ ...ready, ses: settingsFor({ COMM_SES_SEND_MODE: "off" }) })).toBe("SES_SEND_MODE_OFF");
    expect(dispatchBlocker({ ...ready, workloads: [] })).toBe("NO_DISPATCH_WORKLOADS");
    expect(dispatchBlocker({ ...ready, databaseReady: false })).toBe("DATABASE_UNAVAILABLE");
    expect(dispatchBlocker({ ...ready, redisReady: false })).toBe("REDIS_UNAVAILABLE");
    expect(dispatchBlocker({ ...ready, signingKeysReady: false })).toBe("SIGNING_KEYS_UNAVAILABLE");
  });
});

describe("WP-6 settings are documented (env:check cannot see env[name] reads)", () => {
  it("lists all 22 limiter / latency settings and COMM_QUEUE_PREFIX in communications.env.example", () => {
    const example = readFileSync("deploy/vps/communications.env.example", "utf8");
    const names = [...Object.values(LIMITER_SETTING_NAMES), ...Object.values(LATENCY_TARGET_NAMES), "COMM_QUEUE_PREFIX"];
    expect(names).toHaveLength(23);
    for (const name of names) expect(example, name).toMatch(new RegExp(`^#?\\s*${name}=`, "m"));
  });
});
