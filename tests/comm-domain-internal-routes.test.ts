import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCommInternalKeysCache } from "@/lib/server/comm-internal-keys";
import { createCrmClient } from "../apps/communications/src/crm-client";
import { createProvisioningCrmClient } from "../apps/communications/src/provisioning/crm-adapter";
import { SIGNING_SECRET } from "./communications-service/helpers";

// Communications P2 domain setup: the provisioning claim/report routes behind WP-3's signed wrapper,
// reached by the provisioner's real client. Dark (404, operation never called) unless
// COMM_INTERNAL_API_ENABLED; refusals come back as stable codes; a tenant override is rejected.
const seen = new Set<string>();
vi.mock("@/lib/server/comm-internal-nonce", () => ({
  rememberCommNonce: async (keyId: string, nonce: string) => {
    const key = `${keyId}:${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  },
}));
const ops = vi.hoisted(() => ({ claim: vi.fn(), report: vi.fn() }));
vi.mock("@/lib/server/comm-domain-provisioning", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-domain-provisioning")>();
  return { ...actual, claimProvisioningJobs: ops.claim, reportProvisioningResult: ops.report, handleProvisioningOperation: async (operation: "claim" | "report", body: unknown) => {
    try {
      return { status: 200, body: operation === "claim" ? await ops.claim(body) : await ops.report(body) };
    } catch (error) {
      if (error instanceof actual.ProvisioningRefusal) return { status: error.status, body: { error: error.code } };
      throw error;
    }
  } };
});

const keysDir = mkdtempSync(join(tmpdir(), "crm-comm-keys-prov-"));
const keysFile = join(keysDir, "crm_comm_signing_keys");
writeFileSync(keysFile, JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET } }));
chmodSync(keysFile, 0o400);
process.on("exit", () => rmSync(keysDir, { recursive: true, force: true }));

const routes = {
  claim: () => import("@/app/api/internal/communications/provisioning/claim/route"),
  report: () => import("@/app/api/internal/communications/provisioning/report/route"),
} as const;

function provisioner() {
  const fetchImpl = (async (url: URL | string, init: RequestInit) => {
    const request = new Request(url, init);
    const operation = new URL(request.url).pathname.split("/").pop() as keyof typeof routes;
    const { POST } = await routes[operation]();
    return POST(request);
  }) as unknown as typeof fetch;
  return createProvisioningCrmClient(createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: { id: "k1", secret: SIGNING_SECRET }, previous: null }), fetch: fetchImpl }));
}
const report = { contractVersion: 1 as const, jobId: "job-1", claimId: "claim_abcdefghijklmnop", claimGeneration: 1, outcome: "SUCCEEDED" as const, observedAt: new Date().toISOString(), observation: { sesTenant: null, identity: null, association: null, steps: [], driftCodes: [] } };

beforeEach(() => {
  seen.clear();
  for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  vi.stubEnv("COMM_INTERNAL_API_ENABLED", "true");
  vi.stubEnv("COMM_PROVISIONING_API_ENABLED", "true");
  vi.stubEnv("COMM_SIGNING_KEYS_FILE", keysFile);
  resetCommInternalKeysCache();
  ops.claim.mockReset();
  ops.report.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("provisioning routes behind the signed wrapper", () => {
  it("claim and report reach the CRM operations with the parsed envelope", async () => {
    ops.claim.mockResolvedValue({ contractVersion: 1, jobs: [] });
    ops.report.mockResolvedValue({ contractVersion: 1, accepted: true, result: "APPLIED", domainState: "AWAITING_DNS" });
    const client = provisioner();
    await expect(client.claim({ contractVersion: 1, workload: "provisioning", max: 2 })).resolves.toEqual({ contractVersion: 1, jobs: [] });
    expect(ops.claim).toHaveBeenCalledWith({ contractVersion: 1, workload: "provisioning", max: 2 });
    await expect(client.report(report)).resolves.toMatchObject({ domainState: "AWAITING_DNS" });
  });

  it("a fence refusal is a 409 with its code", async () => {
    const { ProvisioningRefusal } = await import("@/lib/server/comm-domain-provisioning");
    ops.report.mockRejectedValue(new ProvisioningRefusal("CLAIM_SUPERSEDED", 409));
    const { POST } = await routes.report();
    const client = provisioner();
    await expect(client.report(report)).rejects.toMatchObject({ code: "CLAIM_SUPERSEDED", status: 409 });
    void POST;
  });

  it("stays dark when the internal API is off: 404 and the operation is never called", async () => {
    vi.stubEnv("COMM_INTERNAL_API_ENABLED", "false");
    await expect(provisioner().claim({ contractVersion: 1, workload: "provisioning", max: 1 })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(ops.claim).not.toHaveBeenCalled();
  });

  it("stays dark when only the P1 internal API is on (provisioning has its own switch)", async () => {
    vi.stubEnv("COMM_PROVISIONING_API_ENABLED", "");
    await expect(provisioner().claim({ contractVersion: 1, workload: "provisioning", max: 1 })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(ops.claim).not.toHaveBeenCalled();
  });

  it("an unsigned request is the same 404", async () => {
    const { POST } = await routes.claim();
    const response = await POST(new Request("http://web:3000/api/internal/communications/provisioning/claim", { method: "POST", body: JSON.stringify({ contractVersion: 1, workload: "provisioning", max: 1 }) }));
    expect(response.status).toBe(404);
    expect(ops.claim).not.toHaveBeenCalled();
  });

  it("a tenant override in the body is rejected before the operation (strict schema)", async () => {
    const client = createCrmClient({ baseUrl: "http://web:3000", keys: () => ({ current: { id: "k1", secret: SIGNING_SECRET }, previous: null }), fetch: (async (url: URL | string, init: RequestInit) => (await routes.claim()).POST(new Request(url, init))) as unknown as typeof fetch });
    const { z } = await import("zod");
    const result = await client.call("provisioning/claim", { contractVersion: 1, workload: "provisioning", max: 1, tenantId: "tenant-b" }, z.unknown());
    expect(result).toMatchObject({ ok: false, status: 400, crmError: "INVALID_REQUEST" });
    expect(ops.claim).not.toHaveBeenCalled();
  });
});
