import { describe, it, expect, beforeEach, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const state: {
    GamificationPointsLedger: any[];
    User: any[];
    Team: any[];
  } = {
    GamificationPointsLedger: [],
    User: [],
    Team: [],
  };

  return {
    state,
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('from "GamificationPointsLedger"')) {
        return state.GamificationPointsLedger.filter((entry) => {
          if (entry.tenantId !== params[0]) return false;
          // The second question of the board: points earned in all, for the levels.
          if (sql.includes("'EARNED'")) return entry.entryType === "EARNED" && (params[1] as string[]).includes(entry.userId);
          if (params[1] && entry.createdAt < (params[1] as string)) return false;
          if (params[2] && entry.createdAt > (params[2] as string)) return false;
          return true;
        });
      }
      if (sql.includes('from "User"')) {
        const userIds = params[1] as string[];
        return state.User.filter((user) => userIds.includes(user.id));
      }
      if (sql.includes('from "Team"')) {
        const teamIds = params[1] as string[];
        return state.Team.filter((team) => teamIds.includes(team.id));
      }
      return [];
    }),
  };
});

vi.mock("@/lib/db/query", () => ({
  query: dbMocks.query,
}));

const saved = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
vi.mock("@/lib/server/gamification", () => ({
  readGamificationSettings: vi.fn(async () => ({ participantConfig: { mode: "ALL" }, ...saved.settings })),
}));

vi.mock("@/lib/server/partner-access", () => ({
  userMatchesTargetingConfig: vi.fn(async () => true),
}));

import { getLeaderboard } from "@/lib/server/leaderboard";

// Business logic under test; module/feature gates are covered by the module-gate tests.
vi.mock("@/lib/server/entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/entitlements")>()),
  assertFeatureEnabled: vi.fn(async () => undefined),
  isFeatureEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
  isModuleEnabledForTenant: vi.fn(async () => true),
}));


const TENANT = "tenant-a";
const adminUser = { id: "admin-1", tenantId: TENANT };

beforeEach(() => {
  dbMocks.state.GamificationPointsLedger = [];
  dbMocks.state.User = [];
  dbMocks.state.Team = [];
  saved.settings = {};
  dbMocks.query.mockClear();
});

