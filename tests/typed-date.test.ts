import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// Audit of January 2027, INT-17: the CRM shows 5 January 2027 as 05/01/2027; sent back in (an import, the API,
// a connected app, an automation's step) it was read by `new Date(text)` as 1 May, and 25/01/2027 was refused.
// One reader now reads every typed date (src/lib/typed-date.ts). Nothing below may depend on the zone the
// tests run in: production is UTC, a developer's Mac is India.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

import { FieldRuleError } from "@/lib/field-rules";
import { checkCustomFieldWrite, DateNotReadError, toStoredValue } from "@/lib/repositories/custom-field-values-postgres";
import { isBeforeOrAfter, isOnDay, parseInWorkspaceZone, withWorkspaceTimes } from "@/lib/server/date-format";
import { describeTypedDate, readTypedDate, typedDateHint, typedDay, WORKSPACE_DATE_FORMAT } from "@/lib/typed-date";

const DAY_FIRST = "dd/MM/yyyy", MONTH_FIRST = "MM/dd/yyyy";
/** What the reader makes of a text: the day, then the time and the zone when it has them; null when refused. */
const read = (text: unknown, format?: string) => {
  const date = readTypedDate(text, format);
  if (!date) return null;
  const time = date.hour === null ? "" : ` ${String(date.hour).padStart(2, "0")}:${String(date.minute).padStart(2, "0")}:${String(date.second).padStart(2, "0")}`;
  return `${typedDay(date)}${time}${date.offsetMinutes === null ? "" : ` ${date.offsetMinutes >= 0 ? "+" : "-"}${Math.abs(date.offsetMinutes)}`}`;
};

