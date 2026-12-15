import { describe, expect, it } from "vitest";
import {
  decideOccurrence,
  effectiveQuietHours,
  firstOccurrenceAfter,
  latestPastOccurrence,
  localDateTimeToInstant,
  missedRunPolicySchema,
  nextOccurrenceAfter,
  occurrencesBetween,
  parseSchedule,
  planDueOccurrence,
  projectOccurrences,
  quietHoursReleaseAt,
  quietHoursSchema,
  recurrenceOccurrences,
  recurrenceSchema,
  recurrenceToRRule,
  validateSchedule,
  type ParsedSchedule,
  type RecurrenceRule,
} from "@/lib/communication-campaigns/schedule";
import { isValidTimeZone, isoWeekday, dayNumber, resolveLocalDateTime } from "@/lib/communication-campaigns/zoned-time";

// Communications P3 WP-3E (P3_PLAN §6.2, §6.3; owner decision P3-Q8): recurrence, DST gaps and overlaps
// (Asia/Kolkata has no DST; Europe/London and America/New_York do), the missed-run grace and late send,
// quiet hours and the materialisation plan. 2027 DST dates: New York 14 Mar (02:00 -> 03:00) and 7 Nov
// (01:00-01:59 twice); London 28 Mar (01:00 -> 02:00) and 31 Oct (01:00-01:59 twice).

const NY = "America/New_York";
const LON = "Europe/London";
const IST = "Asia/Kolkata";
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const take = <T>(gen: Iterable<T>, n: number) => {
  const out: T[] = [];
  for (const item of gen) {
    out.push(item);
    if (out.length >= n) break;
  }
  return out;
};
const rule = (r: Partial<RecurrenceRule> & Pick<RecurrenceRule, "freq">): RecurrenceRule => recurrenceSchema.parse({ time: "09:00", startDate: "2027-01-01", ...r });
const recurring = (r: RecurrenceRule, timezone: string, extra: Partial<ParsedSchedule> = {}): ParsedSchedule => ({ kind: "RECURRING", timezone, at: null, rule: r, missedRunPolicy: null, quietHours: null, ...extra });

