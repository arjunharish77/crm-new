import { describe, expect, it } from "vitest";
import { rowsOfFile } from "@/components/targets/import-numbers-dialog";
import { changesOf, savedCell, typedNumber } from "@/components/targets/number-draft";
import { nextStep } from "@/components/dashboard/my-targets";
import { pointsEarned } from "@/lib/gamification";
import { readNumber, readPeriod } from "@/lib/server/targets/import";
import { definitionFor, openPeriods } from "@/lib/server/targets/refresh";
import { periodChoices, type NumberCell, type NumbersView } from "@/lib/server/targets/store";
import { dayLabel, isDay, numberForPerson, numberForTeam, numberRow, periodEnd, periodLabel, periodStart, shiftPeriod, stepNeeds, targetShare, type TargetNumber } from "@/lib/targets";

// Targets: the weeks and months, which number applies to whom, and what the screens read and send. The counting
// itself is checked against a real database in scripts/targets-smoke.ts.

describe("weeks and months", () => {
  it("start on Monday and on the first", () => {
    expect(periodStart("2027-01-03", "WEEK")).toBe("2026-12-28"); // a Sunday
    expect(periodStart("2027-01-04", "WEEK")).toBe("2027-01-04");
    expect(periodStart("2027-01-31", "MONTH")).toBe("2027-01-01");
  });
  it("move over a year's end and end on their last day", () => {
    expect(shiftPeriod("2026-12-01", "MONTH", 1)).toBe("2027-01-01");
    expect(shiftPeriod("2027-01-01", "MONTH", -1)).toBe("2026-12-01");
    expect(periodEnd("2028-02-01", "MONTH")).toBe("2028-02-29");
    expect(periodEnd("2026-12-28", "WEEK")).toBe("2027-01-03");
  });
  it("read as people write them", () => {
    expect(periodLabel("2027-01-01", "MONTH")).toBe("Jan 2027");
    expect(periodLabel("2027-01-04", "WEEK")).toBe("4 to 10 Jan 2027");
    expect(periodLabel("2027-01-25", "WEEK")).toBe("25 to 31 Jan 2027");
    expect(periodLabel("2026-12-28", "WEEK")).toBe("28 Dec 2026 to 3 Jan 2027");
    expect(dayLabel("2027-01-04")).toBe("4 Jan 2027");
  });
  it("only take days that exist", () => expect(["2027-02-29", "2027-1-4", "", null].map(isDay)).toEqual([false, false, false, false]));
  it("offer the coming three and every one since the start, newest first", () => {
    expect(periodChoices("2026-11-15", "MONTH", "2026-12-27").map((item) => item.start)).toEqual(["2027-03-01", "2027-02-01", "2027-01-01", "2026-12-01", "2026-11-01"]);
  });
  it("are counted from the first to the running one, without the closed ones, and stop at the end date", () => {
    expect(openPeriods({ startsOn: "2026-10-20", endsOn: null }, "MONTH", "2026-12-27", new Set(["2026-10-01"]))).toEqual(["2026-11-01", "2026-12-01"]);
    expect(openPeriods({ startsOn: "2026-10-20", endsOn: "2026-11-02" }, "MONTH", "2026-12-27", new Set())).toEqual(["2026-10-01", "2026-11-01"]);
    expect(openPeriods({ startsOn: "2027-01-04", endsOn: null }, "WEEK", "2026-12-27", new Set())).toEqual([]);
  });
  it("count what was set when they began", () => {
    const row = (metric: string, at: string) => ({ definition: { kind: "READY", metric, credit: "THEN" } as any, createdAt: new Date(at) });
    const rows = [row("LEADS_CREATED", "2026-12-10T00:00:00Z"), row("CALLS_MADE", "2027-01-15T00:00:00Z")];
    expect((definitionFor(rows, new Date("2026-12-01T00:00:00Z")) as any).metric).toBe("LEADS_CREATED");
    expect((definitionFor(rows, new Date("2027-01-01T00:00:00Z")) as any).metric).toBe("LEADS_CREATED");
    expect((definitionFor(rows, new Date("2027-02-01T00:00:00Z")) as any).metric).toBe("CALLS_MADE");
  });
});

