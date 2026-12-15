import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-N: the Super Admin change (audited, preconditions on the locked row) and the
// daily rollback-expiry job (BLOCKED + audit + notifications). Real SQL, trigger and RLS: native check.
const state = vi.hoisted(() => ({
  route: null as Record<string, unknown> | null,
  ready: true,
  sql: [] as Array<{ sql: string; params: unknown[] }>,
  audits: [] as any[],
  notified: [] as any[],
  platformNotified: [] as any[],
  committed: 0,
}));
const tx = {
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    state.sql.push({ sql, params });
    if (sql.includes('select id from "Tenant"')) return { rows: [{ id: params[0] }] };
    if (sql.includes("select now()")) return { rows: [{ now: new Date("2026-12-14T10:00:00Z") }] };
    if (sql.includes('select 1 from "TenantEmailRouting"')) return { rows: state.route ? [{ "?column?": 1 }] : [] };
    if (sql.includes('from "TenantEmailRouting"') && sql.includes("select state")) return { rows: state.route ? [state.route] : [] };
    if (sql.includes('update "TenantEmailRouting"')) { state.route = { ...state.route, state: params[1], version: params[11], legacyRollbackUntil: params[8], blockedAt: params[9], sesSince: params[7], canaryStartedAt: params[6] }; return { rows: [], rowCount: 1 }; }
    if (sql.includes('insert into "TenantEmailRouting"')) { state.route = { state: params[1], canaryPercent: params[2], canaryUserIds: params[3], canarySources: params[4], marketingPurposeKey: params[5], canaryStartedAt: params[6], version: params[11] }; return { rows: [], rowCount: 1 }; }
    if (sql.includes('from "User" u join "Role"')) return { rows: [{ id: "tenant-admin-1" }] };
    if (sql.includes('from "PlatformAdmin"')) return { rows: [{ id: "platform-1" }] };
    if (sql.includes('select name from "Tenant"')) return { rows: [{ name: "Acme" }] };
    if (sql.includes('select "tenantId" from "TenantEmailRouting"')) return { rows: [{ tenantId: "tenant-1" }] };
    if (sql === "commit") { state.committed += 1; return { command: "COMMIT" }; }
    if (sql.includes("canary")) return { rows: [] };
    return { rows: [], rowCount: 0 };
  }),
  release: vi.fn(),
};
vi.mock("@/lib/db/pool", () => ({ getPool: () => ({ connect: async () => tx, query: tx.query }) }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: vi.fn(async () => []) }));
vi.mock("@/lib/db/transaction-safety", () => ({ assertCommitted: vi.fn() }));
vi.mock("@/lib/server/platform-audit", () => ({
  withPlatformAdminTransaction: vi.fn(async (_admin: unknown, _scope: unknown, work: (client: unknown) => unknown) => work(tx)),
  writePlatformAuditRow: vi.fn(async (_client: unknown, entry: unknown) => { state.audits.push(entry); return "audit-1"; }),
}));
vi.mock("@/lib/server/notifications", () => ({
  createUserNotification: vi.fn(async (input: unknown) => { state.notified.push(input); }),
  createPlatformAdminNotification: vi.fn(async (input: unknown) => { state.platformNotified.push(input); }),
}));
vi.mock("@/lib/server/comm-gates", () => ({ loadTenantCommunicationGateSnapshot: vi.fn(async () => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: {}, domainsEnabled: false })) }));
vi.mock("@/lib/communication-gates/registry", () => ({ featureStateFromSnapshot: vi.fn(() => (state.ready ? "ON" : "OFF")) }));
vi.mock("@/lib/server/comm-senders", () => ({ resolveSenderForSendNow: vi.fn(async () => ({ ok: true, sender: {} })) }));
vi.mock("@/lib/server/comm-credits", () => ({
  loadCreditAccount: vi.fn(async () => ({ currency: "INR", includedQuotaPerPeriod: 100, postpaidEnabled: false, postpaidCapCredits: 0 })),
  findPriceVersion: vi.fn(async () => ({ id: "price-1" })),
  getIncludedQuotaStatus: vi.fn(async () => ({ remaining: 100 })),
}));

const admin = { id: "platform-1", isPlatformAdmin: true };
const body = (over: Record<string, unknown> = {}) => ({ tenantId: "tenant-1", action: "START_CANARY", reason: "Pilot workspace", confirmation: "START_CANARY", expectedVersion: 0, canary: { percent: 10, userIds: [], sources: [] }, ...over });

const base = tx.query.getMockImplementation()!;
beforeEach(async () => {
  Object.assign(state, { route: null, ready: true, sql: [], audits: [], notified: [], platformNotified: [], committed: 0 });
  const original = base;
  tx.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from "CommunicationDomain" d')) return { rows: [{ n: 1 }] };
    if (sql.includes('from "CommunicationConfigurationSet" cs')) return { rows: [{ profile: "TX", state: "READY" }, { profile: "MKT", state: "READY" }] };
    if (sql.includes('from "CommunicationCreditBucket"')) return { rows: [{ n: "0" }] };
    if (sql.includes('from "CommunicationOutbox"')) return { rows: [{ total: 10, accepted: 10, failed: 0, bounced: 0, complained: 0, needsManualDecision: 0 }] };
    return original(sql, params);
  });
});

