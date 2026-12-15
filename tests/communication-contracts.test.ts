import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import * as pkg from "@comm/contracts/signature";
import * as crmModule from "@/lib/server/comm-service-signature";
import {
  ClaimRequest,
  ClaimResponse,
  COMM_CLAIMABLE_WORKLOADS,
  COMM_CONTRACT_VERSION,
  COMM_ERROR_CODES,
  COMM_WORKLOADS,
  OutcomeReport,
  parseClaimableWorkloadList,
  PingResponse,
} from "@comm/contracts/index";

// Communications P1 Task P1-1.1: the contracts package and the moved signing primitives.
const key = { id: "k2", secret: "c".repeat(48) };
const request = { method: "POST", path: "/api/internal/communications/ping", body: '{"contractVersion":1}' };
const now = 1_765_500_000;
const store = () => {
  const seen = new Set<string>();
  return async (keyId: string, nonce: string) => (seen.has(`${keyId}:${nonce}`) ? false : (seen.add(`${keyId}:${nonce}`), true));
};

const claim = {
  claimId: "c_1",
  generation: 1,
  leaseExpiresAt: "2026-12-13T10:05:00Z",
  scope: "PLATFORM",
  intentRef: "pi_abc",
  workload: "auth",
  channel: "EMAIL",
  recipient: "user@example.test",
  sender: { from: "Unnatify <no-reply@auth.unnatify.com>" },
  configurationSet: "unnatify-prod-platform-auth",
  correlation: { intentRef: "pi_abc", attemptHint: 1 },
  expiresAt: "2026-12-13T11:00:00Z",
  hasSealedPayload: true,
};

describe("communication contracts: signing", () => {
  it("round-trips a request signed and verified through the package", async () => {
    const header = pkg.signCommRequest(key, request, { timestamp: now });
    expect(await pkg.verifyCommRequest(header, request, { current: key }, store(), now)).toMatchObject({ ok: true, keyId: "k2" });
  });

  it("the CRM module re-exports the very same objects", () => {
    expect(crmModule.verifyCommRequest).toBe(pkg.verifyCommRequest);
    expect(crmModule.signCommRequest).toBe(pkg.signCommRequest);
    expect(crmModule.checkCommClaimFence).toBe(pkg.checkCommClaimFence);
    expect(crmModule.COMM_SIGNATURE_HEADER).toBe("x-comm-signature");
    expect(crmModule.COMM_SIGNATURE_AUDIENCE).toBe("crm-internal-comm");
    expect(crmModule.COMM_SIGNATURE_MAX_SKEW_SECONDS).toBe(60);
    expect(crmModule.COMM_NONCE_TTL_SECONDS).toBe(300);
  });

  it("isUsableCommSigningKey applies the verifier's key rule", () => {
    expect(pkg.isUsableCommSigningKey(key)).toBe(true);
    expect(pkg.isUsableCommSigningKey({ id: "k1", secret: "short" })).toBe(false);
    expect(pkg.isUsableCommSigningKey({ id: "bad id", secret: "x".repeat(40) })).toBe(false);
    expect(pkg.isUsableCommSigningKey(null)).toBe(false);
  });
});

describe("communication contracts: import boundary", () => {
  const dir = join(process.cwd(), "packages/communication-contracts/src");
  const files = readdirSync(dir).filter(name => name.endsWith(".ts"));

  it("imports only node built-ins, zod and its own files", () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const text = readFileSync(join(dir, file), "utf8");
      const specifiers = [...text.matchAll(/(?:import|export)\s[^"']*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1] ?? m[2] ?? m[3]);
      for (const specifier of specifiers) {
        expect(specifier, `${file} imports ${specifier}`).not.toMatch(/^(@\/|next($|\/)|react($|\/)|react-dom($|\/)|pg$|ioredis$|bullmq$|@aws-sdk\/)/);
        const allowed = specifier.startsWith("./") || ["crypto", "zod"].includes(specifier) || specifier.startsWith("node:");
        expect(allowed, `${file} imports ${specifier}`).toBe(true);
      }
    }
  });
});

describe("communication contracts: envelopes", () => {
  it("lists the six workloads and the four claimable ones", () => {
    expect(COMM_WORKLOADS).toEqual(["auth", "interactive", "transactional", "campaign", "events", "provisioning"]);
    expect(COMM_CLAIMABLE_WORKLOADS).toEqual(["auth", "interactive", "transactional", "campaign"]);
    expect(COMM_CONTRACT_VERSION).toBe(1);
    expect(COMM_ERROR_CODES).toEqual(expect.arrayContaining(["SUPPRESSED", "CLAIM_SUPERSEDED", "UNKNOWN_ACCEPTANCE_OPEN"]));
  });

  it("parses a workload list and names invalid entries", () => {
    expect(parseClaimableWorkloadList("auth, transactional,auth")).toEqual({ ok: true, workloads: ["auth", "transactional"] });
    expect(parseClaimableWorkloadList("")).toEqual({ ok: true, workloads: [] });
    expect(parseClaimableWorkloadList("auth,events,bogus")).toEqual({ ok: false, invalid: ["events", "bogus"] });
  });

  it("ClaimRequest is strict: a tenantId override is rejected", () => {
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "auth", batchSize: 5 }).success).toBe(true);
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "auth", batchSize: 5, tenantId: "t_other" }).success).toBe(false);
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "events", batchSize: 5 }).success).toBe(false);
    expect(ClaimRequest.safeParse({ contractVersion: 1, workload: "auth", batchSize: 26 }).success).toBe(false);
  });

  it("ClaimResponse requires contractVersion and rejects extra fields", () => {
    expect(ClaimResponse.safeParse({ contractVersion: 1, claims: [claim] }).success).toBe(true);
    expect(ClaimResponse.safeParse({ claims: [claim] }).success).toBe(false);
    expect(ClaimResponse.safeParse({ contractVersion: 2, claims: [] }).success).toBe(false);
    expect(ClaimResponse.safeParse({ contractVersion: 1, claims: [{ ...claim, tenantId: "t1" }] }).success).toBe(false);
    expect(ClaimResponse.safeParse({ contractVersion: 1, claims: [], extra: true }).success).toBe(false);
  });

  it("OutcomeReport and PingResponse validate their shapes", () => {
    const report = { contractVersion: 1, claimId: "c_1", generation: 2, attemptId: "a_1", outcome: "UNKNOWN_ACCEPTANCE" };
    expect(OutcomeReport.safeParse(report).success).toBe(true);
    expect(OutcomeReport.safeParse({ ...report, outcome: "DELIVERED" }).success).toBe(false);
    expect(OutcomeReport.safeParse({ ...report, errorCode: "lower case" }).success).toBe(false);
    expect(PingResponse.safeParse({ ok: true, version: "sha-1a2b3c4", contractVersion: 1, serverTime: "2026-12-13T10:00:00Z" }).success).toBe(true);
    expect(PingResponse.safeParse({ ok: true, version: "sha-1a2b3c4", contractVersion: 1, serverTime: "yesterday" }).success).toBe(false);
  });
});
