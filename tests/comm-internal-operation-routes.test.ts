import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaimResponse, EligibilityResponse, PayloadResponse, ReleaseResponse } from "@comm/contracts/envelopes";
import { z } from "zod";
import { resetCommInternalKeysCache } from "@/lib/server/comm-internal-keys";
import { createCrmClient } from "../apps/communications/src/crm-client";
import { SIGNING_SECRET } from "./communications-service/helpers";

// Communications P1 WP-5 routes behind the WP-3 wrapper: the sender's real signed client reaches
// each operation with the parsed envelope, an operation failure comes back as its status and code
// only, and the routes stay dark (404, operation never called) unless COMM_INTERNAL_API_ENABLED.
const seen = new Set<string>();
vi.mock("@/lib/server/comm-internal-nonce", () => ({
  rememberCommNonce: async (keyId: string, nonce: string) => {
    const key = `${keyId}:${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  },
}));
const ops = vi.hoisted(() => ({ claimCommWork: vi.fn(), checkCommEligibility: vi.fn(), fetchCommPayload: vi.fn(), reportCommOutcome: vi.fn(), releaseCommClaim: vi.fn() }));
vi.mock("@/lib/server/comm-claims", () => ({ claimCommWork: ops.claimCommWork, checkCommEligibility: ops.checkCommEligibility, fetchCommPayload: ops.fetchCommPayload, releaseCommClaim: ops.releaseCommClaim }));
vi.mock("@/lib/server/comm-outcomes", () => ({ reportCommOutcome: ops.reportCommOutcome }));

const keysDir = mkdtempSync(join(tmpdir(), "crm-comm-keys-ops-"));
const keysFile = join(keysDir, "crm_comm_signing_keys");
writeFileSync(keysFile, JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET } }));
chmodSync(keysFile, 0o400);
process.on("exit", () => rmSync(keysDir, { recursive: true, force: true }));

const routes = {
  claim: () => import("@/app/api/internal/communications/claim/route"),
  eligibility: () => import("@/app/api/internal/communications/eligibility/route"),
  payload: () => import("@/app/api/internal/communications/payload/route"),
  outcome: () => import("@/app/api/internal/communications/outcome/route"),
  release: () => import("@/app/api/internal/communications/release/route"),
} as const;

let logs: string[];
function client() {
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    const request = new Request(url, init);
    const operation = new URL(request.url).pathname.split("/").pop() as keyof typeof routes;
    const { POST } = await routes[operation]();
    return POST(request);
  }) as unknown as typeof fetch;
  return createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: { id: "k1", secret: SIGNING_SECRET }, previous: null }), fetch: fetchImpl });
}

beforeEach(() => {
  seen.clear();
  logs = [];
  for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  vi.stubEnv("COMM_INTERNAL_API_ENABLED", "true");
  vi.stubEnv("COMM_SIGNING_KEYS_FILE", keysFile);
  resetCommInternalKeysCache();
  Object.values(ops).forEach(fn => fn.mockReset());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const OutcomeReply = z.strictObject({ contractVersion: z.literal(1), status: z.string(), applied: z.boolean(), duplicate: z.boolean() });

describe("WP-5 operation routes behind the signed wrapper", () => {
  it("claim: passes the parsed envelope and answers the operation's value", async () => {
    ops.claimCommWork.mockResolvedValue({ ok: true, value: { contractVersion: 1, claims: [] } });
    const result = await client().call("claim", { contractVersion: 1, workload: "auth", batchSize: 5 }, ClaimResponse);
    expect(result).toMatchObject({ ok: true, data: { contractVersion: 1, claims: [] } });
    expect(ops.claimCommWork).toHaveBeenCalledWith({ contractVersion: 1, workload: "auth", batchSize: 5 });
  });

  it("eligibility and payload: claim-fenced bodies reach their operations", async () => {
    ops.checkCommEligibility.mockResolvedValue({ ok: true, value: { contractVersion: 1, ok: true } });
    ops.fetchCommPayload.mockResolvedValue({ ok: true, value: { contractVersion: 1, subject: "Your sign-in code", html: "<p>secret-body</p>", text: "secret-body" } });
    const fence = { contractVersion: 1, claimId: "pc_abc", generation: 2 };
    expect(await client().call("eligibility", fence, EligibilityResponse)).toMatchObject({ ok: true, data: { ok: true } });
    const payload = await client().call("payload", fence, PayloadResponse);
    expect(payload).toMatchObject({ ok: true, data: { subject: "Your sign-in code" } });
    expect(ops.checkCommEligibility).toHaveBeenCalledWith(fence);
    expect(ops.fetchCommPayload).toHaveBeenCalledWith(fence);
    // The payload is never logged, by the wrapper or the route.
    expect(logs.join("\n")).not.toContain("secret-body");
  });

  it("outcome: the report reaches reportCommOutcome; a refusal is its status and code only", async () => {
    const report = { contractVersion: 1, claimId: "pc_abc", generation: 2, attemptId: "att_1", outcome: "ACCEPTED", providerMessageId: "0100-abc" };
    ops.reportCommOutcome.mockResolvedValueOnce({ ok: true, value: { contractVersion: 1, status: "SENT", applied: true, duplicate: false } });
    expect(await client().call("outcome", report, OutcomeReply)).toMatchObject({ ok: true, data: { status: "SENT", applied: true } });
    expect(ops.reportCommOutcome).toHaveBeenCalledWith(report);

    ops.reportCommOutcome.mockResolvedValueOnce({ ok: false, code: "CLAIM_SUPERSEDED", httpStatus: 409 });
    expect(await client().call("outcome", { ...report, outcome: "TRANSIENT", providerMessageId: undefined }, OutcomeReply)).toMatchObject({ ok: false, code: "CRM_REJECTED", status: 409 });
  });

  it("release: the fenced body with its reason reaches releaseCommClaim; a refusal is its status and code only", async () => {
    const body = { contractVersion: 1, claimId: "pc_abc", generation: 2, reason: "QUOTA_PAUSED" };
    ops.releaseCommClaim.mockResolvedValueOnce({ ok: true, value: { contractVersion: 1, released: true, status: "QUEUED" } });
    expect(await client().call("release", body, ReleaseResponse)).toMatchObject({ ok: true, data: { released: true, status: "QUEUED" } });
    expect(ops.releaseCommClaim).toHaveBeenCalledWith(body);

    ops.releaseCommClaim.mockResolvedValueOnce({ ok: false, code: "UNKNOWN_ACCEPTANCE_OPEN", httpStatus: 409 });
    expect(await client().call("release", body, ReleaseResponse)).toMatchObject({ ok: false, code: "CRM_REJECTED", status: 409, crmError: "UNKNOWN_ACCEPTANCE_OPEN" });
    ops.releaseCommClaim.mockResolvedValueOnce({ ok: false, code: "ATTEMPT_RECORDED", httpStatus: 409 });
    expect(await client().call("release", body, ReleaseResponse)).toMatchObject({ ok: false, status: 409, crmError: "ATTEMPT_RECORDED" });
  });

  it("release: an unknown reason or an extra field (tenantId, nextAttemptAt) is refused before the operation", async () => {
    for (const body of [
      { contractVersion: 1, claimId: "pc_abc", generation: 2, reason: "BECAUSE" },
      { contractVersion: 1, claimId: "pc_abc", generation: 2, reason: "RATE_LIMITED", tenantId: "t-1" },
      { contractVersion: 1, claimId: "pc_abc", generation: 2, reason: "RATE_LIMITED", nextAttemptAt: "2026-12-13T00:00:00Z" },
      { contractVersion: 1, claimId: "pc_abc", generation: 0, reason: "RATE_LIMITED" },
    ]) {
      expect(await client().call("release", body, ReleaseResponse)).toMatchObject({ ok: false, code: "CRM_REJECTED", status: 400 });
    }
    expect(ops.releaseCommClaim).not.toHaveBeenCalled();
  });

  it("refuses a body with a field outside the contract (no tenantId override) before the operation", async () => {
    const result = await client().call("claim", { contractVersion: 1, workload: "auth", batchSize: 5, tenantId: "t-1" }, ClaimResponse);
    expect(result).toMatchObject({ ok: false, code: "CRM_REJECTED", status: 400 });
    expect(ops.claimCommWork).not.toHaveBeenCalled();
  });

  it("is dark by default: 404 and no operation call when COMM_INTERNAL_API_ENABLED is not true", async () => {
    vi.stubEnv("COMM_INTERNAL_API_ENABLED", "");
    for (const [operation, body] of [
      ["claim", { contractVersion: 1, workload: "auth", batchSize: 1 }],
      ["eligibility", { contractVersion: 1, claimId: "pc_a", generation: 1 }],
      ["payload", { contractVersion: 1, claimId: "pc_a", generation: 1 }],
      ["outcome", { contractVersion: 1, claimId: "pc_a", generation: 1, attemptId: "a", outcome: "REJECTED" }],
      ["release", { contractVersion: 1, claimId: "pc_a", generation: 1, reason: "DRAINING" }],
    ] as const) {
      expect(await client().call(operation, body, z.unknown())).toMatchObject({ ok: false, code: "CRM_NOT_FOUND" });
    }
    Object.values(ops).forEach(fn => expect(fn).not.toHaveBeenCalled());
  });

  it("an unsigned request is refused without calling the operation", async () => {
    const { POST } = await routes.payload();
    const response = await POST(new Request("http://web:3000/api/internal/communications/payload", { method: "POST", body: JSON.stringify({ contractVersion: 1, claimId: "pc_a", generation: 1 }) }));
    expect(response.status).toBe(404);
    expect(ops.fetchCommPayload).not.toHaveBeenCalled();
  });
});
