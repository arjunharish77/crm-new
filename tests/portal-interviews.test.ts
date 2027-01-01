import { describe, expect, it } from "vitest";
import * as portal from "@/lib/portals/interviews";
import { calendarFile, changeRules, hoursOn, nextDay, weekdayOf, zoneLabel, type InterviewTime } from "@/lib/portals/interviews";

const INDIA = "Asia/Kolkata", DUBAI = "Asia/Dubai", LONDON = "Europe/London";
const atMinute = (day: string, minute: number, zone = INDIA) => portal.atMinute(day, minute, zone), dayOf = (at: Date | number, zone = INDIA) => portal.dayOf(at, zone), whenText = (at: number, zone = INDIA) => portal.whenText(at, zone);
const freeSlots = (input: Omit<Parameters<typeof portal.freeSlots>[0], "zone">, zone = INDIA) => portal.freeSlots({ ...input, zone });

const MONDAY = "2027-01-04", now = atMinute("2027-01-01", 9 * 60);
const time = (over: Partial<InterviewTime>): InterviewTime => ({ userId: "a", kind: "WEEKLY", fromDate: "2027-01-01", untilDate: null, weekday: 1, startMinute: 600, endMinute: 720, ...over });
const rules = { minutes: 30, gapMinutes: 0, noticeHours: 0, daysAhead: 7 };
const clocks = (slots: Array<{ startsAt: number }>, zone = INDIA) => slots.map((slot) => `${dayOf(slot.startsAt, zone)} ${portal.clockText(slot.startsAt, zone)}`);