describe("the reader of typed dates", () => {
  it("knows the workspace's format: every workspace shows a day as dd/MM/yyyy", () => {
    expect(WORKSPACE_DATE_FORMAT).toBe(DAY_FIRST);
    // The two places that say so for a workspace's settings.
    const settings = readFileSync("src/lib/repositories/admin-modules-postgres.ts", "utf8");
    expect(settings.match(/dateFormat: "([^"]+)"/g)).toEqual([`dateFormat: "${DAY_FIRST}"`, `dateFormat: "${DAY_FIRST}"`]);
  });

  // The texts of the audit's test (scratch-int/t09b-dayfirst), with what a day-first workspace must read.
  it.each([
    ["05/01/2027", "2027-01-05"],
    ["5/1/2027", "2027-01-05"],
    ["12/01/2027", "2027-01-12"],
    ["13/01/2027", "2027-01-13"],
    ["25/01/2027", "2027-01-25"],
    ["05-01-2027", "2027-01-05"],
    ["25-01-2027", "2027-01-25"],
    ["05.01.2027", "2027-01-05"],
    ["5 Jan 2027", "2027-01-05"],
    ["Jan 5, 2027", "2027-01-05"],
    ["2027/01/05", "2027-01-05"],
    // A year of two digits is not what the CRM shows: refused, not guessed.
    ["05/01/27", null],
  ])("reads %s in a day-first workspace as %s", (text, expected) => {
    expect(read(text)).toBe(expected);
    expect(read(text, DAY_FIRST)).toBe(expected);
  });

  it.each([
    ["2027-01-05", "2027-01-05"],
    ["2027-1-5", "2027-01-05"],
    ["2027.01.05", "2027-01-05"],
    ["5 January 2027", "2027-01-05"],
    ["5-Jan-2027", "2027-01-05"],
    ["5th January, 2027", "2027-01-05"],
    ["January 5 2027", "2027-01-05"],
    ["Sept 5, 2027", "2027-09-05"],
    ["  05/01/2027  ", "2027-01-05"],
    ["29/02/2028", "2028-02-29"],
    ["2028-02-29", "2028-02-29"],
    ["31/12/1999", "1999-12-31"],
  ])("reads %s as %s", (text, expected) => expect(read(text)).toBe(expected));

  it("reads month first only where the workspace's format is month first", () => {
    expect(read("05/01/2027", MONTH_FIRST)).toBe("2027-05-01");
    expect(read("01/25/2027", MONTH_FIRST)).toBe("2027-01-25");
    expect(read("25/01/2027", MONTH_FIRST)).toBeNull();
    expect(read("13/25/2004", MONTH_FIRST)).toBeNull();
    // The year first and a month's name mean the same day in every workspace.
    for (const format of [DAY_FIRST, MONTH_FIRST, "yyyy-MM-dd"]) expect([read("2027-01-05", format), read("5 Jan 2027", format), read("Jan 5, 2027", format)]).toEqual(["2027-01-05", "2027-01-05", "2027-01-05"]);
    // A workspace that shows the year first has no second way to write numbers.
    expect(read("05/01/2027", "yyyy-MM-dd")).toBeNull();
  });

  it("reads a year of two digits as 20xx only where the workspace's format shows one", () => {
    expect(read("05/01/27", "dd/MM/yy")).toBe("2027-01-05");
    expect(read("05/01/27", "MM/dd/yy")).toBe("2027-05-01");
    expect(read("05/01/27", DAY_FIRST)).toBeNull();
  });

  // Excel writes dates like this into a CSV file. With the month's name, day and month can't be mixed up.
  it.each([
    ["5-Jan-27", "2027-01-05"], ["05-Jan-04", "2004-01-05"], ["12-Nov-98", "1998-11-12"], ["5 Jan 49", "2049-01-05"], ["5 Jan 50", "1950-01-05"], ["Jan 5, 27", "2027-01-05"],
    ["5 Jan 10:30", null], ["5-Jan-270", null], ["5-Jan-7", null],
  ])("reads a two-digit year after a month's name: %s", (text, day) => {
    expect(read(text)).toBe(day);
  });

  it.each([
    "13/25/2004", "31/02/2027", "30/02/2028", "29/02/2027", "2027-02-30", "2027-13-01", "00/01/2027", "32/01/2027", "31/04/2027", "31 Apr 2027",
    "soon", "tomorrow", "next Monday", "5 Foo 2027", "Janu 5, 2027", "2027", "01/2027", "05/01", "05/01/202", "05/01/20277", "5/1/2027x", "2027-01-05Z", "2027-01-05T",
    "05/01-2027", "1700000000000", "0204-01-05", "", "   ", "x".repeat(90),
  ])("refuses %j", (text) => expect(read(text)).toBeNull());

  it("refuses what isn't a text", () => {
    for (const value of [null, undefined, true, {}, [], new Date("2027-01-05T00:00:00Z")]) expect(readTypedDate(value)).toBeNull();
  });

  it.each([
    ["2027-01-05T10:00", "2027-01-05 10:00:00"],
    ["2027-01-05 10:00:15", "2027-01-05 10:00:15"],
    ["2027-01-05 9:00", "2027-01-05 09:00:00"],
    ["05/01/2027 10:00", "2027-01-05 10:00:00"],
    // As the CRM's own export writes a date and time.
    ["05/01/2027, 09:15 PM", "2027-01-05 21:15:00"],
    ["05/01/2027 12:05 am", "2027-01-05 00:05:00"],
    ["05/01/2027 12:05 PM", "2027-01-05 12:05:00"],
    ["5 Jan 2027 10:00", "2027-01-05 10:00:00"],
    ["Jan 5, 2027, 10:00", "2027-01-05 10:00:00"],
    ["2027-01-05T10:00:00Z", "2027-01-05 10:00:00 +0"],
    ["2027-01-05T10:00:00.000Z", "2027-01-05 10:00:00 +0"],
    ["2027-01-05T10:00:00+05:30", "2027-01-05 10:00:00 +330"],
    ["2027-01-05 10:00:00+0530", "2027-01-05 10:00:00 +330"],
    ["2027-01-05T10:00:00-04:00", "2027-01-05 10:00:00 -240"],
    ["5 Jan 2027 10:00 GMT", "2027-01-05 10:00:00 +0"],
    ["Tue, 05 Jan 2027 10:00:00 GMT", "2027-01-05 10:00:00 +0"],
    ["Tue Jan 05 2027 10:00:00 GMT+0530 (India Standard Time)", "2027-01-05 10:00:00 +330"],
  ])("reads %s with its time as %s", (text, expected) => expect(read(text)).toBe(expected));

  it.each(["2027-01-05T25:00", "2027-01-05 10:60", "2027-01-05 10:00:61", "05/01/2027 13:00 PM", "05/01/2027 0:30 am", "2027-01-05T10:00+15:00", "10:00 05/01/2027", "05/01/2027 at 10"])("refuses the time in %j", (text) => expect(read(text)).toBeNull());

  it("says what to write, with the workspace's own format", () => {
    expect(typedDateHint()).toBe("Write dates as 2027-01-05 or 05/01/2027.");
    expect(typedDateHint(MONTH_FIRST)).toBe("Write dates as 2027-01-05 or 01/05/2027.");
    expect(typedDateHint("yyyy-MM-dd")).toBe("Write dates as 2027-01-05.");
  });

  it("says a read date in words nobody can take for another day", () => {
    const words = (text: string) => describeTypedDate(readTypedDate(text)!);
    expect(words("05/01/2004")).toBe("5 Jan 2004");
    expect(words("25/12/2027")).toBe("25 Dec 2027");
    expect(words("05/01/2027, 09:15 PM")).toBe("5 Jan 2027, 21:15");
    expect(words("2027-01-05T10:00:30+05:30")).toBe("5 Jan 2027, 10:00:30 UTC+05:30");
    expect(words("2027-01-05T10:00:00Z")).toBe("5 Jan 2027, 10:00 UTC");
  });
});