describe("which number applies", () => {
  const row = (scope: TargetNumber["scope"], subjectId: string, amount: number | null, extra: Partial<TargetNumber> = {}): TargetNumber => ({ periodType: "MONTH", scope, subjectId, repeats: true, periodStart: "2026-12-01", amount, ...extra });
  const asha = { id: "asha", teamId: "north" };
  it("is the person's own, else the team's, else everyone's", () => {
    const all = [row("EVERYONE", "", 10), row("TEAM_EACH", "north", 20), row("PERSON", "asha", 30)];
    expect(numberForPerson(all, "MONTH", "2027-01-01", asha)).toEqual({ amount: 30, from: "PERSON" });
    expect(numberForPerson(all.slice(0, 2), "MONTH", "2027-01-01", asha)).toEqual({ amount: 20, from: "TEAM_EACH" });
    expect(numberForPerson(all, "MONTH", "2027-01-01", { id: "mina", teamId: null })).toEqual({ amount: 10, from: "EVERYONE" });
    expect(numberForPerson(all, "WEEK", "2027-01-04", asha)).toEqual({ amount: null, from: null });
  });
  it("can be none for one person", () => expect(numberForPerson([row("EVERYONE", "", 10), row("PERSON", "asha", null)], "MONTH", "2027-01-01", asha)).toEqual({ amount: null, from: "PERSON" }));
  it("is a month's own before the one that repeats, and the newest of those", () => {
    const all = [row("EVERYONE", "", 10), row("EVERYONE", "", 15, { periodStart: "2027-02-01" }), row("EVERYONE", "", 99, { repeats: false, periodStart: "2027-03-01" })];
    expect(["2026-11-01", "2026-12-01", "2027-02-01", "2027-03-01", "2027-04-01"].map((start) => numberRow(all, "MONTH", start, "EVERYONE", "")?.amount)).toEqual([undefined, 10, 15, 99, 15]);
  });
  it("stops where it was taken away", () => {
    const all = [row("PERSON", "asha", 30, { endsBefore: "2027-02-01" }), row("EVERYONE", "", 10)];
    expect(["2027-01-01", "2027-02-01"].map((start) => numberForPerson(all, "MONTH", start, asha).amount)).toEqual([30, 10]);
  });
  it("of a team is the one typed, else its people's added up", () => {
    const people = [asha, { id: "ravi", teamId: "north" }, { id: "mina", teamId: "south" }];
    const all = [row("EVERYONE", "", 10), row("PERSON", "asha", 30)];
    expect(numberForTeam(all, "MONTH", "2027-01-01", "north", people)).toBe(40);
    expect(numberForTeam([...all, row("TEAM", "north", 100)], "MONTH", "2027-01-01", "north", people)).toBe(100);
    expect(numberForTeam([], "MONTH", "2027-01-01", "north", people)).toBeNull();
  });
});

describe("shares and steps", () => {
  it("round down, so nearly there isn't there", () => {
    expect([targetShare(996, 1000), targetShare(1000, 1000), targetShare(0, 10), targetShare(5, null), targetShare(29, 100)]).toEqual([99, 100, 0, null, 29]);
  });
  it("need the whole share", () => expect([stepNeeds(40, 100), stepNeeds(33, 120), stepNeeds(0.7, 110)]).toEqual([40, 39.6, 0.77]));
  it("take a target's points back from the level, and no other correction", () => {
    expect(pointsEarned([{ points: 50, entryType: "EARNED" }, { points: -50, entryType: "MANUAL_ADJUSTMENT", triggerEvent: "TARGET_TAKEN_BACK" }, { points: 20, entryType: "EARNED" }, { points: -5, entryType: "REDEEMED" }, { points: 7, entryType: "MANUAL_ADJUSTMENT" }])).toBe(20);
  });
});

describe("numbers from a file", () => {
  const today = "2026-12-27";
  it("read a period the ways people and spreadsheets write it", () => {
    const month = { type: "MONTH", start: "2027-01-01", repeats: false };
    for (const text of ["2027-01", "2027/1", "01/2027", "Jan 2027", "january 2027", "Jan-27", "Jan '27"]) expect(readPeriod(text, today, null), text).toEqual(month);
    const week = { type: "WEEK", start: "2027-01-04", repeats: false };
    for (const text of ["2027-01-04", "06/01/2027", "6-1-2027", "10.01.2027"]) expect(readPeriod(text, today, null), text).toEqual(week);
    expect(readPeriod(" Every  Month ", today, null)).toEqual({ type: "MONTH", start: "2026-12-01", repeats: true });
    expect(readPeriod("weekly", today, null)).toEqual({ type: "WEEK", start: "2026-12-21", repeats: true });
  });
  it("take an empty one only when the target has one kind", () => {
    expect(readPeriod("", today, "MONTH")).toEqual({ type: "MONTH", start: "2026-12-01", repeats: true });
    expect(readPeriod("", today, null)).toBeNull();
  });
  it("refuse what isn't a period", () => { for (const text of ["2027-13", "31/02/2027", "soon", "Foo 2027", "2027"]) expect(readPeriod(text, today, null), text).toBeNull(); });
  it("read numbers with commas and a rupee sign, and nothing else", () => {
    expect(["1,20,000", "₹ 50000", "Rs. 1,000", "12.5", " 40 "].map(readNumber)).toEqual([120000, 50000, 1000, 12.5, 40]);
    expect(["0", "-5", "ten", "", "1e5", "12.345", "99999999999"].map(readNumber)).toEqual(Array(7).fill(null));
  });
  it("find the columns whatever their capitals", () => {
    const headers = ["Email ID", " TARGET ", "Month", "Target number"];
    expect(rowsOfFile(headers, [{ "Email ID": "a@example.com", " TARGET ": "Calls", Month: "2027-01", "Target number": "5" }], true)).toEqual([{ email: "a@example.com", target: "Calls", period: "2027-01", number: "5" }]);
    expect(rowsOfFile(["email", "number"], [], true)).toMatch(/"target" column/);
    expect(rowsOfFile(["email", "number"], [], false)).toEqual([]);
    expect(rowsOfFile(["name", "number"], [], false)).toMatch(/"email" column/);
  });
});

