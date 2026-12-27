import { describe, it, expect, beforeEach, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const state: {
    Badge: any[];
    GamificationPointsLedger: any[];
    UserBadge: any[];
  } = {
    Badge: [],
    GamificationPointsLedger: [],
    UserBadge: [],
  };

  return {
    state,
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('from "Badge"')) {
        return state.Badge.filter((badge) => badge.tenantId === params[0] && badge.isActive === true);
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('from "UserBadge"')) {
        return state.UserBadge.find(
          (award) =>
            award.tenantId === params[0] &&
            award.userId === params[1] &&
            award.badgeId === params[2] &&
            (award.sourcePeriodStart === params[3] || (params[4] === true && award.earnedAt > (params[5] as string))),
        ) ?? null;
      }

      if (sql.includes('from "GamificationPointsLedger"')) {
        const [, , , start, end] = params as [string, string, string, string, string];
        const count = state.GamificationPointsLedger.filter(
          (entry) =>
            entry.tenantId === params[0] &&
            entry.userId === params[1] &&
            entry.triggerEvent === params[2] &&
            entry.entryType === "EARNED" &&
            entry.createdAt >= start &&
            entry.createdAt <= end,
        ).length;
        return { count };
      }

      if (sql.includes('insert into "UserBadge"')) {
        const award = {
          id: params[0],
          tenantId: params[1],
          userId: params[2],
          badgeId: params[3],
          earnedAt: params[4],
          sourcePeriodStart: params[5],
          sourcePeriodEnd: params[6],
        };
        state.UserBadge.push(award);
        return award;
      }

      return null;
    }),
    execute: vi.fn(),
  };
});

vi.mock("@/lib/db/query", () => ({
  query: dbMocks.query,
  queryOne: dbMocks.queryOne,
  execute: dbMocks.execute,
}));

vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(),
}));

import { badgeAwardPeriodStart, computeBadgeWindow, evaluateBadgesForEvent } from "@/lib/server/badges";

const TENANT = "tenant-a";
const adminUser = { id: "admin-1", tenantId: TENANT };
const USER_ID = "user-1";

describe("computeBadgeWindow", () => {
  it("all-time (no windowDays) uses the epoch sentinel as the window start", () => {
    const asOf = new Date("2026-06-15T00:00:00.000Z");
    const { start, end } = computeBadgeWindow(null, asOf);
    expect(start).toBe("1970-01-01T00:00:00.000Z");
    expect(end).toBe(asOf.toISOString());
  });

  it("windowed badge subtracts windowDays from the as-of date", () => {
    const asOf = new Date("2026-06-15T00:00:00.000Z");
    const { start, end } = computeBadgeWindow(30, asOf);
    expect(start).toBe("2026-05-16T00:00:00.000Z");
    expect(end).toBe(asOf.toISOString());
  });
});

