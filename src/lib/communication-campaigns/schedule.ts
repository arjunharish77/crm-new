import { z } from "zod";
import {
  dayNumber,
  daysInMonth,
  formatLocalDate,
  formatLocalDateTime,
  fromDayNumber,
  isoWeekday,
  isValidTimeZone,
  localPartsOf,
  parseLocalDate,
  parseTimeOfDay,
  resolveLocalDateTime,
  type DstAdjustment,
} from "@/lib/communication-campaigns/zoned-time";

// Communications P3 WP-3E (P3_PLAN §6.2, §6.3; spec §14; owner decision P3-Q8): the schedule model of an
// engine (COMM_V1) campaign, as pure code. Browser-safe: no server or database imports, no dependency.
//
// SCHEDULE MODEL (stored on "MarketingCampaign" and frozen into each version's content.schedule):
//   scheduleTimezone  IANA zone of the schedule's wall-clock times (default: the workspace's zone).
//   scheduledAt       ONE-TIME schedule: an absolute instant (ISO 8601 with offset). Its wall-clock
//                     input is converted with localDateTimeToInstant (same DST rules) by the UI.
//   recurrence        RECURRING schedule (scheduledAt must then be null), the RRULE subset below.
//   missedRunPolicy   { lateSend: boolean, lateSendMaxMinutes?: 1..1440 } (P3-Q8; see decideOccurrence).
//   quietHours        { enabled, start "HH:MM", end "HH:MM", timezone? } (existing column; see below).
//
// RRULE SUBSET (P3-E6; recurrenceToRRule renders it as RFC 5545 text):
//   freq        DAILY | WEEKLY | MONTHLY                   (RRULE FREQ; no YEARLY/HOURLY/...)
//   interval    1..99, default 1                           (RRULE INTERVAL)
//   time        "HH:MM" local wall-clock time              (RRULE BYHOUR + BYMINUTE, one value each)
//   byWeekday   WEEKLY only, required: MO..SU, 1..7 unique  (RRULE BYDAY without ordinals; WKST=MO)
//   byMonthDay  MONTHLY only, required: 1..31 or -1 (last) (RRULE BYMONTHDAY, a single value)
//   startDate   "YYYY-MM-DD" local date, first possible day (RRULE DTSTART;TZID=<scheduleTimezone>)
//   until       optional "YYYY-MM-DD" local date, inclusive (RRULE UNTIL)
//   count       optional 1..1000 occurrences               (RRULE COUNT; not together with until)
// Not supported: YEARLY and sub-daily frequencies, several times per day, BYSETPOS, ordinal BYDAY
// ("2MO"), BYWEEKNO, BYYEARDAY, EXDATE/RDATE.
// One deliberate difference from RFC 5545 (P3_PLAN §6.2): a MONTHLY day that doesn't exist in a month
// (29-31 in a short month) runs on that month's LAST day instead of being skipped.
// COUNT counts every occurrence of the rule, including ones skipped as missed or superseded.
// DST: see zoned-time.ts (gap -> next valid minute; repeated hour -> once, first instance).
//
// MISSED RUNS (P3-Q8): an occurrence may start up to MISSED_RUN_GRACE_MINUTES (30) after its time.
// Later than that it is recorded as SKIPPED and the author is notified, unless the campaign opted into
// late send, which extends the window up to lateSendMaxMinutes (at most 24 h). After an outage only the
// LATEST past occurrence of a recurring campaign is considered; earlier ones are counted as
// "superseded" on that run and never sent (no burst of old runs).
//
// QUIET HOURS: the existing campaign column, with the B10 meaning: active unless enabled === false
// (the column default is 21:00-09:00), window [start, end) that may cross midnight, evaluated in the
// WORKSPACE zone (as B10 and P3_PLAN §6.2) unless quietHours.timezone names another zone. An occurrence
// inside quiet hours is still materialised on time; its run's releaseAt is the end of the window, and
// the executor (WP-3F) releases no chunk before it.

