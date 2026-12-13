import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/query", () => db);
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => null), automationConditionMatches: vi.fn(() => true) }));
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true), assertTenantModule: vi.fn(async () => undefined) }));

const client = { query: vi.fn() };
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