describe("the numbers page", () => {
  const none: NumberCell = { amount: null, from: null, onlyThis: false };
  const view = {
    periodType: "MONTH", periodStart: "2027-01-01", everyone: { amount: 10, from: "EVERYONE", onlyThis: false }, teams: [{ id: "north", name: "North", each: none, together: none, sum: 20 }],
    people: [{ id: "asha", name: "Asha", teamId: "north", amount: 30, from: "PERSON", onlyThis: false }, { id: "ravi", name: "Ravi", teamId: "north", amount: 10, from: "EVERYONE", onlyThis: false }, { id: "mina", name: "Mina", teamId: null, amount: 5, from: "PERSON", onlyThis: true }],
  } as unknown as NumbersView;
  const base = { periodType: "MONTH", periodStart: "2027-01-01" };
  it("knows a cell's own number from one it takes", () => {
    expect(view.people.map((person) => savedCell(person, "PERSON"))).toEqual(["30", "", "5"]);
    expect(savedCell({ amount: null, from: "PERSON", onlyThis: false }, "PERSON")).toBeNull();
  });
  it("sends only what differs", () => {
    expect(changesOf(view, { "PERSON:asha": "30.0", "EVERYONE:": "10", "PERSON:ravi": "" }, true)).toEqual({ changes: [], problem: null });
    expect(changesOf(view, { "PERSON:ravi": "1,200", "TEAM:north": "50", "PERSON:asha": null }, false).changes).toEqual([
      { ...base, scope: "TEAM", subjectId: "north", repeats: false, amount: 50 }, { ...base, scope: "PERSON", subjectId: "asha", repeats: false, amount: null }, { ...base, scope: "PERSON", subjectId: "ravi", repeats: false, amount: 1200 },
    ]);
  });
  it("takes a number away, and says why it can't for one month of a number that repeats", () => {
    expect(changesOf(view, { "PERSON:asha": "" }, true).changes).toEqual([{ ...base, scope: "PERSON", subjectId: "asha", repeats: true, clear: true }]);
    expect(changesOf(view, { "PERSON:mina": "" }, false).changes).toEqual([{ ...base, scope: "PERSON", subjectId: "mina", repeats: false, clear: true }]);
    expect(changesOf(view, { "PERSON:asha": "" }, false).problem).toMatchObject({ key: "PERSON:asha" });
  });
  it("refuses what isn't a number above 0", () => {
    expect(["0", "-1", "x", "1.234"].map(typedNumber)).toEqual([null, null, null, null]);
    expect(changesOf(view, { "PERSON:ravi": "ten" }, true).problem).toMatchObject({ key: "PERSON:ravi", message: expect.stringContaining("Ravi") });
  });
});

describe("My day", () => {
  const item: any = { unit: "count", value: 32, goal: 40, given: 0, next: { percent: 100, needs: 40, points: 50, badge: null } };
  it("says what the next step needs and gives", () => {
    expect(nextStep(item)).toBe("8 more for 50 points");
    expect(nextStep({ ...item, next: { ...item.next, badge: "Star" } })).toBe("8 more for 50 points and the badge Star");
    expect(nextStep({ ...item, next: { ...item.next, points: 0 } })).toBe("8 more to reach 100%");
    expect(nextStep({ ...item, next: null, given: 50 })).toBe("50 points earned");
    expect(nextStep({ ...item, next: null })).toBeNull();
  });
});