describe("local wall-clock time -> UTC with the DST rules", () => {
  it("Asia/Kolkata has no DST: every local time exists exactly once", () => {
    expect(resolveLocalDateTime({ year: 2027, month: 3, day: 14, hour: 2, minute: 30 }, IST)).toEqual({ instant: new Date("2027-03-13T21:00:00.000Z"), adjustment: "NONE" });
    expect(resolveLocalDateTime({ year: 2027, month: 11, day: 7, hour: 1, minute: 30 }, IST)).toEqual({ instant: new Date("2027-11-06T20:00:00.000Z"), adjustment: "NONE" });
  });

  it("New York spring-forward gap: a nonexistent time runs at the next valid minute (03:00 EDT)", () => {
    for (const minute of [0, 1, 30, 59]) {
      expect(resolveLocalDateTime({ year: 2027, month: 3, day: 14, hour: 2, minute }, NY)).toEqual({ instant: new Date("2027-03-14T07:00:00.000Z"), adjustment: "GAP_NEXT_VALID_MINUTE" });
    }
    expect(resolveLocalDateTime({ year: 2027, month: 3, day: 14, hour: 1, minute: 59 }, NY)).toEqual({ instant: new Date("2027-03-14T06:59:00.000Z"), adjustment: "NONE" });
    expect(resolveLocalDateTime({ year: 2027, month: 3, day: 14, hour: 3, minute: 0 }, NY)).toEqual({ instant: new Date("2027-03-14T07:00:00.000Z"), adjustment: "NONE" });
  });

  it("New York fall-back overlap: an ambiguous time runs once, at the first instance (EDT)", () => {
    expect(resolveLocalDateTime({ year: 2027, month: 11, day: 7, hour: 1, minute: 30 }, NY)).toEqual({ instant: new Date("2027-11-07T05:30:00.000Z"), adjustment: "AMBIGUOUS_FIRST" });
    expect(resolveLocalDateTime({ year: 2027, month: 11, day: 7, hour: 1, minute: 0 }, NY)).toEqual({ instant: new Date("2027-11-07T05:00:00.000Z"), adjustment: "AMBIGUOUS_FIRST" });
    expect(resolveLocalDateTime({ year: 2027, month: 11, day: 7, hour: 0, minute: 59 }, NY)).toEqual({ instant: new Date("2027-11-07T04:59:00.000Z"), adjustment: "NONE" });
    expect(resolveLocalDateTime({ year: 2027, month: 11, day: 7, hour: 2, minute: 0 }, NY)).toEqual({ instant: new Date("2027-11-07T07:00:00.000Z"), adjustment: "NONE" });
  });

  it("London: gap 01:00-01:59 -> 02:00 BST; repeated 01:00-01:59 -> the BST instance", () => {
    expect(resolveLocalDateTime({ year: 2027, month: 3, day: 28, hour: 1, minute: 30 }, LON)).toEqual({ instant: new Date("2027-03-28T01:00:00.000Z"), adjustment: "GAP_NEXT_VALID_MINUTE" });
    expect(resolveLocalDateTime({ year: 2027, month: 10, day: 31, hour: 1, minute: 30 }, LON)).toEqual({ instant: new Date("2027-10-31T00:30:00.000Z"), adjustment: "AMBIGUOUS_FIRST" });
    expect(resolveLocalDateTime({ year: 2027, month: 7, day: 1, hour: 9, minute: 0 }, LON)).toEqual({ instant: new Date("2027-07-01T08:00:00.000Z"), adjustment: "NONE" });
  });

  it("one-time inputs use the same rules; bad input is refused", () => {
    expect(localDateTimeToInstant("2027-03-14", "02:15", NY)).toEqual({ instant: new Date("2027-03-14T07:00:00.000Z"), adjustment: "GAP_NEXT_VALID_MINUTE" });
    expect(localDateTimeToInstant("2027-02-30", "09:00", NY)).toBeNull();
    expect(localDateTimeToInstant("2027-02-01", "24:00", NY)).toBeNull();
    expect(localDateTimeToInstant("2027-02-01", "09:00", "Mars/Olympus")).toBeNull();
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("not a zone")).toBe(false);
  });

  it("weekday maths", () => {
    expect(isoWeekday(dayNumber({ year: 2027, month: 1, day: 4 }))).toBe(1); // Monday
    expect(isoWeekday(dayNumber({ year: 1970, month: 1, day: 1 }))).toBe(4); // Thursday
  });
});

describe("recurrence across DST", () => {
  it("daily 02:30 in New York: one run per day; on the gap day it runs at 03:00", () => {
    const occ = take(recurrenceOccurrences(rule({ freq: "DAILY", time: "02:30", startDate: "2027-03-13" }), NY), 3);
    expect(occ.map(o => [o.localDate, iso(o.at), o.adjustment])).toEqual([
      ["2027-03-13", "2027-03-13T07:30:00.000Z", "NONE"],
      ["2027-03-14", "2027-03-14T07:00:00.000Z", "GAP_NEXT_VALID_MINUTE"],
      ["2027-03-15", "2027-03-15T06:30:00.000Z", "NONE"],
    ]);
  });

  it("daily 01:30 in New York: the repeated hour runs once, at the first 01:30", () => {
    const occ = take(recurrenceOccurrences(rule({ freq: "DAILY", time: "01:30", startDate: "2027-11-06" }), NY), 3);
    expect(occ.map(o => [o.localDate, iso(o.at), o.adjustment])).toEqual([
      ["2027-11-06", "2027-11-06T05:30:00.000Z", "NONE"],
      ["2027-11-07", "2027-11-07T05:30:00.000Z", "AMBIGUOUS_FIRST"],
      ["2027-11-08", "2027-11-08T06:30:00.000Z", "NONE"],
    ]);
    // Exactly one occurrence on 7 November even across both 01:30s.
    const window = occurrencesBetween(rule({ freq: "DAILY", time: "01:30", startDate: "2027-11-06" }), NY,
      new Date("2027-11-07T04:00:00Z"), new Date("2027-11-07T08:00:00Z"), 10);
    expect(window.occurrences.map(o => iso(o.at))).toEqual(["2027-11-07T05:30:00.000Z"]);
  });

  it("daily 01:30 in London across both changes", () => {
    const spring = take(recurrenceOccurrences(rule({ freq: "DAILY", time: "01:30", startDate: "2027-03-27" }), LON), 3);
    expect(spring.map(o => [iso(o.at), o.adjustment])).toEqual([
      ["2027-03-27T01:30:00.000Z", "NONE"], ["2027-03-28T01:00:00.000Z", "GAP_NEXT_VALID_MINUTE"], ["2027-03-29T00:30:00.000Z", "NONE"],
    ]);
    const autumn = take(recurrenceOccurrences(rule({ freq: "DAILY", time: "01:30", startDate: "2027-10-30" }), LON), 3);
    expect(autumn.map(o => [iso(o.at), o.adjustment])).toEqual([
      ["2027-10-30T00:30:00.000Z", "NONE"], ["2027-10-31T00:30:00.000Z", "AMBIGUOUS_FIRST"], ["2027-11-01T01:30:00.000Z", "NONE"],
    ]);
  });

  it("a 09:00 schedule keeps its wall-clock time across DST (UTC moves by an hour)", () => {
    const ny = take(recurrenceOccurrences(rule({ freq: "WEEKLY", byWeekday: ["MO"], startDate: "2027-03-08" }), NY), 2);
    expect(ny.map(o => iso(o.at))).toEqual(["2027-03-08T14:00:00.000Z", "2027-03-15T13:00:00.000Z"]);
    const ist = take(recurrenceOccurrences(rule({ freq: "DAILY", startDate: "2027-03-13" }), IST), 3);
    expect(ist.map(o => iso(o.at))).toEqual(["2027-03-13T03:30:00.000Z", "2027-03-14T03:30:00.000Z", "2027-03-15T03:30:00.000Z"]);
  });
});

