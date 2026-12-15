import { describe, expect, it, vi } from "vitest";
import { createProvisioningAdapter } from "../../apps/communications/src/provisioning/adapter";
import { createProvisionerLoop } from "../../apps/communications/src/provisioning/loop";
import { CrmOperationError, runProvisioningCycle, runProvisioningJob, type ProvisioningCrmClient } from "../../apps/communications/src/provisioning/workload";
import { createSesv2ProvisioningApi } from "../../apps/communications/src/provisioning/ses-client";
import { ProvisioningReportRequest, type ProvisioningClaimedJob } from "../../packages/communication-contracts/src/provisioning";
import { createLogger } from "../../apps/communications/src/log";
import { startSesStandin } from "./ses-standin";

// P2 domain setup, p2-1 tasks 1.4 and 1.6: whole jobs (provision, check/poll, drift, repair) against
// the loopback SES stand-in through the real SDK client, and the cycle against a fake CRM.
const ACCOUNT = "433464105528";
const CREDS = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const job = (kind: ProvisioningClaimedJob["kind"], overrides: Partial<ProvisioningClaimedJob> = {}): ProvisioningClaimedJob => ({
  jobId: "job-1", claimId: "claim_abcdefghijklmnop", claimGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), kind,
  target: { awsAccountId: ACCOUNT, region: "ap-south-1", sesTenantName: "unnatify-prod-tenant-abcdefghijkl", tenantOpaqueId: "abcdefghijkl", domain: "acme.com", mailFromDomain: "bounce.acme.com", identityArn: null },
  expectVerified: false, repairs: [], ...overrides,
});
const silent = createLogger({ write: () => undefined });

async function withStandin<T>(work: (s: Awaited<ReturnType<typeof startSesStandin>>, adapter: ReturnType<typeof createProvisioningAdapter>) => Promise<T>) {
  const standin = await startSesStandin(ACCOUNT);
  try {
    const api = createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => CREDS);
    return await work(standin, createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined }));
  } finally {
    await standin.close();
  }
}

