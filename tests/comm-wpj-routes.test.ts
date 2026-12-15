import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-J: the send-intent routes (individual, bulk, API key) and the Reply-To
// confirmation hook. The policy function is mocked here (its database paths run natively in
// scripts/comm-wpj-send-intent-e2e.ts): routes take the actor from the session or the key only,
// answer 202 with references, map every refusal to its stable code and status, rate-limit users,
// and never put an address or token in a body or log.

const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
const policy = vi.hoisted(() => ({ createSendIntent: vi.fn() }));
const rate = vi.hoisted(() => ({ checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 10, resetSeconds: 60 })) }));
const apiKeys = vi.hoisted(() => {
  class ApiKeyAuthenticationError extends Error {
    constructor(readonly reason: string) { super(reason); }
  }
  return {
    ApiKeyAuthenticationError,
    hasApiKeyPermission: vi.fn(() => true),
    runApiKeyRequest: vi.fn(async (_request: Request, _context: unknown, work: (auth: { apiKey: { id: string; permissions: unknown }; tenantId: string }) => Promise<unknown>) =>
      work({ apiKey: { id: "key_1", permissions: { communications: { send: true } } }, tenantId: "t_key" })),
  };
});
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/rate-limit", () => rate);
vi.mock("@/lib/server/api-keys", () => apiKeys);
vi.mock("@/lib/server/comm-send-intent", async () => {
  const actual = await vi.importActual<typeof import("@/lib/server/comm-send-intent")>("@/lib/server/comm-send-intent");
  return { ...actual, createSendIntent: policy.createSendIntent };
});

import { SendIntentError } from "@/lib/server/comm-send-intent";
import { POST as individual } from "@/app/api/communications/messages/route";
import { POST as bulk } from "@/app/api/communications/messages/bulk/route";
import { POST as viaApi } from "@/app/api/v1/communications/messages/route";

const user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
const req = (body: unknown, url = "http://localhost/api/communications/messages") => new Request(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" } });
const accepted = { status: 202, entryPoint: "INDIVIDUAL", messages: [{ index: 0, messageRef: "m1", duplicate: false }], refused: [] };

describe("send-intent routes", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue(user);
    policy.createSendIntent.mockReset().mockResolvedValue(accepted);
    rate.checkRateLimit.mockClear();
  });

  it("individual: 202 with the reference; the actor is the session user and the entry point is fixed", async () => {
    const body = { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "s", text: "t", recipients: [{ to: "a@example.org" }] };
    const response = await individual(req(body));
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ACCEPTED", entryPoint: "INDIVIDUAL", messages: accepted.messages, refused: [] });
    expect(policy.createSendIntent).toHaveBeenCalledWith("INDIVIDUAL", { kind: "USER", user }, body);
  });

  it("bulk uses the BULK entry point and its own rate limit", async () => {
    policy.createSendIntent.mockResolvedValue({ ...accepted, entryPoint: "BULK" });
    expect((await bulk(req({ x: 1 }, "http://localhost/api/communications/messages/bulk"))).status).toBe(202);
    expect(policy.createSendIntent.mock.calls[0][0]).toBe("BULK");
    expect(rate.checkRateLimit).toHaveBeenCalledWith(expect.objectContaining({ key: "comm-send-bulk:t1:u1", limit: 10 }));
  });

  it("refusals keep their stable code and status; per-recipient refusals are index + code only", async () => {
    const cases: Array<[string, number]> = [["SUPPRESSED", 422], ["FEATURE_DISABLED", 403], ["COMMUNICATIONS_PAUSED", 503], ["DOMAIN_UNVERIFIED", 409], ["INSUFFICIENT_CREDITS", 409], ["ENTRY_POINT_UNKNOWN", 400], ["SNAPSHOT_STORAGE_FAILED", 503]];
    for (const [code, status] of cases) {
      policy.createSendIntent.mockRejectedValueOnce(new SendIntentError(code as never));
      const response = await individual(req({}));
      expect(response.status, code).toBe(status);
      expect((await response.json()).errorCode).toBe(code);
    }
    policy.createSendIntent.mockRejectedValueOnce(new SendIntentError("NO_ELIGIBLE_RECIPIENTS", [{ index: 0, code: "SUPPRESSED" }, { index: 1, code: "CONSENT_REQUIRED" }]));
    const response = await bulk(req({}, "http://localhost/api/communications/messages/bulk"));
    const json = await response.json();
    expect(response.status).toBe(422);
    expect(json.refused).toEqual([{ index: 0, code: "SUPPRESSED" }, { index: 1, code: "CONSENT_REQUIRED" }]);
    expect(JSON.stringify(json)).not.toMatch(/@/);
  });

  it("auth, partners, bad JSON and the rate limit", async () => {
    auth.requireInternalUser.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await individual(req({}))).status).toBe(401);
    auth.requireInternalUser.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await individual(req({}))).status).toBe(403);
    expect((await individual(req("{not json"))).status).toBe(400);
    rate.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
    const limited = await individual(req({}));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
    expect(policy.createSendIntent).not.toHaveBeenCalled();
  });

  it("API key: the workspace comes from the key, the key needs communications.send", async () => {
    const response = await viaApi(req({ a: 1 }, "http://localhost/api/v1/communications/messages"));
    expect(response.status).toBe(202);
    expect(policy.createSendIntent).toHaveBeenCalledWith("API", { kind: "API_KEY", tenantId: "t_key", apiKeyId: "key_1" }, { a: 1 });
    apiKeys.hasApiKeyPermission.mockReturnValueOnce(false);
    expect((await viaApi(req({}, "http://localhost/api/v1/communications/messages"))).status).toBe(403);
    apiKeys.runApiKeyRequest.mockRejectedValueOnce(new apiKeys.ApiKeyAuthenticationError("MISSING_CREDENTIALS"));
    expect((await viaApi(req({}, "http://localhost/api/v1/communications/messages"))).status).toBeGreaterThanOrEqual(400);
  });
});
