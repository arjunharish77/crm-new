import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkProvisionerCredentialsText, createProvisionerCredentials, provisionerCredentialsTarget } from "../../apps/communications/src/provisioning/credentials";
import { createProvisioningCrmClient } from "../../apps/communications/src/provisioning/crm-adapter";
import { createCrmClient } from "../../apps/communications/src/crm-client/client";
import { createProvisionerRuntime } from "../../apps/communications/src/provisioning/runtime";
import { loadProvisionerSettings } from "../../apps/communications/src/provisioning/settings";
import { CrmOperationError } from "../../apps/communications/src/provisioning/workload";
import { createLogger } from "../../apps/communications/src/log";
import { verifyCommRequest } from "../../packages/communication-contracts/src/signature";
import {
  detectDrift, isPlatformDomain, isPlatformSesName, ProvisioningClaimRequest, ProvisioningReportRequest, safeRepairsFor, sesTenantNameFor,
} from "../../packages/communication-contracts/src/provisioning";

// P2 domain setup: provisioner settings, its own credential file, the signed CRM transport adapter
// and the shared contract.
const base = { commEnv: "test" as const, awsRegion: "ap-south-1" };
const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

describe("provisioner settings", () => {
  it("defaults to off, with health only", () => {
    expect(loadProvisionerSettings({}, base)).toMatchObject({ enabled: false, batchSize: 5, pollIntervalMs: 30_000, callsPerSecond: 1, endpoint: null });
  });

  it("requires the account and the CRM URL when on", () => {
    expect(() => loadProvisionerSettings({ COMM_TENANT_PROVISIONING_ENABLED: "true" }, base)).toThrow("COMM_SES_EXPECTED_ACCOUNT_ID");
    expect(() => loadProvisionerSettings({ COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_SES_EXPECTED_ACCOUNT_ID: "433464105528" }, base)).toThrow("CRM_INTERNAL_BASE_URL");
    expect(loadProvisionerSettings({ COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_SES_EXPECTED_ACCOUNT_ID: "433464105528", CRM_INTERNAL_BASE_URL: "http://web:3000" }, base)).toMatchObject({ enabled: true, crmInternalBaseUrl: "http://web:3000" });
  });

  it("works in ap-south-1 only, in every environment", () => {
    expect(() => loadProvisionerSettings({}, { commEnv: "test", awsRegion: "us-east-1" })).toThrow("PROVISION_REGION_NOT_ALLOWED");
  });

  it("allows a loopback stand-in endpoint outside production only", () => {
    expect(loadProvisionerSettings({ COMM_SES_PROVISION_ENDPOINT: "http://127.0.0.1:4566/" }, base).endpoint).toBe("http://127.0.0.1:4566");
    expect(() => loadProvisionerSettings({ COMM_SES_PROVISION_ENDPOINT: "http://127.0.0.1:4566" }, { ...base, commEnv: "production" })).toThrow("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
    expect(() => loadProvisionerSettings({ COMM_SES_PROVISION_ENDPOINT: "https://email.ap-south-1.amazonaws.com" }, base)).toThrow("COMM_SES_PROVISION_ENDPOINT");
  });

  it("bounds the batch, interval and call budget", () => {
    expect(() => loadProvisionerSettings({ COMM_PROVISION_BATCH_SIZE: "11" }, base)).toThrow("COMM_PROVISION_BATCH_SIZE");
    expect(() => loadProvisionerSettings({ COMM_PROVISION_CALLS_PER_SECOND: "6" }, base)).toThrow("COMM_PROVISION_CALLS_PER_SECOND");
    expect(() => loadProvisionerSettings({ COMM_PROVISION_POLL_INTERVAL_MS: "10" }, base)).toThrow("COMM_PROVISION_POLL_INTERVAL_MS");
  });

  it("a disabled role builds no runtime and no AWS client", () => {
    const runtime = createProvisionerRuntime({ settings: loadProvisionerSettings({}, base), secretsDir: "/nonexistent", signingKeys: { current: { id: "k1", secret: "x".repeat(32) }, previous: null }, log: createLogger({ write: () => undefined }) });
    expect(runtime).toBeNull();
  });
});

describe("provisioner credentials (its own file and profile)", () => {
  it("reads only /run/secrets/comm_aws_provisioner [comm-provision]", () => {
    expect(provisionerCredentialsTarget()).toEqual({ filepath: "/run/secrets/comm_aws_provisioner", profile: "comm-provision" });
  });

  it("accepts exactly one static key pair under comm-provision", () => {
    expect(checkProvisionerCredentialsText(`[comm-provision]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`)).toMatchObject({ ok: true });
    expect(checkProvisionerCredentialsText(`[comm-send]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`)).toEqual({ ok: false, code: "AWS_PROFILE_MISSING" });
    expect(checkProvisionerCredentialsText(`[comm-provision]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n[comm-send]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`)).toEqual({ ok: false, code: "AWS_FILE_FOREIGN_PROFILE" });
    expect(checkProvisionerCredentialsText(`[comm-provision]\nrole_arn = arn:aws:iam::1:role/x\n`)).toEqual({ ok: false, code: "AWS_PROFILE_UNSUPPORTED_KEYS" });
  });

  it("resolves the key from its file with no network, and refuses ambient AWS variables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "comm-provision-"));
    try {
      writeFileSync(join(dir, "comm_aws_provisioner"), `[comm-provision]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`, { mode: 0o400 });
      const provider = createProvisionerCredentials({ secretsDir: dir, env: {} });
      await expect(provider()).resolves.toMatchObject({ accessKeyId: KEY_ID });
      expect(() => createProvisionerCredentials({ secretsDir: dir, env: { AWS_PROFILE: "default" } })).toThrow("AWS_AMBIENT_CREDENTIALS_FORBIDDEN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The sender's file is never a fallback (a fresh directory: the SDK caches a file per path).
    const other = mkdtempSync(join(tmpdir(), "comm-provision-other-"));
    try {
      writeFileSync(join(other, "comm_aws_ses_sender"), `[comm-send]\naws_access_key_id = ${KEY_ID}\naws_secret_access_key = ${SECRET}\n`);
      await expect(createProvisionerCredentials({ secretsDir: other, env: {} })()).rejects.toThrow();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("provisioning CRM operations over WP-3's signed client", () => {
  const keys = { current: { id: "k1", secret: "s".repeat(40) }, previous: null };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("signs the exact path and body the CRM verifies, and validates the answer", async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchStub = (async (url: URL | string, init?: RequestInit) => {
      seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
      return reply(200, { contractVersion: 1, jobs: [] });
    }) as typeof fetch;
    const client = createProvisioningCrmClient(createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: fetchStub }));
    await expect(client.claim({ contractVersion: 1, workload: "provisioning", max: 3 })).resolves.toEqual({ contractVersion: 1, jobs: [] });
    expect(seen[0].url).toBe("http://web:3000/api/internal/communications/provisioning/claim");
    const verified = await verifyCommRequest(seen[0].headers["x-comm-signature"], { method: "POST", path: "/api/internal/communications/provisioning/claim", body: seen[0].body }, { current: keys.current }, async () => true);
    expect(verified).toMatchObject({ ok: true, keyId: "k1" });
  });

  it("maps refusals to stable codes and rejects malformed answers", async () => {
    const refused = createProvisioningCrmClient(createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: (async () => reply(409, { error: "CLAIM_SUPERSEDED" })) as typeof fetch }));
    await expect(refused.report({ contractVersion: 1, jobId: "j", claimId: "c", claimGeneration: 1, outcome: "SUCCEEDED", observedAt: new Date().toISOString(), observation: { sesTenant: null, identity: null, association: null, steps: [], driftCodes: [] } })).rejects.toMatchObject({ code: "CLAIM_SUPERSEDED", status: 409 });
    const off = createProvisioningCrmClient(createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: (async () => reply(404, { error: "NOT_FOUND" })) as typeof fetch }));
    await expect(off.claim({ contractVersion: 1, workload: "provisioning", max: 1 })).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    const odd = createProvisioningCrmClient(createCrmClient({ baseUrl: "http://web:3000", keys: () => keys, fetch: (async () => reply(200, { contractVersion: 1, jobs: [{ tenantId: "t1" }] })) as typeof fetch }));
    await expect(odd.claim({ contractVersion: 1, workload: "provisioning", max: 1 })).rejects.toBeInstanceOf(CrmOperationError);
  });
});