export const MISSED_RUN_GRACE_MINUTES = 30;
export const LATE_SEND_MAX_MINUTES = 24 * 60;
export const RECURRENCE_MAX_INTERVAL = 99;
export const RECURRENCE_MAX_COUNT = 1000;
/** Hard bound on candidate days scanned in one calculation (about 27 years of daily occurrences). */
const MAX_SCAN = 10_000;

export const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const localDateString = z.string().refine(value => parseLocalDate(value) !== null, "YYYY-MM-DD");
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const timeZone = z.string().refine(isValidTimeZone, "IANA time zone");

export const recurrenceSchema = z.object({
  freq: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
  interval: z.number().int().min(1).max(RECURRENCE_MAX_INTERVAL).optional(),
  time: timeOfDay,
  byWeekday: z.array(z.enum(WEEKDAYS)).min(1).max(7).optional(),
  byMonthDay: z.number().int().min(-1).max(31).refine(value => value !== 0, "1..31 or -1").optional(),
  startDate: localDateString,
  until: localDateString.optional(),
  count: z.number().int().min(1).max(RECURRENCE_MAX_COUNT).optional(),
}).strict().superRefine((rule, ctx) => {
  if (rule.freq === "WEEKLY" && !rule.byWeekday) ctx.addIssue({ code: "custom", path: ["byWeekday"], message: "WEEKLY needs byWeekday" });
  if (rule.freq !== "WEEKLY" && rule.byWeekday) ctx.addIssue({ code: "custom", path: ["byWeekday"], message: "byWeekday is WEEKLY only" });
  if (rule.byWeekday && new Set(rule.byWeekday).size !== rule.byWeekday.length) ctx.addIssue({ code: "custom", path: ["byWeekday"], message: "unique weekdays" });
  if (rule.freq === "MONTHLY" && rule.byMonthDay === undefined) ctx.addIssue({ code: "custom", path: ["byMonthDay"], message: "MONTHLY needs byMonthDay" });
  if (rule.freq !== "MONTHLY" && rule.byMonthDay !== undefined) ctx.addIssue({ code: "custom", path: ["byMonthDay"], message: "byMonthDay is MONTHLY only" });
  if (rule.until !== undefined && rule.count !== undefined) ctx.addIssue({ code: "custom", path: ["count"], message: "until or count, not both" });
  if (rule.until !== undefined && rule.until < rule.startDate) ctx.addIssue({ code: "custom", path: ["until"], message: "until before startDate" });
});
export type RecurrenceRule = z.infer<typeof recurrenceSchema>;

export const missedRunPolicySchema = z.object({
  lateSend: z.boolean(),
  lateSendMaxMinutes: z.number().int().min(1).max(LATE_SEND_MAX_MINUTES).optional(),
}).strict();
export type MissedRunPolicy = z.infer<typeof missedRunPolicySchema>;

export const quietHoursSchema = z.object({
  enabled: z.boolean(),
  start: timeOfDay,
  end: timeOfDay,
  timezone: timeZone.optional(),
}).strict().refine(value => !value.enabled || value.start !== value.end, { message: "start and end must differ", path: ["end"] });
export type QuietHours = z.infer<typeof quietHoursSchema>;

// ---------------------------------------------------------------------------------------------
// Recurrence: candidate local dates, then instants with the DST rules.
// ---------------------------------------------------------------------------------------------
export type Occurrence = {
  at: Date;
  /** The rule's local date and time ("YYYY-MM-DD", "HH:MM") before any DST adjustment. */
  localDate: string;
  localTime: string;
  adjustment: DstAdjustment;
  /** 1-based position in the rule (counts every occurrence since startDate) when known. */
  index: number | null;
};

const WEEKDAY_NUMBER: Record<Weekday, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };

