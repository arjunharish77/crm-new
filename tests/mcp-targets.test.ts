import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { chooseRows, openThatCount, periodGone, standingOf } from "@/lib/server/mcp/targets";
import { targetsModule } from "@/mcp/modules/targets";

const input = (name: string) => targetsModule.tools.find((tool) => tool.name === name)!.input;

describe("targets for AI apps", () => {
  it("counts whole days before today, so the first morning is 0% and nobody is behind", () => {
    expect(periodGone("2026-12-01", "MONTH", "2026-12-01")).toEqual({ percent: 0, daysLeft: 31, isOver: false });
    expect(periodGone("2026-12-01", "MONTH", "2026-12-31")).toEqual({ percent: 96, daysLeft: 1, isOver: false });
    expect(periodGone("2026-12-21", "WEEK", "2026-12-24")).toEqual({ percent: 42, daysLeft: 4, isOver: false });
    expect(periodGone("2026-11-01", "MONTH", "2026-12-28")).toEqual({ percent: 100, daysLeft: 0, isOver: true });
    expect(periodGone("2027-02-01", "MONTH", "2026-12-28")).toEqual({ percent: 0, daysLeft: 28, isOver: false });
  });

  it("compares the percent reached with the percent passed, and never says how it will end", () => {
    const half = { percent: 50, isOver: false };
    expect([standingOf(100, true, half), standingOf(50, false, half), standingOf(49, false, half)]).toEqual(["reached", "on pace", "behind"]);
    expect([standingOf(99, false, { percent: 100, isOver: true }), standingOf(120, true, { percent: 100, isOver: true })]).toEqual(["not reached", "reached"]);
  });

  const result = (targetId: string, name: string, value: number, goal: number, kind = "PERSON") => ({ targetId, id: name, name, kind, value, goal, share: Math.floor((value / goal) * 100), reached: value >= goal }) as never;
  const month = { percent: 50, daysLeft: 15, isOver: false };
  const names = (part: { shown: Array<{ name: string }> }) => part.shown.map((row) => row.name);

  it("keeps whoever is furthest behind when there is no room, by percent and not by the result itself", () => {
    // 900 of 100,000 is further behind than 1 of 4.
    const rows = [result("a", "small", 1, 4), result("a", "large", 900, 100_000), result("a", "ahead", 3, 4), result("a", "done", 5, 4)];
    const cut = chooseRows([{ rows, gone: month }], "BEHIND", 1);
    expect([names(cut.targets[0].people), cut.targets[0].people.leftOut, cut.isCut]).toEqual([["large"], 1, true]);
    const all = chooseRows([{ rows, gone: month }], "ALL", 10, 3).targets[0];
    expect([names(all.people), all.people.leftOut, all.count("behind"), all.count("reached")]).toEqual([["large", "small", "ahead"], 1, 2, 1]);
    const reached = chooseRows([{ rows: [...rows, result("a", "double", 8, 4)], gone: month }], "REACHED", 1);
    expect([names(reached.targets[0].people), reached.targets[0].people.leftOut]).toEqual([["double"], 1]);
    expect(chooseRows([{ rows, gone: month }], "BEHIND").isCut).toBe(false);
  });

  it("measures against the time passed over several targets, and drops the target that is least behind", () => {
    // 10% on the second day of a week is less far behind than 40% near the end of the month.
    const lists = [{ rows: [result("week", "w", 1, 10)], gone: { percent: 14, daysLeft: 6, isOver: false } }, { rows: [result("month", "m", 4, 10)], gone: { percent: 90, daysLeft: 3, isOver: false } }];
    const cut = chooseRows(lists, "BEHIND", 10, 10, 1);
    expect([names(cut.targets[0].people), cut.targetsLeftOut, cut.isCut]).toEqual([["m"], 1, true]);
    // A target nobody is behind on may be left out, but then nobody who is behind is missing.
    const fine = chooseRows([...lists.slice(1), { rows: [result("done", "d", 10, 10)], gone: month }], "BEHIND", 10, 10, 1);
    expect([fine.targetsLeftOut, fine.isCut]).toEqual([1, false]);
  });

  it("offers opportunities only for a target they count for", () => {
    const ready = (metric: string, more = {}) => openThatCount({ kind: "READY", metric, credit: "THEN", ...more } as never);
    expect(ready("OPPORTUNITIES_WON")).toEqual({});
    expect(ready("WON_VALUE", { opportunityTypeId: "t" })).toEqual({ typeId: "t" });
    expect(ready("OPPORTUNITIES_MOVED", { stageIds: ["s"] })).toMatchObject({ notInStages: ["s"] });
    for (const metric of ["CALLS_MADE", "LEADS_CREATED", "OPPORTUNITIES_CREATED", "APPLICATIONS_ENROLLED"]) expect(ready(metric)).toHaveProperty("why");
    expect(openThatCount({ kind: "CUSTOM", records: "opportunity" } as never)).toHaveProperty("caution");
    expect(openThatCount({ kind: "CUSTOM", records: "lead" } as never)).toHaveProperty("why");
    expect(openThatCount(null)).toHaveProperty("why");
  });

  it("only reads, and refuses inputs it doesn't know", () => {
    expect(targetsModule.tools.every((tool) => tool.level === "read")).toBe(true);
    expect(input("check_targets").safeParse({ person: "me", show: "BEHIND" }).success).toBe(true);
    for (const wrong of [{ period: "YEAR" }, { day: "2026-13-01" }, { owner: "me" }, { person: "a b" }]) expect(input("check_targets").safeParse(wrong).success).toBe(false);
    expect(input("find_target_gap").safeParse({}).success).toBe(false);
  });
});
