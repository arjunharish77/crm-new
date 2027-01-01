import { describe, expect, it, vi } from "vitest";

// Production runs in UTC and a developer's Mac in India: read in the server's zone, "10:00" was right
// here and 15:30 there. These hold in every zone, so nothing below may depend on where it runs.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

import { toStoredValue } from "@/lib/repositories/custom-field-values-postgres";
import { automationConditionMatches, automationDelayDate, automationNextEdges } from "@/lib/repositories/automations-postgres";
import { conditionTimeZone, isBeforeOrAfter, isOnDay, isValidTimeZone, isWallClockText, momentOfAnswer, parseInWorkspaceZone, withWorkspaceTimes } from "@/lib/server/date-format";

const read = (value: unknown, zone = "Asia/Kolkata") => parseInWorkspaceZone(value, zone)?.toISOString() ?? null;

describe("a date and time without a time zone is the workspace's own time", () => {
  it("reads what a date-time box, a file or an outside system writes", () => {
    expect(read("2027-01-05T10:00")).toBe("2027-01-05T04:30:00.000Z");
    expect(read("2027-01-05 10:00:15")).toBe("2027-01-05T04:30:15.000Z");
    expect(read("2027-01-05T10:00", "America/New_York")).toBe("2027-01-05T15:00:00.000Z");
    expect(read("2027-07-05T10:00", "America/New_York")).toBe("2027-07-05T14:00:00.000Z");
  });

  it("leaves a time with a zone, and a date without a time, as they are", () => {
    expect(read("2027-01-05T10:00:00Z")).toBe("2027-01-05T10:00:00.000Z");
    expect(read("2027-01-05T10:00:00+02:00")).toBe("2027-01-05T08:00:00.000Z");
    expect(read("2027-01-05")).toBe("2027-01-05T00:00:00.000Z");
    expect(isWallClockText("2027-01-05")).toBe(false);
  });

  it("reads the other ways a file writes a time", () => {
    expect(read("2027-01-05 9:00")).toBe("2027-01-05T03:30:00.000Z");
    expect(read("5 Jan 2027 10:00")).toBe("2027-01-05T04:30:00.000Z");
    // Day first, as the CRM shows a date (audit Jan 2027, INT-17: these were read month first, as 5 January).
    expect(read("01/05/2027 10:00")).toBe("2027-05-01T04:30:00.000Z");
    expect(read("01/05/2027 9:15 PM")).toBe("2027-05-01T15:45:00.000Z");
    for (const zoned of ["2027-01-05 10:00:00+05:30", "2027-01-05T10:00:00-04:00", "2027-01-05T10:00:00.000Z", "5 Jan 2027 10:00 GMT"]) expect(isWallClockText(zoned)).toBe(false);
  });

  it("reads an answer that is only a day as the time of day it is given", () => {
    expect(momentOfAnswer("2027-01-05", "Asia/Kolkata", "23:59")).toBe("2027-01-05T18:29:00.000Z");
    expect(momentOfAnswer("2027-01-05", "Asia/Kolkata", "09:00")).toBe("2027-01-05T03:30:00.000Z");
    expect(momentOfAnswer("2027-01-05T10:00", "Asia/Kolkata", "23:59")).toBe("2027-01-05T04:30:00.000Z");
    expect(momentOfAnswer("2027-01-05T10:00:00Z", "Asia/Kolkata", "23:59")).toBe("2027-01-05T10:00:00Z");
    expect(momentOfAnswer("soon", "Asia/Kolkata", "23:59")).toBe("soon");
  });

  it("changes only a record's times that have no zone, and asks for the zone only then", async () => {
    db.queryOne.mockReset().mockResolvedValue({ featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } });
    const plain = { dueAt: "2027-01-05T10:00:00Z", notes: "at 10:00" };
    expect(await withWorkspaceTimes("t1", plain, ["dueAt"])).toBe(plain);
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(await withWorkspaceTimes("t1", { dueAt: "2027-01-05 10:00", notes: "at 10:00" }, ["dueAt", "completedAt"])).toEqual({ dueAt: "2027-01-05T04:30:00.000Z", notes: "at 10:00" });
  });

  it("refuses what isn't a date, and a day that doesn't exist", () => {
    for (const value of ["soon", "2027-02-30T10:00", "2027-01-05T25:00", "", null, undefined]) expect(read(value)).toBeNull();
  });

  it("knows a real time zone name", () => {
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("Europe/London")).toBe(true);
    for (const value of ["India", "", null, 5]) expect(isValidTimeZone(value)).toBe(false);
  });
});