/** Local day numbers matching the rule, ascending, from max(startDate, fromDay) to until. */
function* candidateDays(rule: RecurrenceRule, fromDay: number): Generator<number> {
  const start = dayNumber(parseLocalDate(rule.startDate)!);
  const until = rule.until ? dayNumber(parseLocalDate(rule.until)!) : Number.POSITIVE_INFINITY;
  const interval = rule.interval ?? 1;
  const d0 = Math.max(start, fromDay);
  let scanned = 0;
  if (rule.freq === "DAILY") {
    const k = Math.ceil((d0 - start) / interval);
    for (let d = start + k * interval; d <= until && scanned < MAX_SCAN; d += interval, scanned += 1) yield d;
    return;
  }
  if (rule.freq === "WEEKLY") {
    const weekStart0 = start - (isoWeekday(start) - 1);
    const days = [...new Set(rule.byWeekday!.map(day => WEEKDAY_NUMBER[day]))].sort((a, b) => a - b);
    let week = Math.floor((d0 - weekStart0) / 7);
    if (week % interval) week += interval - (week % interval);
    for (; scanned < MAX_SCAN; week += interval) {
      const base = weekStart0 + week * 7;
      for (const weekday of days) {
        const d = base + weekday - 1;
        scanned += 1;
        if (d < d0) continue;
        if (d > until) return;
        yield d;
      }
    }
    return;
  }
  // MONTHLY
  const s = fromDayNumber(start);
  const f = fromDayNumber(d0);
  let month = (f.year - s.year) * 12 + (f.month - s.month);
  if (month % interval) month += interval - (month % interval);
  for (; scanned < MAX_SCAN; month += interval, scanned += 1) {
    const year = s.year + Math.floor((s.month - 1 + month) / 12);
    const m = ((s.month - 1 + month) % 12) + 1;
    if (year > 2200) return;
    const dim = daysInMonth(year, m);
    const day = rule.byMonthDay === -1 ? dim : Math.min(rule.byMonthDay!, dim);
    const d = dayNumber({ year, month: m, day });
    if (d < d0) continue;
    if (d > until) return;
    yield d;
  }
}

function occurrenceOn(day: number, rule: RecurrenceRule, tz: string, index: number | null): Occurrence {
  const date = fromDayNumber(day);
  const time = parseTimeOfDay(rule.time)!;
  const resolved = resolveLocalDateTime({ ...date, ...time }, tz);
  return { at: resolved.instant, localDate: formatLocalDate(date), localTime: rule.time, adjustment: resolved.adjustment, index };
}

/**
 * Occurrences of a rule in a zone, ascending, with at >= from (all of them when from is omitted).
 * With COUNT the scan always starts at startDate (so the count is exact); otherwise it starts one local
 * day before from (a DST shift never moves an occurrence by a day or more).
 */
export function* recurrenceOccurrences(rule: RecurrenceRule, tz: string, from?: Date): Generator<Occurrence> {
  const fromMs = from ? from.getTime() : Number.NEGATIVE_INFINITY;
  if (rule.count !== undefined) {
    let index = 0;
    for (const day of candidateDays(rule, Number.NEGATIVE_INFINITY)) {
      index += 1;
      if (index > rule.count) return;
      const occurrence = occurrenceOn(day, rule, tz, index);
      if (occurrence.at.getTime() >= fromMs) yield occurrence;
    }
    return;
  }
  const fromDay = from ? dayNumber(localPartsOf(from, tz)) - 1 : Number.NEGATIVE_INFINITY;
  for (const day of candidateDays(rule, fromDay)) {
    const occurrence = occurrenceOn(day, rule, tz, null);
    if (occurrence.at.getTime() >= fromMs) yield occurrence;
  }
}

/** The first occurrence strictly after an instant, or null when the rule has ended. */
export function nextOccurrenceAfter(rule: RecurrenceRule, tz: string, after: Date): Occurrence | null {
  for (const occurrence of recurrenceOccurrences(rule, tz, new Date(after.getTime() + 1))) return occurrence;
  return null;
}

