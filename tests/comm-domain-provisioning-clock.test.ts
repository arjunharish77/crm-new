import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProvisioningReportRequest } from "@comm/contracts/provisioning";

// P2/P3 review M-8 (leases compared against the app clock) and the DKIM verification restart
// (owner approval 14 Dec 2026, G-W6), at the CRM's provisioning operations with a scripted owner
// connection. The app clock is skewed an hour away from the database clock on purpose: every due,
// lease and fence decision must follow the DATABASE clock (clock_timestamp()).

type Call = { text: string; values: unknown[] };
const DB_NOW = new Date("2026-12-14T10:00:00.000Z");

const state = vi.hoisted(() => ({
  calls: [] as Array<{ text: string; values: unknown[] }>,
  reportRow: null as Record<string, unknown> | null,
  claimRows: [] as Array<Record<string, unknown>>,
  lastRestartAt: null as string | null,
  dbNow: "" as string,
}));

function respond(text: string): { rows: unknown[]; rowCount: number; command?: string } {
  if (/^commit/i.test(text)) return { rows: [], rowCount: 0, command: "COMMIT" };
  if (/clock_timestamp\(\) as now/.test(text)) return { rows: [{ now: state.dbNow }], rowCount: 1 };
  if (/row_number\(\) over/.test(text)) return { rows: state.claimRows.map(row => ({ id: row.id })), rowCount: state.claimRows.length };
  if (/for update of j skip locked/.test(text)) return { rows: state.claimRows, rowCount: state.claimRows.length };
  if (/select state from "CommunicationConfigurationSet"/.test(text)) return { rows: [{ state: "READY" }, { state: "READY" }], rowCount: 2 };
  if (/->'dkimRestart'->>'at'/.test(text)) return { rows: [{ at: state.lastRestartAt }], rowCount: 1 };
  if (/for update of j, d/.test(text)) return state.reportRow ? { rows: [state.reportRow], rowCount: 1 } : { rows: [], rowCount: 0 };
  return { rows: [], rowCount: 1 };
}

vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    connect: async () => ({
      query: async (text: string, values: unknown[] = []) => {
        state.calls.push({ text, values });
        return respond(text);
      },
      release: () => undefined,
    }),
  }),
}));

const provisioning = await import("@/lib/server/comm-domain-provisioning");

const minutes = (n: number) => new Date(DB_NOW.getTime() + n * 60_000).toISOString();
const find = (pattern: RegExp): Call | undefined => state.calls.find(call => pattern.test(call.text));
const report = (overrides: Partial<ProvisioningReportRequest> = {}): ProvisioningReportRequest => ({
  contractVersion: 1, jobId: "job-1", claimId: "claim_abcdefghijklmnop", claimGeneration: 2, outcome: "SUCCEEDED", observedAt: DB_NOW.toISOString(),
  observation: {
    sesTenant: null,
    identity: { exists: true, arn: "arn:aws:ses:ap-south-1:433464105528:identity/acme.com", verifiedForSending: false, dkimStatus: "PENDING", dkimTokens: ["a".repeat(32)], signingHostedZone: "dkim.amazonses.com", signingKeyLength: "RSA_2048_BIT", mailFromDomain: "bounce.acme.com", mailFromStatus: "PENDING", behaviorOnMxFailure: "USE_DEFAULT_VALUE", tagsOk: true },
    association: { present: true }, steps: [], driftCodes: [],
  },
  ...overrides,
});
const reportRow = (overrides: Record<string, unknown> = {}) => ({
  id: "job-1", tenantId: "tenant-a", domainId: "domain-1", kind: "CHECK", state: "CLAIMED", attempt: 1, maxAttempts: 8, claimId: "claim_abcdefghijklmnop", claimGeneration: 2,
  leaseExpiresAt: minutes(2), idempotencyKey: "next:job-0", sesTenantId: "ses-1", domain: "acme.com", dkimStatus: "PENDING", domainState: "AWAITING_DNS",
  mailFromDomain: "bounce.acme.com", verificationStartedAt: minutes(-30), verifiedAt: null, lastObservedAt: null, checkCount: 3, ...overrides,
});
const claimRow = (overrides: Record<string, unknown> = {}) => ({
  id: "job-1", tenantId: "tenant-a", domainId: "domain-1", kind: "CHECK", attempt: 0, maxAttempts: 8, claimGeneration: 1, repairs: [], idempotencyKey: "next:job-0",
  sesTenantId: "ses-1", domain: "acme.com", mailFromDomain: "bounce.acme.com", identityArn: null, domainState: "AWAITING_DNS", awsAccountId: "433464105528",
  region: "ap-south-1", sesTenantName: "unnatify-prod-tenant-abcdefghijkl", opaqueId: "abcdefghijkl", enabled: true, ...overrides,
});

beforeEach(() => {
  state.calls = [];
  state.reportRow = null;
  state.claimRows = [];
  state.lastRestartAt = null;
  state.dbNow = DB_NOW.toISOString();
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

describe("provisioning leases use the database clock (review M-8)", () => {
  it("claim: due times and the lease come from clock_timestamp(), not the app clock", async () => {
    vi.setSystemTime(new Date(DB_NOW.getTime() + 3_600_000)); // app clock one hour ahead
    state.claimRows = [claimRow()];
    const result = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 });
    expect(find(/clock_timestamp\(\) as now/)).toBeDefined();
    expect(find(/row_number\(\) over/)!.values[0]).toBe(DB_NOW.toISOString());
    expect(find(/for update of j skip locked/)!.values[0]).toBe(DB_NOW.toISOString());
    expect(result.jobs[0].leaseExpiresAt).toBe(minutes(5));
    expect(find(/set state = 'CLAIMED'/)!.values[3]).toBe(minutes(5));
  });

  it("report: a lease still live by the database clock is accepted although the app clock is past it", async () => {
    vi.setSystemTime(new Date(DB_NOW.getTime() + 3_600_000));
    state.reportRow = reportRow({ leaseExpiresAt: minutes(2) });
    const result = await provisioning.handleProvisioningOperation("report", report());
    expect(result).toMatchObject({ status: 200, body: { accepted: true, result: "APPLIED" } });
  });

  it("report: a lease expired by the database clock is refused although the app clock is before it", async () => {
    vi.setSystemTime(new Date(DB_NOW.getTime() - 3_600_000)); // app clock one hour behind
    state.reportRow = reportRow({ leaseExpiresAt: minutes(-1) });
    expect(await provisioning.handleProvisioningOperation("report", report())).toEqual({ status: 409, body: { error: "CLAIM_EXPIRED" } });
  });
});

