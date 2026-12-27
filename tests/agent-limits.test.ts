import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn() }));
const modules = vi.hoisted(() => ({ isModuleEnabledForTenant: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/module-entitlements", () => modules);
vi.mock("@/lib/server/date-format", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/date-format")>()),
  getTenantTimeZone: vi.fn(async () => "Asia/Kolkata"),
}));

import { agentLimitReason, agentLimitsFrom, loadAgentLimits } from "@/lib/server/agent-limits";

const noon = new Date("2026-12-28T06:30:00.000Z"); // 12:00 in India
const nine = { enabled: true, start: "09:00", end: "18:00" };

describe("agent limits: the one rule", () => {
  it("treats empty settings as no limit", () => {
    expect(agentLimitReason(undefined, noon, "Asia/Kolkata")).toBeNull();
    expect(agentLimitReason({ callsToday: 500, openTasks: 500 }, noon, "Asia/Kolkata")).toBeNull();
    expect(agentLimitReason({ workingHours: { enabled: false, start: "01:00", end: "02:00" }, dailyCallCap: null, maxSimultaneousAssignments: null, callsToday: 5, openTasks: 5 }, noon, "Asia/Kolkata")).toBeNull();
  });

  it("reads working hours in the workspace's time zone", () => {
    const load = { workingHours: nine, callsToday: 0, openTasks: 0 };
    expect(agentLimitReason(load, noon, "Asia/Kolkata")).toBeNull();
    expect(agentLimitReason(load, noon, "UTC")).toBe("Outside working hours");
  });

  it("stops at the number itself, for calls and for tasks", () => {
    expect(agentLimitReason({ dailyCallCap: 20, callsToday: 19, openTasks: 0 }, noon, "UTC")).toBeNull();
    expect(agentLimitReason({ dailyCallCap: 20, callsToday: 20, openTasks: 0 }, noon, "UTC")).toBe("Reached most calls a day");
    expect(agentLimitReason({ maxSimultaneousAssignments: 3, callsToday: 0, openTasks: 2 }, noon, "UTC")).toBeNull();
    expect(agentLimitReason({ maxSimultaneousAssignments: 3, callsToday: 0, openTasks: 3 }, noon, "UTC")).toBe("Reached most open tasks at once");
  });

  it("keeps the free people, and everyone when nobody is free", () => {
    const limits = agentLimitsFrom(new Map([["a", { maxSimultaneousAssignments: 1, callsToday: 0, openTasks: 0 }], ["b", { dailyCallCap: 1, callsToday: 1, openTasks: 0 }]]), noon, "UTC");
    expect(limits.free(["a", "b", "c"], (id) => id)).toEqual(["a", "c"]);
    expect(limits.free(["a", "b"], (id) => id)).toEqual(["a"]);
    limits.addOpenTask("a");
    expect(limits.free(["a", "b"], (id) => id)).toEqual(["a", "b"]);
  });
});

describe("loading agent limits", () => {
  beforeEach(() => {
    db.query.mockReset().mockResolvedValue([]);
    modules.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  it("does one small read when nobody has a limit", async () => {
    const limits = await loadAgentLimits("tenant-1", ["a", "a"]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][1]).toEqual(["tenant-1", ["a"]]);
    expect(limits.reasonFor("a")).toBeNull();
  });

  it("ignores the settings while Telephony is off", async () => {
    db.query.mockResolvedValueOnce([{ userId: "a", dailyCallCap: 0 }]);
    modules.isModuleEnabledForTenant.mockResolvedValue(false);
    expect((await loadAgentLimits("tenant-1", ["a"])).reasonFor("a")).toBeNull();
  });

  it("counts today's calls from the workspace's midnight", async () => {
    db.query.mockResolvedValueOnce([{ userId: "a", dailyCallCap: 2 }]).mockResolvedValueOnce([{ userId: "a", count: 2 }]);
    const limits = await loadAgentLimits("tenant-1", ["a"], undefined, noon);
    expect(new Date(db.query.mock.calls[1][1][2]).toISOString()).toBe("2026-12-27T18:30:00.000Z");
    expect(limits.reasonFor("a")).toBe("Reached most calls a day");
  });
});