function ledgerEntry(overrides: Record<string, unknown>) {
  return {
    id: `l-${Math.random()}`,
    tenantId: TENANT,
    userId: USER_ID,
    entryType: "EARNED",
    triggerEvent: "STAGE_CHANGED",
    points: 10,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function badge(overrides: Record<string, unknown>) {
  return {
    id: `badge-${Math.random()}`,
    tenantId: TENANT,
    name: "10 Wins",
    iconEmoji: "🏆",
    audienceScope: "ALL",
    criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3, windowDays: null },
    isActive: true,
    ...overrides,
  };
}

beforeEach(() => {
  dbMocks.state.Badge = [];
  dbMocks.state.GamificationPointsLedger = [];
  dbMocks.state.UserBadge = [];
  dbMocks.query.mockClear();
  dbMocks.queryOne.mockClear();
  dbMocks.execute.mockClear();
});

describe("evaluateBadgesForEvent", () => {
  it("awards a badge once the ledger entry count meets the threshold", async () => {
    dbMocks.state.Badge = [badge({ criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3, windowDays: null } })];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({}), ledgerEntry({}), ledgerEntry({})];
    const earned = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(earned).toHaveLength(1);
  });

  it("does not award below the threshold", async () => {
    dbMocks.state.Badge = [badge({ criteriaRules: { eventType: "STAGE_CHANGED", threshold: 5, windowDays: null } })];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({}), ledgerEntry({})];
    const earned = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(earned).toHaveLength(0);
  });

  it("never double-awards the same all-time badge on a later event", async () => {
    dbMocks.state.Badge = [badge({ id: "badge-1", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3, windowDays: null } })];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({}), ledgerEntry({}), ledgerEntry({}), ledgerEntry({})];
    const firstAward = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(firstAward).toHaveLength(1);

    const secondAward = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(secondAward).toHaveLength(0); // already earned, ledger has grown past threshold again but no re-award
  });

  it("only counts ledger entries within the badge's window", async () => {
    const now = new Date("2026-06-15T00:00:00.000Z");
    dbMocks.state.Badge = [badge({ criteriaRules: { eventType: "STAGE_CHANGED", threshold: 2, windowDays: 30 } })];
    dbMocks.state.GamificationPointsLedger = [
      ledgerEntry({ createdAt: "2026-06-10T00:00:00.000Z" }), // in window
      ledgerEntry({ createdAt: "2026-06-05T00:00:00.000Z" }), // in window
      ledgerEntry({ createdAt: "2026-01-01T00:00:00.000Z" }), // outside window
    ];
    const earned = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED", now);
    expect(earned).toHaveLength(1); // exactly 2 within window meets threshold of 2
  });

  it("gives a badge with a window once, however many events follow, and again only after the window has passed", async () => {
    const day = (n: number, hour = 0) => new Date(Date.UTC(2026, 5, n, hour));
    dbMocks.state.Badge = [badge({ id: "badge-1", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 2, windowDays: 30 } })];
    const event = async (at: Date) => {
      dbMocks.state.GamificationPointsLedger.push(ledgerEntry({ createdAt: at.toISOString() }));
      return (await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED", at)).length;
    };
    expect(await event(day(1))).toBe(0);
    expect(await event(day(2))).toBe(1);
    for (const at of [day(2, 1), day(3), day(20), day(31)]) expect(await event(at)).toBe(0);
    expect(await event(day(33))).toBe(1);
    expect(dbMocks.state.UserBadge).toHaveLength(2);
  });

  it("counts a badge given before the fix, whose period started at a moving time", async () => {
    const now = new Date("2026-06-15T10:00:00.000Z");
    dbMocks.state.Badge = [badge({ id: "badge-1", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 1, windowDays: 30 } })];
    dbMocks.state.UserBadge = [{ id: "old", tenantId: TENANT, userId: USER_ID, badgeId: "badge-1", earnedAt: "2026-06-01T09:13:00.000Z", sourcePeriodStart: "2026-05-02T09:13:00.000Z" }];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({ createdAt: "2026-06-15T09:59:00.000Z" })];
    expect(await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED", now)).toHaveLength(0);
    expect(dbMocks.state.UserBadge).toHaveLength(1);
  });

  it("stores the same period start for events close together, so the unique key stops two at the same moment", () => {
    const start = badgeAwardPeriodStart(30, new Date("2026-06-15T10:00:00.000Z"));
    expect(badgeAwardPeriodStart(30, new Date("2026-06-15T10:00:01.000Z"))).toBe(start);
    expect(badgeAwardPeriodStart(null, new Date())).toBe("1970-01-01T00:00:00.000Z");
  });

  it("respects audience scope — a PARTNER-only badge doesn't fire for an internal rep", async () => {
    dbMocks.state.Badge = [badge({ audienceScope: "PARTNER", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 1, windowDays: null } })];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({})];
    const earnedByRep = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(earnedByRep).toHaveLength(0);

    const earnedByPartner = await evaluateBadgesForEvent(adminUser, USER_ID, true, "STAGE_CHANGED");
    expect(earnedByPartner).toHaveLength(1);
  });

  it("ignores inactive badges", async () => {
    dbMocks.state.Badge = [badge({ isActive: false, criteriaRules: { eventType: "STAGE_CHANGED", threshold: 1, windowDays: null } })];
    dbMocks.state.GamificationPointsLedger = [ledgerEntry({})];
    const earned = await evaluateBadgesForEvent(adminUser, USER_ID, false, "STAGE_CHANGED");
    expect(earned).toHaveLength(0);
  });
});

describe("entitlement gating", () => {
  it("rejects creating a badge when the Gamification module is disabled for the tenant", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
      return null;
    });

    const { createBadgeForTenant } = await import("@/lib/server/badges");
    await expect(
      createBadgeForTenant(adminUser, { name: "10 Wins", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3 } }),
    ).rejects.toThrow("FEATURE_DISABLED");
  });

  it("rejects updating a badge when the Gamification module is disabled for the tenant", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
      return null;
    });

    const { updateBadgeForTenant } = await import("@/lib/server/badges");
    await expect(updateBadgeForTenant(adminUser, "badge-1", { name: "Renamed" })).rejects.toThrow("FEATURE_DISABLED");
  });

  it("rejects deleting a badge when the Gamification module is disabled for the tenant", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
      return null;
    });

    const { deleteBadgeForTenant } = await import("@/lib/server/badges");
    await expect(deleteBadgeForTenant(adminUser, "badge-1")).rejects.toThrow("FEATURE_DISABLED");
  });

  it("allows a platform admin to bypass the Gamification gate", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('from "TenantModuleEntitlement"')) return { status: "DISABLED" };
      if (sql.includes('insert into "Badge"')) return { id: "badge-1", tenantId: TENANT, name: "10 Wins" };
      return null;
    });

    const { createBadgeForTenant } = await import("@/lib/server/badges");
    await expect(
      createBadgeForTenant(
        { ...adminUser, isPlatformAdmin: true },
        { name: "10 Wins", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3 } },
      ),
    ).resolves.toBeDefined();
  });
});