describe("Super Admin change", () => {
  it("refuses non-admins, bad input and a wrong typed confirmation before touching the database", async () => {
    const { changeEmailRoutingForPlatform } = await import("@/lib/server/comm-email-routing");
    await expect(changeEmailRoutingForPlatform({ id: "u", isPlatformAdmin: false }, body())).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(changeEmailRoutingForPlatform(admin, body({ reason: "x" }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(changeEmailRoutingForPlatform(admin, body({ action: "BLOCK", confirmation: "BLOCK" }))).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(changeEmailRoutingForPlatform(admin, body({ confirmation: "yes" }))).rejects.toMatchObject({ code: "CONFIRMATION_MISMATCH" });
    expect(state.sql).toHaveLength(0);
  });

  it("START_CANARY when ready: inserts SES_CANARY, audits with the reason; a stale version is refused", async () => {
    const { changeEmailRoutingForPlatform } = await import("@/lib/server/comm-email-routing");
    const result = await changeEmailRoutingForPlatform(admin, body(), { requestId: "r1" });
    expect(result.routing).toMatchObject({ state: "SES_CANARY", canaryPercent: 10, version: 1, campaignEmailEngine: "LEGACY" });
    expect(state.audits[0]).toMatchObject({ action: "COMMUNICATION_EMAIL_ROUTING_CHANGED", reason: "Pilot workspace", target: { type: "TENANT_EMAIL_ROUTING", tenantId: "tenant-1" }, before: { state: "LEGACY" }, after: { state: "SES_CANARY", canaryPercent: 10 } });
    await expect(changeEmailRoutingForPlatform(admin, body({ action: "UPDATE_CANARY", confirmation: "UPDATE_CANARY", expectedVersion: 0 }))).rejects.toMatchObject({ code: "ROUTE_CHANGED" });
  });

  it("not ready: NOT_READY with the blockers, nothing written or audited", async () => {
    state.ready = false;
    const { changeEmailRoutingForPlatform } = await import("@/lib/server/comm-email-routing");
    await expect(changeEmailRoutingForPlatform(admin, body())).rejects.toMatchObject({ code: "NOT_READY", details: { blockers: ["FEATURE_DISABLED_EMAIL", "FEATURE_DISABLED_WORKFLOW"] } });
    expect(state.sql.some(call => call.sql.includes('insert into "TenantEmailRouting"'))).toBe(false);
    expect(state.audits).toHaveLength(0);
  });

  it("MOVE_TO_SES with a healthy canary, then emergency ROLLBACK (readiness not needed)", async () => {
    state.route = { state: "SES_CANARY", canaryPercent: 10, canaryUserIds: [], canarySources: [], marketingPurposeKey: "newsletter", canaryStartedAt: new Date("2026-12-01T00:00:00Z"), version: 1 };
    const { changeEmailRoutingForPlatform } = await import("@/lib/server/comm-email-routing");
    const moved = await changeEmailRoutingForPlatform(admin, body({ action: "MOVE_TO_SES", confirmation: "MOVE_TO_SES", expectedVersion: 1, canary: undefined }));
    expect(moved.routing).toMatchObject({ state: "SES", version: 2, legacyRollbackUntil: "2026-12-28T10:00:00.000Z", campaignEmailEngine: "COMM_V1" });
    state.ready = false;
    const back = await changeEmailRoutingForPlatform(admin, body({ action: "ROLLBACK", confirmation: "ROLLBACK", expectedVersion: 2, canary: undefined }));
    expect(back.routing).toMatchObject({ state: "LEGACY", version: 3 });
    expect(state.audits.map(audit => audit.after.state)).toEqual(["SES", "LEGACY"]);
  });
});

describe("daily rollback-expiry job", () => {
  it("moves an expired SES route to BLOCKED, audits as the SYSTEM job and notifies tenant and platform admins", async () => {
    state.route = { state: "SES", canaryPercent: 10, canaryUserIds: [], canarySources: [], marketingPurposeKey: "newsletter", canaryStartedAt: new Date("2026-11-01"), sesSince: new Date("2026-11-20T00:00:00Z"), legacyRollbackUntil: new Date("2026-12-04T00:00:00Z"), version: 2 };
    const { processEmailRoutingRollbackExpiry } = await import("@/lib/server/comm-email-routing");
    expect(await processEmailRoutingRollbackExpiry()).toEqual({ examined: 1, blocked: 1, skipped: 0, failed: 0 });
    expect(state.route).toMatchObject({ state: "BLOCKED", version: 3 });
    expect(state.audits[0]).toMatchObject({ actor: { kind: "SYSTEM", job: "communications-email-routing" }, action: "COMMUNICATION_EMAIL_ROUTING_BLOCKED", channel: "JOB", after: { state: "BLOCKED" } });
    expect(state.notified).toMatchObject([{ tenantId: "tenant-1", userId: "tenant-admin-1", category: "INTEGRATIONS" }]);
    expect(state.platformNotified).toMatchObject([{ userId: "platform-1" }]);
    expect(state.committed).toBe(1);
  });

  it("skips a workspace rolled back meanwhile (window still open or no longer SES)", async () => {
    state.route = { state: "LEGACY", version: 3 };
    const { processEmailRoutingRollbackExpiry } = await import("@/lib/server/comm-email-routing");
    expect(await processEmailRoutingRollbackExpiry()).toEqual({ examined: 1, blocked: 0, skipped: 1, failed: 0 });
    expect(state.audits).toHaveLength(0);
  });
});