describe("DKIM restart at claim and report", () => {
  it("a Tenant Admin's restart job on a timed-out domain is claimed with dkimRestart REQUESTED", async () => {
    state.claimRows = [claimRow({ domainState: "VERIFICATION_TIMED_OUT", idempotencyKey: "dkim-restart:domain-1:1765706400000" })];
    state.lastRestartAt = DB_NOW.toISOString(); // its own request, just now: not limited again at claim
    const result = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 });
    expect(result.jobs[0].dkimRestart).toBe("REQUESTED");
  });

  it("a scheduled check on a timed-out domain may restart (IF_DKIM_RECORDS_FOUND) only 6 h after the last restart", async () => {
    state.claimRows = [claimRow({ domainState: "VERIFICATION_TIMED_OUT" })];
    state.lastRestartAt = minutes(-5 * 60);
    expect((await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 })).jobs[0].dkimRestart).toBeUndefined();
    state.lastRestartAt = minutes(-6 * 60);
    expect((await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 })).jobs[0].dkimRestart).toBe("IF_DKIM_RECORDS_FOUND");
    state.lastRestartAt = null;
    expect((await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 })).jobs[0].dkimRestart).toBe("IF_DKIM_RECORDS_FOUND");
  });

  it("no restart field for other states or kinds", async () => {
    for (const row of [claimRow({ domainState: "AWAITING_DNS", idempotencyKey: "dkim-restart:domain-1:1" }), claimRow({ domainState: "VERIFIED" }), claimRow({ domainState: "VERIFICATION_TIMED_OUT", kind: "REPAIR" })]) {
      state.claimRows = [row];
      expect((await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 1 })).jobs[0].dkimRestart).toBeUndefined();
    }
  });

  it("a performed restart: back to AWAITING_DNS, history carries dkimRestart RESTARTED, SYSTEM audit row written", async () => {
    state.reportRow = reportRow({ domainState: "VERIFICATION_TIMED_OUT", dkimStatus: "FAILED", verificationStartedAt: minutes(-80 * 60), checkCount: 80, idempotencyKey: "dkim-restart:domain-1:1" });
    const result = await provisioning.handleProvisioningOperation("report", report({ observation: { ...report().observation, steps: [{ step: "RESTART_DKIM", result: "UPDATED" }, { step: "READ_IDENTITY", result: "REUSED" }] } }));
    expect(result).toMatchObject({ status: 200, body: { domainState: "AWAITING_DNS" } });
    const domainUpdate = find(/update "CommunicationDomain" set/)!;
    expect(domainUpdate.values).toContain(DB_NOW.toISOString()); // verificationStartedAt = database now
    const history = find(/insert into "CommunicationDomainCheck"/)!;
    expect(JSON.parse(String(history.values[9])).dkimRestart).toEqual({ trigger: "TENANT", outcome: "RESTARTED", at: DB_NOW.toISOString(), jobId: "job-1" });
    const audit = find(/insert into "PlatformAuditLog"/)!;
    expect(audit.values).toEqual(expect.arrayContaining(["SYSTEM", "communications-provisioner", "COMMUNICATION_DOMAIN_DKIM_RESTARTED", "COMMUNICATION_DOMAIN", "domain-1", "tenant-a"]));
    const next = find(/insert into "CommunicationProvisioningJob"/)!;
    expect(next.values[5]).toBe(minutes(2)); // the 2-minute check of the fresh window
    expect(state.calls.some(call => /\bdelete\b/i.test(call.text))).toBe(false);
  });

  it("a skipped scheduled restart is recorded (SKIPPED + code), not audited, and the domain stays timed out", async () => {
    state.reportRow = reportRow({ domainState: "VERIFICATION_TIMED_OUT", dkimStatus: "FAILED", verificationStartedAt: minutes(-80 * 60), checkCount: 80 });
    const failed = report().observation.identity!;
    const result = await provisioning.handleProvisioningOperation("report", report({ observation: { ...report().observation, identity: { ...failed, dkimStatus: "FAILED" }, steps: [{ step: "RESTART_DKIM", result: "SKIPPED", code: "DKIM_RECORDS_NOT_FOUND" }] } }));
    expect(result).toMatchObject({ status: 200, body: { domainState: "VERIFICATION_TIMED_OUT" } });
    const history = find(/insert into "CommunicationDomainCheck"/)!;
    expect(JSON.parse(String(history.values[9])).dkimRestart).toMatchObject({ trigger: "SCHEDULED", outcome: "SKIPPED", code: "DKIM_RECORDS_NOT_FOUND" });
    expect(find(/insert into "PlatformAuditLog"/)).toBeUndefined();
    const next = find(/insert into "CommunicationProvisioningJob"/)!;
    expect(next.values[5]).toBe(new Date(DB_NOW.getTime() + 6 * 3_600_000).toISOString());
  });
});