/** Occurrences with from <= at <= to, at most `limit`. */
export function occurrencesBetween(rule: RecurrenceRule, tz: string, from: Date, to: Date, limit: number): { occurrences: Occurrence[]; truncated: boolean } {
  const occurrences: Occurrence[] = [];
  for (const occurrence of recurrenceOccurrences(rule, tz, from)) {
    if (occurrence.at.getTime() > to.getTime()) return { occurrences, truncated: false };
    if (occurrences.length >= limit) return { occurrences, truncated: true };
    occurrences.push(occurrence);
  }
  return { occurrences, truncated: false };
}

/**
 * The latest occurrence with since <= at <= now, and how many earlier ones in that range it supersedes
 * (P3-Q8 "after an outage only the latest missed run is considered").
 */
export function latestPastOccurrence(rule: RecurrenceRule, tz: string, since: Date, now: Date): { occurrence: Occurrence | null; superseded: number } {
  let latest: Occurrence | null = null;
  let seen = 0;
  for (const occurrence of recurrenceOccurrences(rule, tz, since)) {
    if (occurrence.at.getTime() > now.getTime()) break;
    latest = occurrence;
    seen += 1;
    if (seen >= MAX_SCAN) break;
  }
  return { occurrence: latest, superseded: Math.max(0, seen - 1) };
}

/** A one-time wall-clock input (local date + time in a zone) as an instant, with the DST rules. */
export function localDateTimeToInstant(date: string, time: string, tz: string): { instant: Date; adjustment: DstAdjustment } | null {
  const d = parseLocalDate(date);
  const t = parseTimeOfDay(time);
  if (!d || !t || !isValidTimeZone(tz)) return null;
  return resolveLocalDateTime({ ...d, ...t }, tz);
}

/** RFC 5545 text for the subset (for display and export; the stored form is the JSON rule). */
export function recurrenceToRRule(rule: RecurrenceRule, tz: string): string {
  const compact = (date: string) => date.replace(/-/g, "");
  const [hour, minute] = rule.time.split(":");
  const parts = [`FREQ=${rule.freq}`, `INTERVAL=${rule.interval ?? 1}`];
  if (rule.byWeekday) parts.push(`BYDAY=${rule.byWeekday.join(",")}`, "WKST=MO");
  if (rule.byMonthDay !== undefined) parts.push(`BYMONTHDAY=${rule.byMonthDay}`);
  parts.push(`BYHOUR=${Number(hour)}`, `BYMINUTE=${Number(minute)}`);
  if (rule.count !== undefined) parts.push(`COUNT=${rule.count}`);
  if (rule.until) {
    // RFC 5545: UNTIL is UTC when DTSTART has a TZID; the last local day at the rule's time.
    const last = localDateTimeToInstant(rule.until, rule.time, tz)!.instant;
    parts.push(`UNTIL=${last.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`);
  }
  return `DTSTART;TZID=${tz}:${compact(rule.startDate)}T${hour}${minute}00\nRRULE:${parts.join(";")}`;
}

// ---------------------------------------------------------------------------------------------
// Quiet hours.
// ---------------------------------------------------------------------------------------------
export type EffectiveQuietHours = { start: { hour: number; minute: number }; end: { hour: number; minute: number }; timezone: string };

/**
 * The quiet hours that apply, or null when off. B10 meaning: active unless enabled === false; missing or
 * malformed start/end fall back to 21:00 / 09:00 (fail towards not mailing at night). start === end = off.
 */
export function effectiveQuietHours(value: unknown, workspaceTimeZone: string): EffectiveQuietHours | null {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  if (raw.enabled === false) return null;
  const start = parseTimeOfDay(raw.start) ?? { hour: 21, minute: 0 };
  const end = parseTimeOfDay(raw.end) ?? { hour: 9, minute: 0 };
  if (start.hour === end.hour && start.minute === end.minute) return null;
  const timezone = isValidTimeZone(raw.timezone) ? raw.timezone : workspaceTimeZone;
  return { start, end, timezone };
}