describe("provisioning jobs against the SES stand-in (real SDK, no AWS)", () => {
  it("PROVISION creates tenant, identity (2048-bit DKIM), MAIL FROM and association; SigV4 scope ap-south-1/ses", async () => {
    await withStandin(async (standin, adapter) => {
      const report = await runProvisioningJob(job("PROVISION"), adapter);
      expect(ProvisioningReportRequest.safeParse(report).success).toBe(true);
      expect(report.outcome).toBe("SUCCEEDED");
      expect(report.observation.steps.map(step => `${step.step}:${step.result}`)).toEqual([
        "ENSURE_TENANT:CREATED", "ENSURE_IDENTITY:CREATED", "ENSURE_MAIL_FROM:UPDATED", "ENSURE_ASSOCIATION:CREATED", "READ_IDENTITY:REUSED",
      ]);
      expect(report.observation.identity).toMatchObject({ exists: true, dkimStatus: "PENDING", tagsOk: true, mailFromDomain: "bounce.acme.com", behaviorOnMxFailure: "USE_DEFAULT_VALUE", signingHostedZone: "dkim.amazonses.com", signingKeyLength: "RSA_2048_BIT" });
      expect(report.observation.identity?.dkimTokens).toHaveLength(3);
      expect(report.observation.association).toEqual({ present: true });

      const bodies = Object.fromEntries(standin.state.requests.map(r => [`${r.method} ${r.path}`, r.body]));
      expect(bodies["POST /v2/email/tenants"]).toEqual({ TenantName: "unnatify-prod-tenant-abcdefghijkl", Tags: expect.arrayContaining([{ Key: "CrmTenant", Value: "abcdefghijkl" }, { Key: "ManagedBy", Value: "communications" }]) });
      expect(bodies["POST /v2/email/identities"]).toMatchObject({ EmailIdentity: "acme.com", DkimSigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" } });
      expect(bodies["PUT /v2/email/identities/acme.com/mail-from"]).toEqual({ MailFromDomain: "bounce.acme.com", BehaviorOnMxFailure: "USE_DEFAULT_VALUE" });
      expect(bodies["POST /v2/email/tenants/resources"]).toEqual({ TenantName: "unnatify-prod-tenant-abcdefghijkl", ResourceArn: `arn:aws:ses:ap-south-1:${ACCOUNT}:identity/acme.com` });
      for (const request of standin.state.requests) expect(request.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/ap-south-1\/ses\/aws4_request/);
      // Create and read only: no DELETE, no send path, no configuration sets.
      expect(standin.state.requests.some(r => r.method === "DELETE" || /outbound-emails|configuration-sets|delete/.test(r.path))).toBe(false);
    });
  });

  it("PROVISION twice (interrupted before its report) creates nothing twice", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      const second = await runProvisioningJob(job("PROVISION", { claimGeneration: 2 }), adapter);
      expect(second.outcome).toBe("SUCCEEDED");
      expect(second.observation.steps.slice(0, 4).map(s => s.result)).toEqual(["REUSED", "REUSED", "SKIPPED", "REUSED"]);
      expect(standin.state.tenants.size).toBe(1);
      expect(standin.state.identities.size).toBe(1);
      expect(standin.state.associations.get("unnatify-prod-tenant-abcdefghijkl")?.size).toBe(1);
      expect(standin.state.requests.filter(r => r.method === "POST" && r.path === "/v2/email/identities")).toHaveLength(1);
    });
  });

  it("CHECK only reads; reports verification once SES has found the records", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      const writesBefore = standin.state.requests.filter(r => r.method !== "GET" && !r.path.endsWith("/get") && !r.path.endsWith("/list")).length;
      const pending = await runProvisioningJob(job("CHECK"), adapter);
      expect(pending.observation.identity?.dkimStatus).toBe("PENDING");
      standin.verify("acme.com");
      const verified = await runProvisioningJob(job("CHECK"), adapter);
      expect(verified.observation.identity).toMatchObject({ dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", verifiedForSending: true });
      const writesAfter = standin.state.requests.filter(r => r.method !== "GET" && !r.path.endsWith("/get") && !r.path.endsWith("/list")).length;
      expect(writesAfter).toBe(writesBefore);
    });
  });

  it("CHECK of a verified domain reports drift; REPAIR re-associates and re-puts MAIL FROM only", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.verify("acme.com");
      standin.state.associations.get("unnatify-prod-tenant-abcdefghijkl")!.clear();
      standin.state.identities.get("acme.com")!.mailFrom!.MailFromDomain = "other.acme.com";
      const drift = await runProvisioningJob(job("CHECK", { expectVerified: true }), adapter);
      expect(drift.observation.driftCodes).toEqual(expect.arrayContaining(["ASSOCIATION_MISSING", "MAIL_FROM_CHANGED"]));
      const repaired = await runProvisioningJob(job("REPAIR", { expectVerified: true, repairs: ["REASSOCIATE", "REPUT_MAIL_FROM"] }), adapter);
      expect(repaired.observation.steps.filter(s => s.step === "REPAIR").map(s => s.result)).toEqual(["CREATED", "UPDATED"]);
      expect(repaired.observation.association).toEqual({ present: true });
      expect(standin.state.identities.size).toBe(1);
      expect(standin.state.tenants.size).toBe(1);
    });
  });

  it("a REPAIR never creates a missing identity", async () => {
    await withStandin(async (standin, adapter) => {
      const report = await runProvisioningJob(job("REPAIR", { expectVerified: true, repairs: ["REASSOCIATE"] }), adapter);
      expect(report.observation.steps[0]).toMatchObject({ step: "REPAIR", result: "SKIPPED", code: "IDENTITY_MISSING" });
      expect(report.observation.driftCodes).toEqual(["IDENTITY_MISSING"]);
      expect(standin.state.identities.size).toBe(0);
    });
  });

  it("refused targets make no request at all", async () => {
    await withStandin(async (standin, adapter) => {
      const report = await runProvisioningJob(job("PROVISION", { target: { ...job("PROVISION").target, domain: "notify.unnatify.com", mailFromDomain: "bounce.notify.unnatify.com" } }), adapter);
      expect(report).toMatchObject({ outcome: "FAILED", errorCode: "PLATFORM_DOMAIN_REFUSED" });
      expect(standin.state.requests).toEqual([]);
    });
  });

  it("SES errors map to report outcomes: throttling TRANSIENT with a retry hint, AccessDenied FAILED", async () => {
    await withStandin(async (standin, adapter) => {
      for (let i = 0; i < 3; i++) standin.state.failures.push({ op: "GetTenant", status: 429, type: "TooManyRequestsException" });
      const throttled = await runProvisioningJob(job("PROVISION"), adapter);
      expect(throttled).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_THROTTLED", retryAfterSeconds: 60 });
      standin.state.failures.push({ op: "GetTenant", status: 403, type: "AccessDeniedException" });
      expect(await runProvisioningJob(job("PROVISION"), adapter)).toMatchObject({ outcome: "FAILED", errorCode: "SES_ACCESS_DENIED" });
    });
  });

  it("the SDK client refuses an endpoint override in production", () => {
    expect(() => createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: "http://127.0.0.1:1", commEnv: "production" }, async () => CREDS)).toThrow("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
  });
});