describe("interview times", () => {
  it("counts days and hours in India", () => {
    expect(new Date(atMinute(MONDAY, 600)).toISOString()).toBe("2027-01-04T04:30:00.000Z");
    expect(dayOf(new Date("2027-01-03T18:30:00Z"))).toBe(MONDAY);
    expect([weekdayOf(MONDAY), weekdayOf("2027-01-10"), nextDay("2026-12-31")]).toEqual([1, 7, "2027-01-01"]);
    expect(whenText(atMinute(MONDAY, 930))).toBe("Monday 4 January 2027 at 3:30 pm (India time)");
  });
  it("counts by the clock of a workspace elsewhere, and says whose it is", () => {
    expect(new Date(atMinute(MONDAY, 600, DUBAI)).toISOString()).toBe("2027-01-04T06:00:00.000Z");
    expect(whenText(atMinute(MONDAY, 930, DUBAI), DUBAI)).toBe("Monday 4 January 2027 at 3:30 pm (Gulf Standard Time)");
    expect([zoneLabel(LONDON, Date.parse("2027-01-04")), zoneLabel(LONDON, Date.parse("2027-07-04"))]).toEqual(["Greenwich Mean Time", "British Summer Time"]);
    // 19:00 UTC is Monday already in India, and still Sunday in Dubai.
    expect([dayOf(Date.parse("2027-01-03T19:00:00Z")), dayOf(Date.parse("2027-01-03T19:00:00Z"), DUBAI)]).toEqual([MONDAY, "2027-01-03"]);
    const slots = freeSlots({ times: [time({ endMinute: 660 })], busy: [], now, rules }, DUBAI);
    expect(clocks(slots, DUBAI)).toEqual(["2027-01-04 10:00 am", "2027-01-04 10:30 am"]);
    expect(new Date(slots[0].startsAt).toISOString()).toBe("2027-01-04T06:00:00.000Z");
  });
  it("keeps the hours on a day when the clock changes", () => {
    // London goes forward on Sunday 28 March 2027 at 1:00, and back on Sunday 31 October at 2:00.
    const sunday = (fromDate: string, startMinute: number, endMinute: number, from: string) => freeSlots({ times: [time({ fromDate, weekday: 7, startMinute, endMinute })], busy: [], now: Date.parse(`${from}T12:00:00Z`), rules: { ...rules, daysAhead: 2 } }, LONDON);
    const spring = sunday("2027-03-01", 600, 660, "2027-03-27"), autumn = sunday("2027-10-01", 600, 660, "2027-10-30");
    expect([clocks(spring, LONDON), spring.map((slot) => new Date(slot.startsAt).toISOString())]).toEqual([["2027-03-28 10:00 am", "2027-03-28 10:30 am"], ["2027-03-28T09:00:00.000Z", "2027-03-28T09:30:00.000Z"]]);
    expect([clocks(autumn, LONDON), autumn.map((slot) => new Date(slot.startsAt).toISOString())]).toEqual([["2027-10-31 10:00 am", "2027-10-31 10:30 am"], ["2027-10-31T10:00:00.000Z", "2027-10-31T10:30:00.000Z"]]);
    // A whole day then has 23 and 25 hours.
    expect([sunday("2027-03-01", 0, 1440, "2027-03-27").length, sunday("2027-10-01", 0, 1440, "2027-10-30").length]).toEqual([46, 50]);
  });
  it("joins hours that overlap and takes time off out of them", () => {
    const times = [time({}), time({ startMinute: 700, endMinute: 780 }), time({ kind: "ONCE", weekday: null, fromDate: MONDAY, untilDate: MONDAY, startMinute: 900, endMinute: 960 }), time({ kind: "OFF", weekday: null, fromDate: MONDAY, untilDate: MONDAY, startMinute: 630, endMinute: 660 })];
    expect(hoursOn(times, MONDAY)).toEqual([[600, 630], [660, 780], [900, 960]]);
    expect(hoursOn(times, "2027-01-11")).toEqual([[600, 780]]);
    expect(hoursOn(times, "2027-01-05")).toEqual([]);
    expect(hoursOn([time({ untilDate: "2027-01-03" })], MONDAY)).toEqual([]);
  });
  it("offers whole times only, with the gap between them", () => {
    expect(clocks(freeSlots({ times: [time({ endMinute: 700 })], busy: [], now, rules }))).toEqual(["2027-01-04 10:00 am", "2027-01-04 10:30 am", "2027-01-04 11:00 am"]);
    expect(clocks(freeSlots({ times: [time({ endMinute: 700 })], busy: [], now, rules: { ...rules, gapMinutes: 10 } }))).toEqual(["2027-01-04 10:00 am", "2027-01-04 10:40 am"]);
  });
  it("leaves out what is taken, too soon or too far ahead", () => {
    const busy = [{ userId: "a", startsAt: atMinute(MONDAY, 615), endsAt: atMinute(MONDAY, 645) }], both = [time({}), time({ userId: "b" })];
    expect(freeSlots({ times: [time({})], busy, now, rules }).map((slot) => slot.startsAt)).toEqual([atMinute(MONDAY, 660), atMinute(MONDAY, 690)]);
    expect(freeSlots({ times: both, busy, now, rules }).map((slot) => slot.userIds)).toEqual([["b"], ["b"], ["a", "b"], ["a", "b"]]);
    expect(freeSlots({ times: [time({})], busy: [], now: atMinute(MONDAY, 600), rules: { ...rules, noticeHours: 1, daysAhead: 6 } }).map((slot) => slot.startsAt)).toEqual([atMinute(MONDAY, 660), atMinute(MONDAY, 690)]);
    expect(freeSlots({ times: [time({})], busy: [], now, rules: { ...rules, daysAhead: 2 } })).toEqual([]);
  });
  it("spreads them over the interviewers", () => {
    const at = atMinute(MONDAY, 600), one = (userId: string, minute: number) => ({ userId, startsAt: atMinute(MONDAY, minute), endsAt: atMinute(MONDAY, minute + 30) });
    expect(portal.fairOrder(["a", "b", "c"], [one("a", 700), one("a", 760), one("b", 700)], at, INDIA)).toEqual(["c", "b", "a"]);
  });
  it("lets it be changed until the hour and as often as was set", () => {
    const startsAt = atMinute(MONDAY, 600), set = { changeHours: 24, maxChanges: 2 }, hour = 3_600_000;
    expect(changeRules({ startsAt, changes: 1 }, set, startsAt - 24 * hour)).toMatchObject({ canChange: true, left: 1, why: null });
    expect(changeRules({ startsAt, changes: 1 }, set, startsAt - 24 * hour + 1).why).toMatch(/24 hours before/);
    expect(changeRules({ startsAt, changes: 2 }, set, startsAt - 48 * hour).why).toMatch(/as often as is possible/);
    expect(changeRules({ startsAt, changes: 0 }, { changeHours: 72, maxChanges: 0 }, 0).why).toMatch(/can't be changed here/);
  });
  it("writes a calendar file no text can break out of", () => {
    const file = calendarFile({ uid: "x@portal", revision: 2, startsAt: atMinute(MONDAY, 600), endsAt: atMinute(MONDAY, 630), title: "Interview, one; two\r\nATTENDEE:me", text: "é".repeat(100), url: "https://meet.example.test/abc", now });
    expect(file).toContain("DTSTART:20270104T043000Z\r\n");
    expect(file).toContain("SUMMARY:Interview\\, one\\; two\\nATTENDEE:me\r\n");
    expect(file.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
  });
});