/** When an instant falls inside quiet hours: the instant the window ends (DST rules apply). Else null. */
export function quietHoursReleaseAt(instant: Date, quiet: EffectiveQuietHours | null): Date | null {
  if (!quiet) return null;
  const local = localPartsOf(instant, quiet.timezone);
  const minutes = local.hour * 60 + local.minute;
  const start = quiet.start.hour * 60 + quiet.start.minute;
  const end = quiet.end.hour * 60 + quiet.end.minute;
  const crossesMidnight = start > end;
  const inside = crossesMidnight ? minutes >= start || minutes < end : minutes >= start && minutes < end;
  if (!inside) return null;
  const day = dayNumber(local) + (crossesMidnight && minutes >= start ? 1 : 0);
  const release = resolveLocalDateTime({ ...fromDayNumber(day), hour: quiet.end.hour, minute: quiet.end.minute }, quiet.timezone).instant;
  return release.getTime() > instant.getTime() ? release : null;
}

// ---------------------------------------------------------------------------------------------
// Missed-run policy (P3-Q8).
// ---------------------------------------------------------------------------------------------
export type OccurrenceDecision =
  | { status: "NOT_DUE"; lateByMs: number }
  | { status: "DUE"; reason: "ON_TIME" | "LATE_SEND"; lateByMs: number }
  | { status: "SKIPPED"; reason: "MISSED_AFTER_GRACE" | "MISSED_AFTER_LATE_SEND_WINDOW"; lateByMs: number };

export function lateSendWindowMinutes(policy: MissedRunPolicy | null): number | null {
  if (!policy?.lateSend) return null;
  return Math.min(LATE_SEND_MAX_MINUTES, Math.max(MISSED_RUN_GRACE_MINUTES, policy.lateSendMaxMinutes ?? LATE_SEND_MAX_MINUTES));
}

/** Boundaries are inclusive: exactly 30:00 late is still on time; exactly the late-send maximum still runs. */
export function decideOccurrence(at: Date, now: Date, policy: MissedRunPolicy | null): OccurrenceDecision {
  const lateByMs = now.getTime() - at.getTime();
  if (lateByMs < 0) return { status: "NOT_DUE", lateByMs };
  if (lateByMs <= MISSED_RUN_GRACE_MINUTES * 60_000) return { status: "DUE", reason: "ON_TIME", lateByMs };
  const window = lateSendWindowMinutes(policy);
  if (window === null) return { status: "SKIPPED", reason: "MISSED_AFTER_GRACE", lateByMs };
  if (lateByMs <= window * 60_000) return { status: "DUE", reason: "LATE_SEND", lateByMs };
  return { status: "SKIPPED", reason: "MISSED_AFTER_LATE_SEND_WINDOW", lateByMs };
}

// ---------------------------------------------------------------------------------------------
// A frozen schedule (version content.schedule + quietHours), parsed.
// ---------------------------------------------------------------------------------------------
export type ScheduleInput = {
  scheduledAt?: string | Date | null;
  timezone?: string | null;
  recurrence?: unknown;
  missedRunPolicy?: unknown;
  quietHours?: unknown;
};

export type ParsedSchedule = {
  kind: "ONE_TIME" | "RECURRING";
  timezone: string;
  /** ONE_TIME only. */
  at: Date | null;
  /** RECURRING only. */
  rule: RecurrenceRule | null;
  missedRunPolicy: MissedRunPolicy | null;
  quietHours: EffectiveQuietHours | null;
};

export type ScheduleErrorCode =
  | "SCHEDULE_TIMEZONE_INVALID"
  | "SCHEDULE_REQUIRED"
  | "SCHEDULE_AMBIGUOUS"
  | "SCHEDULE_INVALID"
  | "RECURRENCE_INVALID"
  | "MISSED_RUN_POLICY_INVALID"
  | "QUIET_HOURS_INVALID";