describe("recurrence rules", () => {
  it("daily with an interval, count and until", () => {
    expect(take(recurrenceOccurrences(rule({ freq: "DAILY", interval: 3, startDate: "2027-01-01" }), IST), 3).map(o => o.localDate)).toEqual(["2027-01-01", "2027-01-04", "2027-01-07"]);
    const counted = [...recurrenceOccurrences(rule({ freq: "DAILY", count: 3 }), IST)];
    expect(counted.map(o => [o.localDate, o.index])).toEqual([["2027-01-01", 1], ["2027-01-02", 2], ["2027-01-03", 3]]);
    expect(nextOccurrenceAfter(rule({ freq: "DAILY", count: 3 }), IST, counted[2].at)).toBeNull();
    expect([...recurrenceOccurrences(rule({ freq: "DAILY", until: "2027-01-03" }), IST)].map(o => o.localDate)).toEqual(["2027-01-01", "2027-01-02", "2027-01-03"]);
  });

  it("weekly on chosen weekdays, every 2nd week, weeks starting Monday", () => {
    const r = rule({ freq: "WEEKLY", interval: 2, byWeekday: ["FR", "MO", "WE"], startDate: "2027-01-04" });
    expect(take(recurrenceOccurrences(r, IST), 6).map(o => o.localDate)).toEqual(["2027-01-04", "2027-01-06", "2027-01-08", "2027-01-18", "2027-01-20", "2027-01-22"]);
    // A start mid-week skips the earlier days of that week.
    const mid = rule({ freq: "WEEKLY", byWeekday: ["MO", "WE"], startDate: "2027-01-06" });
    expect(take(recurrenceOccurrences(mid, IST), 3).map(o => o.localDate)).toEqual(["2027-01-06", "2027-01-11", "2027-01-13"]);
    // Jumping in from a later instant keeps the 2-week alignment.
    expect(nextOccurrenceAfter(r, IST, new Date("2027-01-10T00:00:00Z"))?.localDate).toBe("2027-01-18");
  });

  it("monthly: a missing day runs on the month's last day; -1 = last day; intervals", () => {
    expect(take(recurrenceOccurrences(rule({ freq: "MONTHLY", byMonthDay: 31, startDate: "2027-01-01" }), IST), 4).map(o => o.localDate)).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
    expect(take(recurrenceOccurrences(rule({ freq: "MONTHLY", byMonthDay: -1, startDate: "2028-01-15" }), IST), 3).map(o => o.localDate)).toEqual(["2028-01-31", "2028-02-29", "2028-03-31"]);
    expect(take(recurrenceOccurrences(rule({ freq: "MONTHLY", interval: 3, byMonthDay: 15, startDate: "2027-01-20" }), IST), 3).map(o => o.localDate)).toEqual(["2027-04-15", "2027-07-15", "2027-10-15"]);
  });

  it("nextOccurrenceAfter is strict; latestPastOccurrence counts superseded ones", () => {
    const r = rule({ freq: "DAILY", startDate: "2027-01-01" });
    expect(iso(nextOccurrenceAfter(r, IST, new Date("2027-01-05T03:30:00.000Z"))?.at)).toBe("2027-01-06T03:30:00.000Z");
    const latest = latestPastOccurrence(r, IST, new Date("2027-01-02T03:30:00.000Z"), new Date("2027-01-05T04:00:00.000Z"));
    expect(iso(latest.occurrence?.at)).toBe("2027-01-05T03:30:00.000Z");
    expect(latest.superseded).toBe(3);
  });

  it("the schema refuses everything outside the subset", () => {
    const bad = [
      { freq: "YEARLY", time: "09:00", startDate: "2027-01-01" },
      { freq: "WEEKLY", time: "09:00", startDate: "2027-01-01" },
      { freq: "WEEKLY", time: "09:00", startDate: "2027-01-01", byWeekday: ["MO", "MO"] },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", byWeekday: ["MO"] },
      { freq: "MONTHLY", time: "09:00", startDate: "2027-01-01" },
      { freq: "MONTHLY", time: "09:00", startDate: "2027-01-01", byMonthDay: 0 },
      { freq: "MONTHLY", time: "09:00", startDate: "2027-01-01", byMonthDay: 32 },
      { freq: "DAILY", time: "9:00", startDate: "2027-01-01" },
      { freq: "DAILY", time: "09:00", startDate: "2027-02-30" },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", interval: 0 },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", interval: 100 },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", count: 2, until: "2027-02-01" },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-05", until: "2027-01-01" },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", count: 1001 },
      { freq: "DAILY", time: "09:00", startDate: "2027-01-01", bySetPos: 1 },
    ];
    for (const value of bad) expect(recurrenceSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    expect(missedRunPolicySchema.safeParse({ lateSend: true, lateSendMaxMinutes: 1441 }).success).toBe(false);
    expect(missedRunPolicySchema.safeParse({ lateSend: true, lateSendMaxMinutes: 1440 }).success).toBe(true);
    expect(quietHoursSchema.safeParse({ enabled: true, start: "21:00", end: "21:00" }).success).toBe(false);
    expect(quietHoursSchema.safeParse({ enabled: true, start: "21:00", end: "09:00", timezone: "Nowhere/City" }).success).toBe(false);
  });

  it("renders the RFC 5545 subset", () => {
    expect(recurrenceToRRule(rule({ freq: "WEEKLY", interval: 2, byWeekday: ["MO", "WE"], time: "09:30", startDate: "2027-01-04", count: 10 }), LON))
      .toBe("DTSTART;TZID=Europe/London:20270104T093000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=MO;BYHOUR=9;BYMINUTE=30;COUNT=10");
    expect(recurrenceToRRule(rule({ freq: "MONTHLY", byMonthDay: -1, startDate: "2027-01-01", until: "2027-06-30" }), NY))
      .toBe("DTSTART;TZID=America/New_York:20270101T090000\nRRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0;UNTIL=20270630T130000Z");
  });
});

