import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  summary: vi.fn(), failed: vi.fn(), migrations: vi.fn(), modules: vi.fn(), email: vi.fn(),
  rows: vi.fn(), one: vi.fn(), log: vi.fn(), admin: vi.fn(),
}));
vi.mock("@/lib/server/system-health", () => ({ healthSummary: mocks.summary, failedJobsLastDay: mocks.failed }));
vi.mock("@/lib/server/schema-governance", () => ({ getMigrationStatus: mocks.migrations }));
vi.mock("@/lib/server/module-health", () => ({ listModuleHealthAcrossTenants: mocks.modules }));
vi.mock("@/lib/server/comm-platform-health", () => ({ getCommunicationsPlatformHealth: mocks.email }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: mocks.rows, queryOneAsSystem: mocks.one }));
vi.mock("@/lib/server/logger", async (original) => ({ ...(await original<object>()), logEvent: mocks.log }));
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.admin }));

import { GET } from "@/app/api/platform-admin/attention/route";
import { getPlatformAttention } from "@/lib/server/platform-attention";

const stuck = { unknownAcceptance: 0, unknownAcceptanceOverAnHour: 0, oldestUnknownAgeMs: null, needsManualDecision: 0 };
const emailHealth = (over: object = {}) => ({
  service: { readable: true, heartbeats: [{ status: "FRESH" }, { status: "STALE" }] }, queues: [{ oldestAgeMs: null }],
  stuck: { tenant: stuck, platform: null }, quarantine: { projectionQuarantined: null, projectionFailed: 0 }, reconciliation: null, ...over,
});
const find = async (key: string) => (await getPlatformAttention()).items.find((item) => item.key === key)!;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.summary.mockResolvedValue({ database: "ok", redis: "ok", worker: "ok", pausedQueues: [] });
  mocks.failed.mockResolvedValue(0);
  mocks.migrations.mockResolvedValue({ schemaMigrationTableExists: true, totals: { failed: 0, pending: 0 } });
  mocks.modules.mockResolvedValue({ items: [], snapshotsStale: false });
  mocks.email.mockResolvedValue(emailHealth());
  mocks.rows.mockResolvedValue([]);
  mocks.one.mockResolvedValue({ n: 0 });
});

describe("what needs attention", () => {
  it("is all fine when nothing is wrong", async () => {
    const { items } = await getPlatformAttention();
    expect(items).toHaveLength(9);
    expect(items.map((item) => item.state)).toEqual(Array(9).fill("ok"));
  });

  it("puts problems first, then what to look at, then what couldn't be checked", async () => {
    mocks.summary.mockResolvedValue({ database: "ok", redis: "ok", worker: "stale", pausedQueues: [] });
    mocks.failed.mockResolvedValue(1);
    mocks.migrations.mockRejectedValue(new Error("no answer"));
    const { items } = await getPlatformAttention();
    expect(items.slice(0, 4).map((item) => [item.key, item.state])).toEqual([["app", "problem"], ["jobs", "attention"], ["schema", "unknown"], ["modules", "ok"]]);
    expect(items[1].text).toBe("1 background job failed for good in the last 24 hours.");
    expect(mocks.log).toHaveBeenCalledWith("warn", "platform_attention_check_failed", expect.objectContaining({ check: "schema" }));
  });

  it("still answers when the database refuses every count", async () => {
    mocks.rows.mockRejectedValue(new Error("down"));
    mocks.one.mockRejectedValue(new Error("down"));
    const { items } = await getPlatformAttention();
    expect(items.filter((item) => item.state === "unknown").map((item) => item.key)).toEqual(["module-requests", "approvals", "marketplace", "impersonation"]);
  });

  it("opens the workspace that has waited longest for a module", async () => {
    mocks.rows.mockResolvedValue([{ tenantId: "t 1", name: "First", n: 2 }, { tenantId: "t2", name: "Second", n: 1 }]);
    expect(await find("module-requests")).toMatchObject({ state: "attention", text: "3 requests for a module from First, Second.", href: "/platform-admin/tenants/t%201" });
  });

  it("says that a workspace's modules were never checked, and that an app version waits", async () => {
    mocks.modules.mockResolvedValue({ items: [], neverChecked: 2, snapshotsStale: false });
    expect(await find("modules")).toMatchObject({ state: "attention", text: "The modules of 2 workspaces haven't been checked yet." });
    mocks.one.mockImplementation(async (sql: string) => ({ n: sql.includes("MarketplaceAppVersion") ? 1 : 0 }));
    expect(await find("marketplace")).toMatchObject({ state: "attention", text: "1 app version waits for review." });
  });

  it("tells a silent email service, a stuck one and an unreadable one apart", async () => {
    mocks.email.mockResolvedValue(emailHealth({ service: { readable: true, heartbeats: [{ status: "DOWN" }] } }));
    expect((await find("email")).state).toBe("problem");
    mocks.email.mockResolvedValue(emailHealth({ queues: [{ oldestAgeMs: 6 * 60_000 }], stuck: { tenant: { ...stuck, needsManualDecision: 1 }, platform: null } }));
    expect(await find("email")).toMatchObject({ state: "attention", text: "Messages or delivery reports have waited for more than 5 minutes; 1 email needs a decision." });
    mocks.email.mockResolvedValue(emailHealth({ service: { readable: false, heartbeats: null } }));
    expect((await find("email")).state).toBe("unknown");
    mocks.email.mockResolvedValue(emailHealth({ service: { readable: true, heartbeats: [] } }));
    expect((await find("email")).state).toBe("unknown");
  });

  it("says that Amazon paused sending, that the limit is near, and nothing about email held by the emergency stop", async () => {
    mocks.email.mockResolvedValue(emailHealth({ quota: { usagePercent: 40, accountPaused: true } }));
    expect(await find("email")).toMatchObject({ state: "problem", text: "Amazon has paused email sending for the whole account." });
    mocks.email.mockResolvedValue(emailHealth({ quota: { usagePercent: 93.4, accountPaused: false } }));
    expect(await find("email")).toMatchObject({ state: "attention", text: "93% of the emails allowed in 24 hours are used." });
    mocks.email.mockResolvedValue(emailHealth({ emergencyStop: true, queues: [{ key: "legacyOutbox", oldestAgeMs: 60 * 60_000 }] }));
    expect((await find("email")).state).toBe("ok");
  });
});

describe("GET /api/platform-admin/attention", () => {
  const ask = () => GET(new Request("http://localhost/api/platform-admin/attention"));
  it("is for Super Admins only, and checks nothing for anybody else", async () => {
    mocks.admin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await ask()).status).toBe(401);
    mocks.admin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await ask()).status).toBe(403);
    expect(mocks.summary).not.toHaveBeenCalled();
    expect((await ask()).status).toBe(200);
  });
});