describe("a typed date in a custom Date field", () => {
  const stored = (type: string, value: unknown, timeZone?: string) => toStoredValue(type, value, { timeZone })?.valueDate;

  // The audit's test stored 05/01/2027 as 1 May, 12/01/2027 as 1 December, and refused 25/01/2027.
  it.each([
    ["05/01/2027", "2027-01-05T00:00:00.000Z"],
    ["5/1/2027", "2027-01-05T00:00:00.000Z"],
    ["12/01/2027", "2027-01-12T00:00:00.000Z"],
    ["13/01/2027", "2027-01-13T00:00:00.000Z"],
    ["25/01/2027", "2027-01-25T00:00:00.000Z"],
    ["05-01-2027", "2027-01-05T00:00:00.000Z"],
    ["25-01-2027", "2027-01-25T00:00:00.000Z"],
    ["05.01.2027", "2027-01-05T00:00:00.000Z"],
    ["5 Jan 2027", "2027-01-05T00:00:00.000Z"],
    ["Jan 5, 2027", "2027-01-05T00:00:00.000Z"],
    ["2027/01/05", "2027-01-05T00:00:00.000Z"],
    ["2027-01-05", "2027-01-05T00:00:00.000Z"],
    ["29/02/2028", "2028-02-29T00:00:00.000Z"],
  ])("keeps %s as the day %s, whatever the workspace's zone", (text, expected) => {
    for (const zone of [undefined, "Asia/Kolkata", "UTC", "America/New_York"]) expect(stored("DATE", text, zone)).toBe(expected);
  });

  it("drops a time sent with a day, and keeps a moment that names its zone", () => {
    expect(stored("DATE", "05/01/2027 21:30", "Asia/Kolkata")).toBe("2027-01-05T00:00:00.000Z");
    expect(stored("DATE", "2027-01-05T20:00", "America/New_York")).toBe("2027-01-05T00:00:00.000Z");
    expect(stored("DATE", "2004-01-05T00:00:00.000Z")).toBe("2004-01-05T00:00:00.000Z");
    expect(stored("DATE", "2027-01-04T18:30:00.000Z", "Asia/Kolkata")).toBe("2027-01-04T18:30:00.000Z");
    expect(stored("DATE", new Date("2027-01-05T00:00:00.000Z"))).toBe("2027-01-05T00:00:00.000Z");
  });

  it("reads a date and time in the workspace's zone, India and UTC", () => {
    expect(stored("DATETIME", "05/01/2027 10:00", "Asia/Kolkata")).toBe("2027-01-05T04:30:00.000Z");
    expect(stored("DATETIME", "05/01/2027, 09:15 PM", "Asia/Kolkata")).toBe("2027-01-05T15:45:00.000Z");
    expect(stored("DATETIME", "05/01/2027 10:00", "UTC")).toBe("2027-01-05T10:00:00.000Z");
    expect(stored("DATETIME", "5 Jan 2027 10:00", "Asia/Kolkata")).toBe("2027-01-05T04:30:00.000Z");
    expect(stored("DATETIME", "2027-01-05T10:00", "Asia/Kolkata")).toBe("2027-01-05T04:30:00.000Z");
    expect(stored("DATETIME", "2027-01-05T10:00:00+05:30", "UTC")).toBe("2027-01-05T04:30:00.000Z");
    expect(stored("DATETIME", "05/01/2027", "Asia/Kolkata")).toBe("2027-01-05T00:00:00.000Z");
    // With no zone given it is UTC, as on the production server, never the zone of the machine.
    expect(stored("DATETIME", "05/01/2027 10:00")).toBe("2027-01-05T10:00:00.000Z");
  });

  it.each(["13/25/2004", "31/02/2027", "05/01/27", "soon", "2027-02-30T10:00", 1700000000000, true])("refuses %j with the old code and what to write", (value) => {
    for (const type of ["DATE", "DATETIME"]) {
      const error = (() => { try { toStoredValue(type, value, { timeZone: "Asia/Kolkata" }); return null; } catch (caught) { return caught; } })();
      expect(error).toBeInstanceOf(DateNotReadError);
      expect((error as DateNotReadError).message).toBe("CUSTOM_FIELD_VALUE_INVALID");
      expect((error as DateNotReadError).hint).toBe("Write dates as 2027-01-05 or 05/01/2027.");
    }
  });

  it("refuses the write with that sentence beside the field, as for a value that breaks a rule", () => {
    const definitions = [
      { id: "f1", key: "dob", label: "Date of birth", type: "DATE", options: null, entityTypeId: null, isRequired: false, order: 1 },
      { id: "f2", key: "visit", label: "Campus visit", type: "DATETIME", options: null, entityTypeId: null, isRequired: false, order: 2 },
      { id: "f3", key: "marks", label: "Marks", type: "NUMBER", options: null, entityTypeId: null, isRequired: false, order: 3 },
    ];
    const check = (values: Record<string, unknown>) => checkCustomFieldWrite({ definitions, values, current: {}, timeZone: "Asia/Kolkata" });
    expect(check({ dob: "13/25/2004", marks: 71 })).toEqual({ refusal: { errors: { dob: "Write dates as 2027-01-05 or 05/01/2027." }, leftBehind: [] }, after: {} });
    expect(check({ dob: "05/01/27", visit: "soon" }).refusal?.errors).toEqual({ dob: "Write dates as 2027-01-05 or 05/01/2027.", visit: "Write dates as 2027-01-05 or 05/01/2027." });
    expect(check({ dob: "05/01/2004", visit: "25/01/2027 10:00", marks: 71 })).toEqual({ refusal: null, after: { dob: "2004-01-05T00:00:00.000Z", visit: "2027-01-25T04:30:00.000Z", marks: 71 } });
    // A number of the wrong kind is still the old error.
    expect(() => check({ marks: "many" })).toThrow("CUSTOM_FIELD_VALUE_INVALID");
  });
});