describe("missed-run policy (P3-Q8)", () => {
  const at = new Date("2027-01-10T03:30:00.000Z");
  const plus = (ms: number) => new Date(at.getTime() + ms);
  const MIN = 60_000;

  it("30-minute grace, inclusive; later is skipped", () => {
    expect(decideOccurrence(at, plus(-1), null).status).toBe("NOT_DUE");
    expect(decideOccurrence(at, at, null)).toMatchObject({ status: "DUE", reason: "ON_TIME" });
    expect(decideOccurrence(at, plus(30 * MIN), null)).toMatchObject({ status: "DUE", reason: "ON_TIME" });
    expect(decideOccurrence(at, plus(30 * MIN + 1), null)).toMatchObject({ status: "SKIPPED", reason: "MISSED_AFTER_GRACE" });
    expect(decideOccurrence(at, plus(30 * MIN + 1), { lateSend: false, lateSendMaxMinutes: 600 })).toMatchObject({ status: "SKIPPED", reason: "MISSED_AFTER_GRACE" });
  });

  it("opt-in late send up to 24 h (default window 24 h), never longer", () => {
    expect(decideOccurrence(at, plus(31 * MIN), { lateSend: true })).toMatchObject({ status: "DUE", reason: "LATE_SEND" });
    expect(decideOccurrence(at, plus(24 * 60 * MIN), { lateSend: true })).toMatchObject({ status: "DUE", reason: "LATE_SEND" });
    expect(decideOccurrence(at, plus(24 * 60 * MIN + 1), { lateSend: true })).toMatchObject({ status: "SKIPPED", reason: "MISSED_AFTER_LATE_SEND_WINDOW" });
    expect(decideOccurrence(at, plus(120 * MIN), { lateSend: true, lateSendMaxMinutes: 120 })).toMatchObject({ status: "DUE", reason: "LATE_SEND" });
    expect(decideOccurrence(at, plus(121 * MIN), { lateSend: true, lateSendMaxMinutes: 120 })).toMatchObject({ status: "SKIPPED", reason: "MISSED_AFTER_LATE_SEND_WINDOW" });
    // A window shorter than the grace never shortens the grace.
    expect(decideOccurrence(at, plus(25 * MIN), { lateSend: true, lateSendMaxMinutes: 5 })).toMatchObject({ status: "DUE", reason: "ON_TIME" });
  });
});

