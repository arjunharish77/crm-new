import { describe, expect, it } from "vitest";
import { FIRST_TRIES, type RuleSettings } from "@/lib/first-call/rules";
import { nextOpen, nextTryAt, type Zone } from "@/lib/first-call/times";

// India: five and a half hours ahead, no summer time. 31 Dec 2026 is a Thursday.
const SHIFT = 330 * 60_000;
const zone: Zone = {
  parts: (at) => { const local = new Date(at.getTime() + SHIFT); return { year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate(), hour: local.getUTCHours(), minute: local.getUTCMinutes() }; },
  toUtc: (year, month, day, hour, minute) => new Date(Date.UTC(year, month - 1, day, hour, minute) - SHIFT),
};
const at = (text: string) => new Date(`${text}:00+05:30`);
const hours: RuleSettings["hours"] = { days: [1, 2, 3, 4, 5, 6], start: "09:00", end: "19:00", skipHolidays: true };
const open = (from: string, more: Partial<typeof hours> = {}, holidays: string[] = []) => nextOpen({ ...hours, ...more }, new Set(holidays), zone, at(from))?.toISOString() ?? null;
const iso = (text: string) => at(text).toISOString();

describe("working time", () => {
  it("is now inside the hours, and the next opening outside them", () => {
    expect(open("2026-12-31T11:20")).toBe(iso("2026-12-31T11:20"));
    expect(open("2026-12-31T06:00")).toBe(iso("2026-12-31T09:00"));
    expect(open("2026-12-31T21:00")).toBe(iso("2027-01-01T09:00"));
  });
  it("doesn't start in the last minute", () => {
    expect(open("2026-12-31T18:58")).toBe(iso("2026-12-31T18:58"));
    expect(open("2026-12-31T18:59")).toBe(iso("2027-01-01T09:00"));
  });
  it("skips days off and, unless told otherwise, holidays", () => {
    expect(open("2027-01-02T20:00")).toBe(iso("2027-01-04T09:00"));
    expect(open("2026-12-31T21:00", {}, ["2027-01-01"])).toBe(iso("2027-01-02T09:00"));
    expect(open("2026-12-31T21:00", { skipHolidays: false }, ["2027-01-01"])).toBe(iso("2027-01-01T09:00"));
  });
  it("uses the workspace's day, not the server's", () => {
    // 00:30 on Monday in India is still Sunday in UTC.
    expect(open("2027-01-04T00:30", { days: [1] })).toBe(iso("2027-01-04T09:00"));
  });
  it("gives up when nothing opens in four weeks", () => {
    const all = Array.from({ length: 40 }, (_, day) => new Date(Date.UTC(2026, 11, 31 + day)).toISOString().slice(0, 10));
    expect(open("2026-12-31T11:00", {}, all)).toBeNull();
  });
});

describe("the next try", () => {
  const next = (done: number, now: string) => nextTryAt(FIRST_TRIES, done, hours, new Set(), zone, at(now))?.toISOString() ?? null;
  it("follows the list, and ends with it", () => {
    expect([next(0, "2026-12-31T11:00"), next(1, "2026-12-31T11:05"), next(2, "2026-12-31T12:10"), next(3, "2026-12-31T18:05"), next(4, "2027-01-01T10:05")])
      .toEqual([iso("2026-12-31T11:05"), iso("2026-12-31T12:05"), iso("2026-12-31T18:00"), iso("2027-01-01T10:00"), null]);
  });
  it("moves into working time", () => {
    expect(next(1, "2026-12-31T18:30")).toBe(iso("2027-01-01T09:00"));
    expect(next(3, "2027-01-02T18:05")).toBe(iso("2027-01-04T09:00"));
  });
  it("makes the evening try an hour later when it is evening already", () => {
    expect(next(2, "2026-12-31T17:56")).toBe(iso("2026-12-31T18:56"));
    expect(next(2, "2026-12-31T17:55")).toBe(iso("2026-12-31T18:00"));
    expect(next(2, "2026-12-31T18:20")).toBe(iso("2027-01-01T09:00"));
  });
});