describe("before and after a day in a condition", () => {
  const india = "Asia/Kolkata";
  it("starts the day at the workspace's midnight", () => {
    const at2 = "2026-12-31T20:30:00.000Z"; // 02:00 on 1 January in India
    expect(isBeforeOrAfter(at2, "before", "2027-01-01", india)).toBe(false);
    expect(isBeforeOrAfter(at2, "after", "2027-01-01", india)).toBe(true);
    expect(isBeforeOrAfter(new Date("2026-12-31T18:29:59Z"), "before", "2027-01-01", india)).toBe(true);
    expect(isBeforeOrAfter(at2, "before", "2027-01-01", "America/New_York")).toBe(true);
    for (const spelling of ["1 Jan 2027", "01/01/2027", "2027/01/01"]) expect([isBeforeOrAfter(at2, "before", spelling, india), isBeforeOrAfter(at2, "after", spelling, india)]).toEqual([false, true]);
    expect(isBeforeOrAfter("2027-01-01T00:00:00.000Z", "after", "1 Jan 2027", india)).toBe(false);
  });
  it("compares a Date field as a day, and a time as that time", () => {
    const day = "2027-01-01T00:00:00.000Z";
    expect(isBeforeOrAfter(day, "after", "2027-01-01", india)).toBe(false);
    expect(isBeforeOrAfter(day, "before", "2027-01-01", india)).toBe(false);
    expect(isBeforeOrAfter(day, "before", "2027-01-02", india)).toBe(true);
    expect(isBeforeOrAfter("2027-01-01T04:00:00.000Z", "before", "2027-01-01T10:00", india)).toBe(true);
    expect(isBeforeOrAfter("2027-01-01T05:00:00.000Z", "before", "2027-01-01T10:00", india)).toBe(false);
  });
  it("matches a day with \"on\", in the workspace's time", () => {
    const at2 = "2026-12-31T20:30:00.000Z"; // 02:00 on 1 January in India
    for (const actual of [at2, new Date(at2), "2027-01-01T00:00:00.000Z"]) {
      expect(isOnDay(actual, "2027-01-01", india)).toBe(true);
      expect(isOnDay(actual, "2 Jan 2027", india)).toBe(false);
    }
    expect(isOnDay("2027-01-01T18:30:00.000Z", "2027-01-01", india)).toBe(false);
    const is = (operator: string, value: string, createdAt: unknown = at2) => automationConditionMatches({ createdAt }, { field: "createdAt", operator, value }, india);
    expect([is("equals", "2027-01-01"), is("not_equals", "2027-01-01"), is("equals", "2026-12-31"), is("not_equals", "2026-12-31")]).toEqual([true, false, false, true]);
    expect([is("equals", "2027-01-01", null), is("not_equals", "2027-01-01", null)]).toEqual([false, true]);
  });
  it("leaves what isn't a date compared with a day to the text comparison", () => {
    for (const [actual, expected] of [["Batch 2027", "Batch 2027"], ["2027", "2027"], [null, "2027-01-01"], ["2027-01-01T04:30:00.000Z", "2027-01-01T04:30:00.000Z"], [5, "5"]]) expect(isOnDay(actual, expected, india)).toBeNull();
    expect(automationConditionMatches({ intake: "Batch 2027" }, { field: "intake", operator: "equals", value: "batch 2027" })).toBe(true);
  });
  it("matches neither when there is no date", () => {
    for (const nothing of [null, undefined, "", "soon"]) {
      expect(isBeforeOrAfter(nothing, "before", "2027-01-01", india)).toBe(false);
      expect(isBeforeOrAfter(nothing, "after", "2027-01-01", india)).toBe(false);
    }
  });
  it("reads the zone only when a condition compares with a date, also one kept as text", async () => {
    db.queryOne.mockReset().mockResolvedValue({ featureFlags: { generalSettings: { timezone: india } } });
    expect(await conditionTimeZone("t1", [{ field: "status", operator: "equals", value: "before" }])).toBe("UTC");
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(await conditionTimeZone("t1", [{ field: "createdAt", operator: "equals", value: "2027-01-01" }])).toBe(india);
    expect(await conditionTimeZone("t1", { conditions: [{ field: "createdAt", operator: "before", value: "2027-01-01" }] })).toBe(india);
    expect(await conditionTimeZone("t1", { branchesJson: JSON.stringify([{ field: "createdAt", operator: "after", value: "2027-01-01" }]) })).toBe(india);
  });
  it("is what an automation's condition and its paths use", () => {
    const record = { createdAt: "2026-12-31T20:30:00.000Z" };
    const node = { type: "condition", field: "createdAt", operator: "after", value: "2027-01-01" };
    expect(automationConditionMatches(record, { conditions: [node], conditionLogic: "AND" }, india)).toBe(true);
    const edges = [{ source: "c", target: "a", label: "yes" }, { source: "c", target: "b", label: "no" }];
    expect(automationNextEdges(edges, "c", record, node, undefined, india).map((edge) => edge.target)).toEqual(["a"]);
  });
});

describe("where such a time is stored", () => {
  it("a date-time custom field is read in the workspace's zone; a date field keeps its day", () => {
    expect(toStoredValue("DATETIME", "2027-01-05T10:00", { timeZone: "Asia/Kolkata" })?.valueDate).toBe("2027-01-05T04:30:00.000Z");
    expect(toStoredValue("DATE", "2027-01-05", { timeZone: "Asia/Kolkata" })?.valueDate).toBe("2027-01-05T00:00:00.000Z");
    expect(toStoredValue("DATE", "2027-01-05T20:00", { timeZone: "America/New_York" })?.valueDate).toBe("2027-01-05T00:00:00.000Z");
    expect(() => toStoredValue("DATETIME", "2027-02-30T10:00", { timeZone: "Asia/Kolkata" })).toThrow("CUSTOM_FIELD_VALUE_INVALID");
  });

  it("an automation resumes at the time shown, in the step's own zone when it names one", async () => {
    db.queryOne.mockResolvedValue({ featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } });
    const day = new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10);
    expect((await automationDelayDate({ runAt: `${day}T10:00` }, "t1")).toISOString()).toBe(`${day}T04:30:00.000Z`);
    expect((await automationDelayDate({ runAt: `${day}T10:00`, timezone: "Asia/Dubai" }, "t1")).toISOString()).toBe(`${day}T06:00:00.000Z`);
    expect((await automationDelayDate({ runAt: `${day}T10:00`, timezone: "India" }, "t1")).toISOString()).toBe(`${day}T04:30:00.000Z`);
  });
});