describe("getLeaderboard — individual scope", () => {
  it("sums points per user and ranks descending", async () => {
    dbMocks.state.GamificationPointsLedger = [
      { tenantId: TENANT, userId: "u1", points: 10, createdAt: "2026-01-01T00:00:00.000Z" },
      { tenantId: TENANT, userId: "u1", points: 5, createdAt: "2026-01-02T00:00:00.000Z" },
      { tenantId: TENANT, userId: "u2", points: 30, createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    dbMocks.state.User = [
      { id: "u1", name: "Alice", email: "alice@x.com", teamId: null },
      { id: "u2", name: "Bob", email: "bob@x.com", teamId: null },
    ];

    const board = await getLeaderboard(adminUser, { scope: "INDIVIDUAL", range: "all" });
    expect(board.entries).toEqual([
      { userId: "u2", name: "Bob", email: "bob@x.com", points: 30, level: null },
      { userId: "u1", name: "Alice", email: "alice@x.com", points: 15, level: null },
    ]);
  });

  it("respects the from/to date range", async () => {
    dbMocks.state.GamificationPointsLedger = [
      { tenantId: TENANT, userId: "u1", points: 100, createdAt: "2025-01-01T00:00:00.000Z" }, // outside range
      { tenantId: TENANT, userId: "u1", points: 10, createdAt: "2026-06-01T00:00:00.000Z" },
    ];
    dbMocks.state.User = [{ id: "u1", name: "Alice", email: null, teamId: null }];

    const board = await getLeaderboard(adminUser, { scope: "INDIVIDUAL", from: "2026-01-01T00:00:00.000Z" });
    expect(board.entries).toEqual([{ userId: "u1", name: "Alice", email: null, points: 10, level: null }]);
  });

  it("returns an empty array when nobody has earned points", async () => {
    dbMocks.state.GamificationPointsLedger = [];
    expect((await getLeaderboard(adminUser, { scope: "INDIVIDUAL", range: "all" })).entries).toEqual([]);
  });
});

describe("getLeaderboard — team scope", () => {
  it("aggregates points by team, with an Unassigned bucket for users without a team", async () => {
    dbMocks.state.GamificationPointsLedger = [
      { tenantId: TENANT, userId: "u1", points: 10, createdAt: "2026-01-01T00:00:00.000Z" },
      { tenantId: TENANT, userId: "u2", points: 20, createdAt: "2026-01-01T00:00:00.000Z" },
      { tenantId: TENANT, userId: "u3", points: 5, createdAt: "2026-01-01T00:00:00.000Z" },
    ];
    dbMocks.state.User = [
      { id: "u1", name: "Alice", teamId: "team-a" },
      { id: "u2", name: "Bob", teamId: "team-a" },
      { id: "u3", name: "Carol", teamId: null },
    ];
    dbMocks.state.Team = [{ id: "team-a", name: "Team Alpha" }];

    const board = await getLeaderboard(adminUser, { scope: "TEAM", range: "all" });
    expect(board.entries).toEqual([
      { teamId: "team-a", teamName: "Team Alpha", points: 30 },
      { teamId: "unassigned", teamName: "Unassigned", points: 5 },
    ]);
  });
});

describe("getLeaderboard — the workspace's settings", () => {
  const when = "2026-01-01T00:00:00.000Z";
  const row = (userId: string, points: number, more: Record<string, unknown> = {}) => ({ tenantId: TENANT, userId, points, entryType: "EARNED", createdAt: when, ...more });
  beforeEach(() => {
    dbMocks.state.GamificationPointsLedger = [row("p1", 90), row("u1", 50), row("p2", 20)];
    dbMocks.state.User = [
      { id: "u1", name: "Alice", email: "alice@x.com", teamId: "team-a", isPartner: false },
      { id: "p1", name: "Partner Person", email: "partner@x.com", teamId: null, isPartner: true },
      { id: "p2", name: "Second Partner", email: "second@x.com", teamId: null, isPartner: true },
    ];
  });
  const names = async (config: Record<string, unknown>) => {
    saved.settings = { leaderboardConfig: config };
    return (await getLeaderboard(adminUser, { range: "all" })).entries.map((entry: any) => entry.name);
  };

  it("staff only by default; partners when chosen; everyone when chosen", async () => {
    expect(await names({})).toEqual(["Alice"]);
    expect(await names({ scope: "PARTNER", anonymizePartners: false })).toEqual(["Partner Person", "Second Partner"]);
    expect(await names({ scope: "ALL", includePartners: true, anonymizePartners: false })).toEqual(["Partner Person", "Alice", "Second Partner"]);
  });

  it("a hidden partner leaves the server without name, email or id, and staff keep theirs", async () => {
    saved.settings = { leaderboardConfig: { scope: "ALL", includePartners: true, anonymizePartners: true } };
    const board = await getLeaderboard(adminUser, { range: "all" });
    expect(board.entries).toEqual([
      { userId: null, name: "Partner 1", email: null, points: 90, level: null },
      { userId: "u1", name: "Alice", email: "alice@x.com", points: 50, level: null },
      { userId: null, name: "Partner 2", email: null, points: 20, level: null },
    ]);
    expect(JSON.stringify(board)).not.toMatch(/Partner Person|Second Partner|partner@|second@|"p1"|"p2"/);
  });

  it("the teams list counts the same people", async () => {
    dbMocks.state.Team = [{ id: "team-a", name: "Team Alpha" }];
    expect((await getLeaderboard(adminUser, { scope: "TEAM", range: "all" })).entries).toEqual([{ teamId: "team-a", teamName: "Team Alpha", points: 50 }]);
  });

  it("opens with the saved period, and a person may ask for another", async () => {
    saved.settings = { leaderboardConfig: { period: "WEEKLY" } };
    dbMocks.state.GamificationPointsLedger = [row("u1", 50), row("u1", 5, { createdAt: new Date().toISOString() })];
    const opened = await getLeaderboard(adminUser, {});
    expect([opened.range, opened.entries]).toEqual(["7", [expect.objectContaining({ points: 5 })]]);
    const asked = await getLeaderboard(adminUser, { range: "all" });
    expect([asked.range, asked.entries]).toEqual(["all", [expect.objectContaining({ points: 55 })]]);
  });

  it("shows each person's level from all the points they ever earned, not the period's", async () => {
    saved.settings = { leaderboardConfig: { period: "WEEKLY" }, levels: [{ name: "Rookie", minPoints: 0, color: "#64748b" }, { name: "Builder", minPoints: 50, color: "#2563eb" }] };
    dbMocks.state.GamificationPointsLedger = [row("u1", 50), row("u1", 5, { createdAt: new Date().toISOString() }), row("u1", -40, { entryType: "REDEEMED" })];
    expect((await getLeaderboard(adminUser, {})).entries).toEqual([expect.objectContaining({ points: 5, level: { name: "Builder", color: "#2563eb" } })]);
  });
});