export function parseSchedule(input: ScheduleInput, workspaceTimeZone: string): { ok: true; schedule: ParsedSchedule } | { ok: false; errors: ScheduleErrorCode[] } {
  const errors: ScheduleErrorCode[] = [];
  const timezone = input.timezone ?? workspaceTimeZone;
  if (!isValidTimeZone(timezone)) errors.push("SCHEDULE_TIMEZONE_INVALID");
  let rule: RecurrenceRule | null = null;
  if (input.recurrence !== null && input.recurrence !== undefined) {
    const parsed = recurrenceSchema.safeParse(input.recurrence);
    if (parsed.success) rule = parsed.data;
    else errors.push("RECURRENCE_INVALID");
  }
  let at: Date | null = null;
  if (input.scheduledAt) {
    at = input.scheduledAt instanceof Date ? input.scheduledAt : new Date(String(input.scheduledAt));
    if (Number.isNaN(at.getTime())) errors.push("SCHEDULE_INVALID");
  }
  if (input.recurrence && input.scheduledAt) errors.push("SCHEDULE_AMBIGUOUS");
  if (!input.recurrence && !input.scheduledAt) errors.push("SCHEDULE_REQUIRED");
  let missedRunPolicy: MissedRunPolicy | null = null;
  if (input.missedRunPolicy !== null && input.missedRunPolicy !== undefined) {
    const parsed = missedRunPolicySchema.safeParse(input.missedRunPolicy);
    if (parsed.success) missedRunPolicy = parsed.data;
    else errors.push("MISSED_RUN_POLICY_INVALID");
  }
  // Quiet hours keep the lenient B10 reading at run time; a stored value that is an object but not
  // well formed is still reported here so a submit can refuse it.
  if (input.quietHours !== null && input.quietHours !== undefined && !quietHoursSchema.safeParse(input.quietHours).success
      && !(typeof input.quietHours === "object" && (input.quietHours as Record<string, unknown>).enabled === false)) {
    errors.push("QUIET_HOURS_INVALID");
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    schedule: {
      kind: rule ? "RECURRING" : "ONE_TIME",
      timezone,
      at: rule ? null : at,
      rule,
      missedRunPolicy,
      quietHours: effectiveQuietHours(input.quietHours, workspaceTimeZone),
    },
  };
}

/** The first occurrence strictly after `now` (what the schedule transition should store), or null. */
export function firstOccurrenceAfter(schedule: ParsedSchedule, now: Date): Date | null {
  if (schedule.kind === "ONE_TIME") return schedule.at && schedule.at.getTime() > now.getTime() ? schedule.at : null;
  return nextOccurrenceAfter(schedule.rule!, schedule.timezone, now)?.at ?? null;
}

export type ScheduleValidation = { errors: string[]; warnings: string[]; firstOccurrenceAt: string | null };

/**
 * Submit-time checks for a draft's schedule (proposed for WP-3A draftValidationErrors in place of
 * RECURRENCE_NOT_AVAILABLE). No schedule at all is allowed (a campaign may be approved and launched
 * by hand once execution exists).
 */
export function validateSchedule(input: ScheduleInput, workspaceTimeZone: string, now: Date): ScheduleValidation {
  if (!input.recurrence && !input.scheduledAt) return { errors: [], warnings: [], firstOccurrenceAt: null };
  const parsed = parseSchedule(input, workspaceTimeZone);
  if (!parsed.ok) return { errors: parsed.errors, warnings: [], firstOccurrenceAt: null };
  const first = firstOccurrenceAfter(parsed.schedule, now);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!first) errors.push(parsed.schedule.kind === "ONE_TIME" ? "SCHEDULE_IN_PAST" : "RECURRENCE_NO_FUTURE_OCCURRENCE");
  if (first && quietHoursReleaseAt(first, parsed.schedule.quietHours)) warnings.push("SCHEDULE_IN_QUIET_HOURS");
  if (parsed.schedule.rule) {
    const upcoming = occurrencesBetween(parsed.schedule.rule, parsed.schedule.timezone, now, new Date(now.getTime() + 400 * 86_400_000), 400).occurrences;
    if (upcoming.some(occurrence => occurrence.adjustment !== "NONE")) warnings.push("SCHEDULE_DST_ADJUSTED");
  }
  return { errors, warnings, firstOccurrenceAt: first?.toISOString() ?? null };
}

