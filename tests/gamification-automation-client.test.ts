import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async (..._args: any[]): Promise<any[]> => []), queryOne: vi.fn(async (..._args: any[]): Promise<any> => null), execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/query", () => db);
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => null), automationConditionMatches: vi.fn(() => true) }));
vi.mock("@/lib/server/crm", () => crmMocks);
const modules = vi.hoisted(() => ({ isModuleEnabledForTenant: vi.fn(async (..._args: unknown[]) => true), assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/module-entitlements", () => modules);

const client = { query: vi.fn(async (..._args: unknown[]) => ({ rows: [] as unknown[] })) };
const user = { id: "admin-1", tenantId: "t1" };

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('from "GamificationRule"')) return [{ id: "rule-1", tenantId: "t1", triggerEventType: "LEAD_CREATED", audienceScope: "ALL", conditions: {}, pointsAwarded: 10, isActive: true }];
    if (sql.includes('from "Badge"')) return [{ id: "badge-1", name: "Fast starter", audienceScope: "ALL", criteriaRules: { eventType: "LEAD_CREATED", threshold: 1, windowDays: null }, isActive: true }];
    return [];
  });
  db.queryOne.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('insert into "GamificationPointsLedger"')) return { id: "ledger-1", points: 10, entryType: "EARNED" };
    if (sql.includes("count(*)")) return { count: 1 };
    if (sql.includes('insert into "UserBadge"')) return { id: "user-badge-1" };
    return null;
  });
  crmMocks.createAuditLog.mockClear();
  client.query.mockClear();
});

describe("points and badges inside an automation run's transaction", () => {
  it("awardPointsForEvent writes the ledger row and its audit row on the given client", async () => {
    const { awardPointsForEvent } = await import("@/lib/server/gamification");
    const entries = await awardPointsForEvent(user, "LEAD", { id: "lead-1", ownerId: "rep-1" }, "LEAD_CREATED", { client: client as any });
    expect(entries).toHaveLength(1);
    const insert = db.queryOne.mock.calls.find((call) => String(call[0]).includes('insert into "GamificationPointsLedger"'));
    expect(insert?.[2]).toBe(client);
    expect((crmMocks.createAuditLog.mock.calls.at(-1) as unknown[])?.[7]).toBe(client);
  });

  it("awardPointsForEvent reads and writes nothing on another connection, and takes the person's lock before the day's points are read", async () => {
    db.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "GamificationSettings"')) return {
        antiGamingRules: { maxPointsPerUserPerDay: 100, duplicateEventWindowMinutes: 30 },
        participantConfig: { mode: "SELECTED", teamIds: ["no-team"], salesGroupIds: ["no-group"], partnerOrganizationIds: ["org-1"] },
      };
      if (sql.includes('from "PartnerProfile"')) return { id: "profile-1", partnerOrganizationId: "org-1" };
      if (sql.includes('insert into "GamificationPointsLedger"')) return { id: "ledger-1", points: 10, entryType: "EARNED" };
      return null;
    });
    modules.isModuleEnabledForTenant.mockClear();
    const { awardPointsForEvent } = await import("@/lib/server/gamification");
    expect(await awardPointsForEvent(user, "LEAD", { id: "lead-1", ownerId: "rep-1" }, "LEAD_CREATED", { client: client as any })).toHaveLength(1);
    const calls = [...db.query.mock.calls, ...db.queryOne.mock.calls];
    expect(calls.filter((call) => call[2] !== client).map((call) => call[0])).toEqual([]);
    expect(modules.isModuleEnabledForTenant.mock.calls.every((call: unknown[]) => call[2] === client)).toBe(true);
    const lock = client.query.mock.calls.findIndex((call) => String(call[0]).includes("pg_advisory_xact_lock"));
    expect(lock).toBeGreaterThanOrEqual(0);
    const lockedAt = client.query.mock.invocationCallOrder[lock];
    const sumAt = db.query.mock.calls.findIndex((call) => String(call[0]).includes('from "GamificationPointsLedger"'));
    expect(db.query.mock.invocationCallOrder[sumAt]).toBeGreaterThan(lockedAt);
  });

  it("the day of the daily limit is the workspace's day", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-01T22:48:00.000Z"), toFake: ["Date"] }); // 04:18 on 2 January in India
    try {
      db.queryOne.mockImplementation(async (sql: string) => {
        if (sql.includes('from "GamificationSettings"')) return { antiGamingRules: { maxPointsPerUserPerDay: 100 } };
        if (sql.includes('from "TenantConfig"')) return { featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } };
        if (sql.includes('insert into "GamificationPointsLedger"')) return { id: "ledger-1", points: 10, entryType: "EARNED" };
        return null;
      });
      const { awardPointsForEvent } = await import("@/lib/server/gamification");
      await awardPointsForEvent(user, "LEAD", { id: "lead-1", ownerId: "rep-1" }, "LEAD_CREATED", { client: client as any });
      const sum = db.query.mock.calls.find((call) => String(call[0]).includes('from "GamificationPointsLedger"'));
      expect(sum?.[1]?.[2]).toBe("2027-01-01T18:30:00.000Z");
    } finally { vi.useRealTimers(); }
  });

  it("evaluateBadgesForEvent reads the badges on the given client too", async () => {
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    await evaluateBadgesForEvent(user, "rep-1", false, "LEAD_CREATED", new Date(), { client: client as any });
    expect(db.query.mock.calls.find((call) => String(call[0]).includes('from "Badge"'))?.[2]).toBe(client);
  });

  it("evaluateBadgesForEvent counts points and awards the badge on the given client", async () => {
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    const earned = await evaluateBadgesForEvent(user, "rep-1", false, "LEAD_CREATED", new Date(), { client: client as any });
    expect(earned).toHaveLength(1);
    for (const fragment of ['from "UserBadge"', "count(*)", 'insert into "UserBadge"']) {
      const call = db.queryOne.mock.calls.find((c) => String(c[0]).includes(fragment));
      expect(call?.[2]).toBe(client);
    }
    expect((crmMocks.createAuditLog.mock.calls.at(-1) as unknown[])?.[7]).toBe(client);
  });

  it("evaluateBadgesForEvent doesn't award a badge already earned in the window", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (sql.includes('from "UserBadge"') ? { id: "existing" } : null));
    const { evaluateBadgesForEvent } = await import("@/lib/server/badges");
    expect(await evaluateBadgesForEvent(user, "rep-1", false, "LEAD_CREATED", new Date(), { client: client as any })).toEqual([]);
  });
});