describe("quiet hours", () => {
  it("B10 meaning: on unless enabled === false, defaults 21:00-09:00, workspace zone unless named", () => {
    expect(effectiveQuietHours(null, IST)).toEqual({ start: { hour: 21, minute: 0 }, end: { hour: 9, minute: 0 }, timezone: IST });
    expect(effectiveQuietHours({ enabled: false }, IST)).toBeNull();
    expect(effectiveQuietHours({ enabled: true, start: "12:00", end: "12:00" }, IST)).toBeNull();
    expect(effectiveQuietHours({ enabled: true, start: "22:00", end: "07:00", timezone: LON }, IST)?.timezone).toBe(LON);
  });

  it("an instant inside the window is released at the window's end", () => {
    const quiet = effectiveQuietHours({ enabled: true, start: "21:00", end: "09:00" }, IST);
    expect(iso(quietHoursReleaseAt(new Date("2027-01-10T16:30:00.000Z"), quiet))).toBe("2027-01-11T03:30:00.000Z"); // 22:00 IST -> 09:00 next day
    expect(iso(quietHoursReleaseAt(new Date("2027-01-10T02:30:00.000Z"), quiet))).toBe("2027-01-10T03:30:00.000Z"); // 08:00 IST -> 09:00
    expect(quietHoursReleaseAt(new Date("2027-01-10T03:30:00.000Z"), quiet)).toBeNull(); // 09:00 is outside [21:00, 09:00)
    expect(quietHoursReleaseAt(new Date("2027-01-10T06:30:00.000Z"), quiet)).toBeNull();
    const lunch = effectiveQuietHours({ enabled: true, start: "12:00", end: "13:00" }, IST);
    expect(iso(quietHoursReleaseAt(new Date("2027-01-10T07:00:00.000Z"), lunch))).toBe("2027-01-10T07:30:00.000Z");
  });

  it("a window ending inside a DST gap ends at the next valid minute", () => {
    const quiet = effectiveQuietHours({ enabled: true, start: "23:00", end: "02:30", timezone: NY }, IST);
    expect(iso(quietHoursReleaseAt(new Date("2027-03-14T05:00:00.000Z"), quiet))).toBe("2027-03-14T07:00:00.000Z"); // 00:00 EST -> 03:00 EDT
  });
});