describe("provisioning contract", () => {
  it("is strict: a tenant id override is rejected", () => {
    expect(ProvisioningClaimRequest.safeParse({ contractVersion: 1, workload: "provisioning", max: 2, tenantId: "t1" }).success).toBe(false);
    const report = { contractVersion: 1, jobId: "j", claimId: "c", claimGeneration: 1, outcome: "SUCCEEDED", observedAt: new Date().toISOString(), observation: { sesTenant: null, identity: null, association: null, steps: [], driftCodes: [] } };
    expect(ProvisioningReportRequest.safeParse(report).success).toBe(true);
    expect(ProvisioningReportRequest.safeParse({ ...report, tenantId: "t1" }).success).toBe(false);
  });

  it("names SES tenants from the opaque id only, and recognises platform names and domains", () => {
    expect(sesTenantNameFor("abcdefghijkl")).toBe("unnatify-prod-tenant-abcdefghijkl");
    expect(() => sesTenantNameFor("Tenant-1")).toThrow();
    expect(isPlatformSesName("unnatify-platform")).toBe(true);
    expect(isPlatformSesName("unnatify-prod-platform-auth")).toBe(true);
    expect(isPlatformSesName("unnatify-prod-tenant-abcdefghijkl")).toBe(false);
    expect(isPlatformDomain("UNNATIFY.com.")).toBe(true);
    expect(isPlatformDomain("bounce.notify.unnatify.com")).toBe(true);
    expect(isPlatformDomain("notunnatify.com")).toBe(false);
  });

  it("detects drift and proposes only safe repairs", () => {
    const identity = { exists: true, arn: null, verifiedForSending: true, dkimStatus: "SUCCESS" as const, dkimTokens: [], signingHostedZone: null, signingKeyLength: null, mailFromDomain: "bounce.acme.com", mailFromStatus: "SUCCESS" as const, behaviorOnMxFailure: "USE_DEFAULT_VALUE", tagsOk: true };
    expect(detectDrift({ mailFromDomain: "bounce.acme.com" }, { identity, association: { present: true }, sesTenant: { name: "unnatify-prod-tenant-abcdefghijkl", arn: null, sendingStatus: "ENABLED" } })).toEqual([]);
    const drift = detectDrift({ mailFromDomain: "bounce.acme.com" }, { identity: { ...identity, dkimStatus: "FAILED", mailFromDomain: "x.acme.com", tagsOk: false }, association: { present: false }, sesTenant: { name: "unnatify-prod-tenant-abcdefghijkl", arn: null, sendingStatus: "DISABLED" } });
    expect(drift).toEqual(["DKIM_NOT_SUCCESS", "MAIL_FROM_CHANGED", "ASSOCIATION_MISSING", "TAGS_CHANGED", "SES_TENANT_PAUSED"]);
    expect(safeRepairsFor(drift)).toEqual(["REASSOCIATE", "REPUT_MAIL_FROM"]);
    expect(detectDrift({ mailFromDomain: "bounce.acme.com" }, { identity: null, association: null, sesTenant: null })).toEqual(["IDENTITY_MISSING"]);
  });
});

void vi;