// ---------------------------------------------------------------------------------------------
// Planning one materialisation step for a campaign whose nextOccurrenceAt <= now (pure).
// ---------------------------------------------------------------------------------------------
export type OccurrencePlan = {
  /** The run to create, or null when no occurrence is due (e.g. the stored hint wasn't an occurrence). */
  run: null | {
    occurrenceAt: Date;
    occurrenceKey: string;
    kind: "ONE_TIME" | "RECURRING";
    status: "DUE" | "SKIPPED";
    reason: "ON_TIME" | "LATE_SEND" | "MISSED_AFTER_GRACE" | "MISSED_AFTER_LATE_SEND_WINDOW";
    lateByMs: number;
    supersededOccurrences: number;
    releaseAt: Date | null;
    adjustment: DstAdjustment;
    localDateTime: string;
  };
  /** The campaign's new nextOccurrenceAt (null = no further occurrence). */
  nextOccurrenceAt: Date | null;
};

/** The occurrence key is the scheduled UTC instant (P3-E5), so it is the same for every scheduler. */
export function occurrenceKeyFor(at: Date): string {
  return at.toISOString();
}

export function planDueOccurrence(schedule: ParsedSchedule, storedNext: Date, now: Date): OccurrencePlan {
  let occurrenceAt: Date | null = null;
  let superseded = 0;
  let adjustment: DstAdjustment = "NONE";
  let nextOccurrenceAt: Date | null = null;
  if (schedule.kind === "ONE_TIME") {
    // The stored instant is the occurrence (it was copied from the approved version's scheduledAt).
    occurrenceAt = storedNext;
  } else {
    const latest = latestPastOccurrence(schedule.rule!, schedule.timezone, storedNext, now);
    occurrenceAt = latest.occurrence?.at ?? null;
    adjustment = latest.occurrence?.adjustment ?? "NONE";
    superseded = latest.superseded;
    nextOccurrenceAt = nextOccurrenceAfter(schedule.rule!, schedule.timezone, now)?.at ?? null;
  }
  if (!occurrenceAt || occurrenceAt.getTime() > now.getTime()) return { run: null, nextOccurrenceAt: schedule.kind === "ONE_TIME" ? storedNext : nextOccurrenceAt };
  const decision = decideOccurrence(occurrenceAt, now, schedule.missedRunPolicy);
  if (decision.status === "NOT_DUE") return { run: null, nextOccurrenceAt: storedNext };
  const releaseAt = decision.status === "DUE" ? quietHoursReleaseAt(now, schedule.quietHours) ?? now : null;
  return {
    run: {
      occurrenceAt,
      occurrenceKey: occurrenceKeyFor(occurrenceAt),
      kind: schedule.kind,
      status: decision.status,
      reason: decision.reason,
      lateByMs: decision.lateByMs,
      supersededOccurrences: superseded,
      releaseAt,
      adjustment,
      localDateTime: formatLocalDateTime(occurrenceAt, schedule.timezone),
    },
    nextOccurrenceAt,
  };
}

/** Upcoming occurrences of a schedule in [from, to] (calendar), starting no earlier than `since`. */
export function projectOccurrences(schedule: ParsedSchedule, since: Date, from: Date, to: Date, limit: number): { occurrences: Occurrence[]; truncated: boolean } {
  const start = new Date(Math.max(since.getTime(), from.getTime()));
  if (schedule.kind === "ONE_TIME") {
    const at = schedule.at;
    if (!at || at.getTime() < start.getTime() || at.getTime() > to.getTime() || limit < 1) return { occurrences: [], truncated: false };
    const local = formatLocalDateTime(at, schedule.timezone);
    return { occurrences: [{ at, localDate: local.slice(0, 10), localTime: local.slice(11), adjustment: "NONE", index: null }], truncated: false };
  }
  return occurrencesBetween(schedule.rule!, schedule.timezone, start, to, limit);
}