describe("schedules and the materialisation plan", () => {
  const now = new Date("2027-01-10T03:30:00.000Z");

  it("parseSchedule: one-time or recurring, never both; invalid parts are named", () => {
    expect(parseSchedule({ scheduledAt: "2027-02-01T09:00:00+05:30" }, IST)).toMatchObject({ ok: true, schedule: { kind: "ONE_TIME", timezone: IST } });
    expect(parseSchedule({ recurrence: { freq: "DAILY", time: "09:00", startDate: "2027-01-01" }, timezone: LON }, IST)).toMatchObject({ ok: true, schedule: { kind: "RECURRING", timezone: LON } });
    expect(parseSchedule({ scheduledAt: "2027-02-01T09:00:00Z", recurrence: { freq: "DAILY", time: "09:00", startDate: "2027-01-01" } }, IST)).toEqual({ ok: false, errors: ["SCHEDULE_AMBIGUOUS"] });
    expect(parseSchedule({}, IST)).toEqual({ ok: false, errors: ["SCHEDULE_REQUIRED"] });
    expect(parseSchedule({ scheduledAt: "2027-02-01T09:00:00Z", timezone: "Bad/Zone", missedRunPolicy: { lateSend: "yes" }, quietHours: { start: "x" } }, IST))
      .toEqual({ ok: false, errors: ["SCHEDULE_TIMEZONE_INVALID", "MISSED_RUN_POLICY_INVALID", "QUIET_HOURS_INVALID"] });
    expect(parseSchedule({ scheduledAt: "2027-02-01T09:00:00Z", quietHours: { enabled: false } }, IST)).toMatchObject({ ok: true, schedule: { quietHours: null } });
  });

  it("validateSchedule: first occurrence, past schedules refused, quiet-hours and DST warnings", () => {
    expect(validateSchedule({}, IST, now)).toEqual({ errors: [], warnings: [], firstOccurrenceAt: null });
    expect(validateSchedule({ scheduledAt: "2027-01-09T09:00:00Z" }, IST, now).errors).toEqual(["SCHEDULE_IN_PAST"]);
    expect(validateSchedule({ recurrence: { freq: "DAILY", time: "09:00", startDate: "2026-01-01", until: "2026-12-31" } }, IST, now).errors).toEqual(["RECURRENCE_NO_FUTURE_OCCURRENCE"]);
    const night = validateSchedule({ scheduledAt: "2027-01-20T17:00:00Z" }, IST, now); // 22:30 IST
    expect(night).toEqual({ errors: [], warnings: ["SCHEDULE_IN_QUIET_HOURS"], firstOccurrenceAt: "2027-01-20T17:00:00.000Z" });
    const dst = validateSchedule({ recurrence: { freq: "DAILY", time: "02:30", startDate: "2027-01-01" }, timezone: NY, quietHours: { enabled: false, start: "21:00", end: "09:00" } }, IST, now);
    expect(dst.warnings).toEqual(["SCHEDULE_DST_ADJUSTED"]);
    expect(dst.firstOccurrenceAt).toBe("2027-01-10T07:30:00.000Z");
  });

  it("one-time: due on time, next cleared; 31 minutes late is skipped", () => {
    const schedule = parseSchedule({ scheduledAt: "2027-01-10T03:30:00Z", quietHours: { enabled: false } }, IST);
    if (!schedule.ok) throw new Error("schedule");
    const onTime = planDueOccurrence(schedule.schedule, new Date("2027-01-10T03:30:00Z"), new Date("2027-01-10T03:31:00Z"));
    expect(onTime).toMatchObject({ nextOccurrenceAt: null, run: { status: "DUE", reason: "ON_TIME", kind: "ONE_TIME", occurrenceKey: "2027-01-10T03:30:00.000Z", supersededOccurrences: 0 } });
    expect(iso(onTime.run?.releaseAt)).toBe("2027-01-10T03:31:00.000Z");
    const late = planDueOccurrence(schedule.schedule, new Date("2027-01-10T03:30:00Z"), new Date("2027-01-10T04:00:01Z"));
    expect(late).toMatchObject({ nextOccurrenceAt: null, run: { status: "SKIPPED", reason: "MISSED_AFTER_GRACE", releaseAt: null } });
  });

  it("recurring after an outage: only the latest occurrence is considered, earlier ones superseded", () => {
    const daily = recurring(rule({ freq: "DAILY", startDate: "2027-01-01" }), IST);
    // Scheduler down from 5 Jan 09:00 IST until 9 Jan 09:10 IST.
    const plan = planDueOccurrence(daily, new Date("2027-01-05T03:30:00Z"), new Date("2027-01-09T03:40:00Z"));
    expect(plan.run).toMatchObject({ status: "DUE", reason: "ON_TIME", occurrenceKey: "2027-01-09T03:30:00.000Z", supersededOccurrences: 4, kind: "RECURRING" });
    expect(iso(plan.nextOccurrenceAt)).toBe("2027-01-10T03:30:00.000Z");
    // Down until 9 Jan 10:30 IST: the latest is skipped and the author told; the schedule continues.
    const missed = planDueOccurrence(daily, new Date("2027-01-05T03:30:00Z"), new Date("2027-01-09T05:00:00Z"));
    expect(missed.run).toMatchObject({ status: "SKIPPED", reason: "MISSED_AFTER_GRACE", occurrenceKey: "2027-01-09T03:30:00.000Z", supersededOccurrences: 4 });
    expect(iso(missed.nextOccurrenceAt)).toBe("2027-01-10T03:30:00.000Z");
    // With late send it still starts.
    const lateSend = planDueOccurrence({ ...daily, missedRunPolicy: { lateSend: true } }, new Date("2027-01-05T03:30:00Z"), new Date("2027-01-09T05:00:00Z"));
    expect(lateSend.run).toMatchObject({ status: "DUE", reason: "LATE_SEND" });
  });

  it("a recurring hint that isn't an occurrence only advances; the last occurrence ends the schedule", () => {
    const weekly = recurring(rule({ freq: "WEEKLY", byWeekday: ["MO"], startDate: "2027-01-04", count: 2 }), IST);
    const hint = planDueOccurrence(weekly, new Date("2027-01-05T00:00:00Z"), new Date("2027-01-06T00:00:00Z"));
    expect(hint.run).toBeNull();
    expect(iso(hint.nextOccurrenceAt)).toBe("2027-01-11T03:30:00.000Z");
    const last = planDueOccurrence(weekly, new Date("2027-01-11T03:30:00Z"), new Date("2027-01-11T03:35:00Z"));
    expect(last.run?.status).toBe("DUE");
    expect(last.nextOccurrenceAt).toBeNull();
  });

  it("an occurrence inside quiet hours is materialised on time and released at the window's end", () => {
    const evening = recurring(rule({ freq: "DAILY", time: "22:00", startDate: "2027-01-01" }), IST, { quietHours: effectiveQuietHours(null, IST) });
    const plan = planDueOccurrence(evening, new Date("2027-01-09T16:30:00Z"), new Date("2027-01-09T16:31:00Z"));
    expect(plan.run).toMatchObject({ status: "DUE", reason: "ON_TIME" });
    expect(iso(plan.run?.releaseAt)).toBe("2027-01-10T03:30:00.000Z");
  });

  it("the plan for a DST-gap occurrence records the adjustment and the local time", () => {
    const nightly = recurring(rule({ freq: "DAILY", time: "02:30", startDate: "2027-03-01" }), NY);
    const plan = planDueOccurrence(nightly, new Date("2027-03-14T07:00:00Z"), new Date("2027-03-14T07:05:00Z"));
    expect(plan.run).toMatchObject({ occurrenceKey: "2027-03-14T07:00:00.000Z", adjustment: "GAP_NEXT_VALID_MINUTE", localDateTime: "2027-03-14T03:00" });
    expect(iso(plan.nextOccurrenceAt)).toBe("2027-03-15T06:30:00.000Z");
  });

  it("firstOccurrenceAfter and calendar projection", () => {
    const daily = recurring(rule({ freq: "DAILY", startDate: "2027-01-01" }), IST);
    expect(iso(firstOccurrenceAfter(daily, now))).toBe("2027-01-11T03:30:00.000Z");
    const window = projectOccurrences(daily, new Date("2027-01-11T03:30:00Z"), new Date("2027-01-01T00:00:00Z"), new Date("2027-01-14T00:00:00Z"), 2);
    expect(window.occurrences.map(o => iso(o.at))).toEqual(["2027-01-11T03:30:00.000Z", "2027-01-12T03:30:00.000Z"]);
    expect(window.truncated).toBe(true);
    const once = parseSchedule({ scheduledAt: "2027-01-12T03:30:00Z" }, IST);
    if (!once.ok) throw new Error("schedule");
    expect(projectOccurrences(once.schedule, now, now, new Date("2027-01-20T00:00:00Z"), 5).occurrences.map(o => [iso(o.at), o.localDate, o.localTime])).toEqual([["2027-01-12T03:30:00.000Z", "2027-01-12", "09:00"]]);
    expect(projectOccurrences(once.schedule, now, now, new Date("2027-01-11T00:00:00Z"), 5).occurrences).toEqual([]);
  });
});