describe("provisioning cycle and loop", () => {
  it("claims, runs and reports each job; a refused report is dropped, not retried", async () => {
    await withStandin(async (_standin, adapter) => {
      const reports: unknown[] = [];
      const crm: ProvisioningCrmClient = {
        claim: vi.fn(async () => ({ contractVersion: 1 as const, jobs: [job("PROVISION"), job("CHECK", { jobId: "job-2" })] })),
        report: vi.fn(async (request) => {
          reports.push(request);
          if (request.jobId === "job-2") throw new CrmOperationError("CLAIM_SUPERSEDED", 409);
          return { contractVersion: 1 as const, accepted: true, result: "APPLIED" as const, domainState: "AWAITING_DNS" };
        }),
      };
      const result = await runProvisioningCycle({ crm, adapter, batchSize: 5, log: silent });
      expect(result).toEqual({ claimed: 2, reported: 1, dropped: 1 });
      expect(crm.claim).toHaveBeenCalledWith({ contractVersion: 1, workload: "provisioning", max: 5 });
      expect(reports).toHaveLength(2);
    });
  });

  it("the loop never overlaps cycles and stop() waits for the running one", async () => {
    const timers: Array<() => void> = [];
    let release: () => void = () => undefined;
    let running = 0;
    let maxRunning = 0;
    const runCycle = vi.fn(async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise<void>(resolve => { release = resolve; });
      running -= 1;
      return { claimed: 0, reported: 0, dropped: 0 };
    });
    const loop = createProvisionerLoop({ intervalMs: 1000, runCycle, log: silent, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer: () => undefined });
    loop.start();
    timers.shift()!();
    expect(runCycle).toHaveBeenCalledTimes(1);
    const stopping = loop.stop();
    release();
    await stopping;
    expect(maxRunning).toBe(1);
    expect(loop.running).toBe(false);
    expect(timers).toHaveLength(0);
  });
});