describe("a typed date where a record's own time is read", () => {
  const moment = (value: unknown, zone = "Asia/Kolkata") => parseInWorkspaceZone(value, zone)?.toISOString() ?? null;

  it.each([
    ["05/01/2027", "2027-01-05T00:00:00.000Z"],
    ["5/1/2027", "2027-01-05T00:00:00.000Z"],
    ["12/01/2027", "2027-01-12T00:00:00.000Z"],
    ["13/01/2027", "2027-01-13T00:00:00.000Z"],
    ["25/01/2027", "2027-01-25T00:00:00.000Z"],
    ["05-01-2027", "2027-01-05T00:00:00.000Z"],
    ["25-01-2027", "2027-01-25T00:00:00.000Z"],
    ["05.01.2027", "2027-01-05T00:00:00.000Z"],
    ["5 Jan 2027", "2027-01-05T00:00:00.000Z"],
    ["Jan 5, 2027", "2027-01-05T00:00:00.000Z"],
    ["2027/01/05", "2027-01-05T00:00:00.000Z"],
    ["05/01/27", null],
    ["13/25/2004", null],
  ])("reads %s as %s in India and in UTC", (text, expected) => {
    expect(moment(text, "Asia/Kolkata")).toBe(expected);
    expect(moment(text, "UTC")).toBe(expected);
  });

  it("keeps a time without a zone as the workspace's time", () => {
    expect(moment("05/01/2027 10:00", "Asia/Kolkata")).toBe("2027-01-05T04:30:00.000Z");
    expect(moment("05/01/2027 10:00", "UTC")).toBe("2027-01-05T10:00:00.000Z");
    expect(moment("05/07/2027 10:00", "America/New_York")).toBe("2027-07-05T14:00:00.000Z");
    expect(moment("2027-01-05T10:00:00+02:00", "Asia/Kolkata")).toBe("2027-01-05T08:00:00.000Z");
    const date = new Date("2027-01-05T10:00:00.123Z");
    expect(parseInWorkspaceZone(date, "Asia/Kolkata")).toBe(date);
    expect(parseInWorkspaceZone(new Date("nothing"), "Asia/Kolkata")).toBeNull();
  });

  it("reads a condition's day the same way", () => {
    const fifthInIndia = "2027-01-05T06:00:00.000Z";
    expect(isOnDay(fifthInIndia, "05/01/2027", "Asia/Kolkata")).toBe(true);
    expect(isOnDay("2027-05-01T06:00:00.000Z", "05/01/2027", "Asia/Kolkata")).toBe(false);
    expect([isBeforeOrAfter(fifthInIndia, "before", "06/01/2027", "Asia/Kolkata"), isBeforeOrAfter(fifthInIndia, "after", "06/01/2027", "Asia/Kolkata")]).toEqual([true, false]);
    expect(isBeforeOrAfter(fifthInIndia, "after", "25/12/2026", "Asia/Kolkata")).toBe(true);
  });

  it("hands an activity's typed day to the database as its day, and a time as the workspace's", async () => {
    db.queryOne.mockReset().mockResolvedValue({ featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } });
    expect(await withWorkspaceTimes("t1", { dueAt: "05/01/2027", completedAt: "25/01/2027", notes: "05/01/2027" }, ["dueAt", "completedAt"])).toEqual({ dueAt: "2027-01-05", completedAt: "2027-01-25", notes: "05/01/2027" });
    // A day needs no zone: the workspace's settings are not read for it.
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(await withWorkspaceTimes("t1", { dueAt: "05/01/2027 10:00", completedAt: "5 Jan 2027 10:00 GMT" }, ["dueAt", "completedAt"])).toEqual({ dueAt: "2027-01-05T04:30:00.000Z", completedAt: "2027-01-05T10:00:00.000Z" });
    // Written as the database reads it by itself: left as it is.
    const plain = { dueAt: "2027-01-05", completedAt: "2027-01-05T10:00:00+05:30", slaTarget: null };
    expect(await withWorkspaceTimes("t1", plain, ["dueAt", "completedAt", "slaTarget"])).toBe(plain);
  });

  it("refuses an activity's date it can't read, with what to write", async () => {
    db.queryOne.mockReset().mockResolvedValue({ featureFlags: { generalSettings: { timezone: "Asia/Kolkata" } } });
    for (const dueAt of ["13/25/2027", "05/01/27", "soon", "2027-02-30T10:00"]) {
      const error = await withWorkspaceTimes("t1", { dueAt }, ["dueAt"]).then(() => null, (caught) => caught);
      expect(error).toBeInstanceOf(FieldRuleError);
      expect(error.message).toBe("Due at: Write dates as 2027-01-05 or 05/01/2027.");
      expect(error.fieldErrors).toEqual({ dueAt: "Write dates as 2027-01-05 or 05/01/2027." });
    }
  });
});

describe("no typed date goes to new Date(text)", () => {
  it.each(["src/lib/typed-date.ts", "src/lib/server/date-format.ts", "src/lib/repositories/custom-field-values-postgres.ts"])("%s", (file) => {
    const code = readFileSync(file, "utf8").split("\n").filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*")).join("\n");
    // `new Date(String(value))` and `new Date(text)` were the two ways in. A stored value and a checked number are fine.
    expect(code).not.toMatch(/new Date\(String\(/);
    expect(code).not.toMatch(/new Date\((?:text|value)\)/);
  });
});