describe("DKIM verification restart against the SES stand-in (real SDK, no AWS; 14 Dec 2026, G-W6)", () => {
  const found = { resolveCname: async (name: string) => [`${name.split(".")[0]}.dkim.amazonses.com`] };
  const missing = { resolveCname: async () => { throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); } };
  async function withRestartStandin<T>(resolver: { resolveCname(name: string): Promise<string[]> }, work: (s: Awaited<ReturnType<typeof startSesStandin>>, adapter: ReturnType<typeof createProvisioningAdapter>) => Promise<T>) {
    const standin = await startSesStandin(ACCOUNT);
    try {
      const api = createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => CREDS);
      return await work(standin, createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined, dkimResolver: resolver }));
    } finally {
      await standin.close();
    }
  }
  const restartRequests = (standin: Awaited<ReturnType<typeof startSesStandin>>) => standin.state.requests.filter(r => r.path.endsWith("/dkim"));

  it("FAILED -> restart -> PENDING -> SUCCESS: one PutEmailIdentityDkimAttributes (SigningEnabled=true), nothing deleted", async () => {
    await withRestartStandin(missing, async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.failDkim("acme.com");
      const failed = await runProvisioningJob(job("CHECK"), adapter);
      expect(failed.observation.identity?.dkimStatus).toBe("FAILED");
      expect(restartRequests(standin)).toHaveLength(0);

      const restarted = await runProvisioningJob(job("CHECK", { dkimRestart: "REQUESTED" }), adapter);
      expect(ProvisioningReportRequest.safeParse(restarted).success).toBe(true);
      expect(restarted.outcome).toBe("SUCCEEDED");
      expect(restarted.observation.steps).toContainEqual({ step: "RESTART_DKIM", result: "UPDATED" });
      expect(restarted.observation.identity?.dkimStatus).toBe("PENDING");
      expect(restartRequests(standin)).toEqual([expect.objectContaining({ method: "PUT", path: "/v2/email/identities/acme.com/dkim", body: { SigningEnabled: true } })]);
      expect(restartRequests(standin)[0].authorization).toMatch(/\/ap-south-1\/ses\/aws4_request/);

      standin.verify("acme.com");
      const verified = await runProvisioningJob(job("CHECK"), adapter);
      expect(verified.observation.identity).toMatchObject({ dkimStatus: "SUCCESS", verifiedForSending: true });
      expect(standin.state.dkimRestarts).toBe(1);
      expect(standin.state.identities.size).toBe(1);
      expect(standin.state.requests.some(r => r.method === "DELETE" || /delete/i.test(r.path))).toBe(false);
    });
  });

  it("no restart while PENDING or SUCCESS, even when asked", async () => {
    await withRestartStandin(found, async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      const pending = await runProvisioningJob(job("CHECK", { dkimRestart: "REQUESTED" }), adapter);
      expect(pending.observation.steps).toContainEqual({ step: "RESTART_DKIM", result: "SKIPPED", code: "DKIM_NOT_FAILED" });
      standin.verify("acme.com");
      const success = await runProvisioningJob(job("CHECK", { dkimRestart: "IF_DKIM_RECORDS_FOUND" }), adapter);
      expect(success.observation.steps).toContainEqual({ step: "RESTART_DKIM", result: "SKIPPED", code: "DKIM_ALREADY_VERIFIED" });
      expect(restartRequests(standin)).toHaveLength(0);
    });
  });

  it("a scheduled check restarts only once the DKIM records are in DNS; other kinds ignore the field", async () => {
    await withRestartStandin(missing, async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.failDkim("acme.com", "TEMPORARY_FAILURE");
      const notYet = await runProvisioningJob(job("CHECK", { dkimRestart: "IF_DKIM_RECORDS_FOUND" }), adapter);
      expect(notYet.observation.steps).toContainEqual({ step: "RESTART_DKIM", result: "SKIPPED", code: "DKIM_RECORDS_NOT_FOUND" });
      const repair = await runProvisioningJob(job("REPAIR", { dkimRestart: "REQUESTED", repairs: [] }), adapter);
      expect(repair.observation.steps.some(step => step.step === "RESTART_DKIM")).toBe(false);
      expect(restartRequests(standin)).toHaveLength(0);
    });
    await withRestartStandin(found, async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.failDkim("acme.com");
      const now = await runProvisioningJob(job("CHECK", { dkimRestart: "IF_DKIM_RECORDS_FOUND" }), adapter);
      expect(now.observation.steps).toContainEqual({ step: "RESTART_DKIM", result: "UPDATED" });
      expect(standin.state.dkimRestarts).toBe(1);
    });
  });

  it("AccessDenied on the restart reports FAILED with a stable code (A2 without the new action)", async () => {
    await withRestartStandin(found, async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.failDkim("acme.com");
      standin.state.failures.push({ op: "PutEmailIdentityDkimAttributes", status: 403, type: "AccessDeniedException" });
      const report = await runProvisioningJob(job("CHECK", { dkimRestart: "REQUESTED" }), adapter);
      expect(report).toMatchObject({ outcome: "FAILED", errorCode: "SES_ACCESS_DENIED" });
      expect(standin.state.dkimRestarts).toBe(0);
    });
  });
});
