import { zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import type { ReportFilters } from "@/lib/server/report-scope";

// Report dates are calendar days in the workspace's time zone, written YYYY-MM-DD. The server's
// own time zone never decides which day, week or month a record belongs to.

export type ReportPeriod = {
  // SELECTED_DATES: the chosen dates apply. ALL_TIME: every record, whatever dates were chosen.
  // FIXED_WINDOW: the report always covers its own window.
  basis: "SELECTED_DATES" | "ALL_TIME" | "FIXED_WINDOW";
  from: string | null;
  to: string | null;
  note: string | null;
  // Filters the viewer set that this report can't use, so a screen never implies they applied.
  ignoredFilters: Array<"dates" | "owner" | "team">;
};

type Supported = { dates?: boolean; owner?: boolean; team?: boolean };

export function reportPeriod(
  filters: ReportFilters,
  supported: Supported = { dates: true, owner: true, team: true },
  fixed: { from: string; to: string } | null = null,
  note: string | null = null,
): ReportPeriod {
  const ignoredFilters: ReportPeriod["ignoredFilters"] = [...(filters.ignored ?? [])];
  if ((filters.from || filters.to) && !supported.dates) ignoredFilters.push("dates");
  if (filters.ownerIds && !supported.owner) ignoredFilters.push("owner");
  if (filters.teamId && !supported.team) ignoredFilters.push("team");
  if (fixed) return { basis: "FIXED_WINDOW", from: fixed.from, to: fixed.to, note, ignoredFilters };
  if (supported.dates && (filters.from || filters.to)) return { basis: "SELECTED_DATES", from: filters.from, to: filters.to, note, ignoredFilters };
  return { basis: "ALL_TIME", from: null, to: null, note: note ?? (ignoredFilters.includes("dates") ? "This report covers all time. The dates you chose don't apply." : null), ignoredFilters };
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

export function workspaceDay(value: Date | string | number, timeZone: string): string {
  let formatter = dayFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(timeZone, formatter);
  }
  return formatter.format(value instanceof Date ? value : new Date(value));
}

export function addDays(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function addMonths(monthStart: string, count: number): string {
  const [year, month] = monthStart.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + count, 1)).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export type Grain = "day" | "week" | "month";

// The day, week (from Sunday) or month a day is in: first and last day, both included.
export function bucketOf(day: string, grain: Grain): { start: string; end: string } {
  if (grain === "month") {
    const start = `${day.slice(0, 7)}-01`;
    return { start, end: addDays(addMonths(start, 1), -1) };
  }
  if (grain === "week") {
    const start = addDays(day, -new Date(`${day}T00:00:00Z`).getUTCDay());
    return { start, end: addDays(start, 6) };
  }
  return { start: day, end: day };
}

// Every bucket from one day to another, the empty ones too. Bounded, so a mistyped year can't
// build a million rows.
export function bucketsBetween(from: string, to: string, grain: Grain, limit = 4000) {
  const buckets: Array<{ start: string; end: string }> = [];
  for (let next = bucketOf(from, grain); next.start <= to && buckets.length < limit; next = bucketOf(addDays(next.end, 1), grain)) buckets.push(next);
  return buckets;
}

// The dates a scheduled report covers, whole workspace days ending before the day it is sent:
// daily = the day before, weekly = the last 7 days, monthly = the previous calendar month.
export function scheduledPeriod(frequency: string, sentAt: Date, timeZone: string): { from: string; to: string } {
  const today = workspaceDay(sentAt, timeZone);
  if (frequency === "MONTHLY") {
    const thisMonth = bucketOf(today, "month").start;
    return { from: addMonths(thisMonth, -1), to: addDays(thisMonth, -1) };
  }
  return { from: addDays(today, frequency === "WEEKLY" ? -7 : -1), to: addDays(today, -1) };
}

export function startOfWorkspaceDay(day: string, timeZone: string, hour = 0, minute = 0): Date {
  const [year, month, date] = day.split("-").map(Number);
  return zonedWallClockToUTC(year, month, date, hour, minute, timeZone);
}

export type PeriodComparisonPreset = "THIS_MONTH_VS_LAST" | "THIS_WEEK_VS_LAST" | "THIS_QUARTER_VS_LAST";
export type DateRange = { start: Date; end: Date };

// "This month so far" against the same number of days last month. Three weeks of December next to
// all of November always looked like a fall. The whole previous period is returned as well.
export function comparisonRanges(preset: PeriodComparisonPreset, now: Date, timeZone: string) {
  const today = workspaceDay(now, timeZone);
  let currentStart: string;
  let previousStart: string;
  if (preset === "THIS_WEEK_VS_LAST") {
    currentStart = bucketOf(today, "week").start;
    previousStart = addDays(currentStart, -7);
  } else if (preset === "THIS_QUARTER_VS_LAST") {
    const [year, month] = today.split("-").map(Number);
    currentStart = `${year}-${String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
    previousStart = addMonths(currentStart, -3);
  } else {
    currentStart = bucketOf(today, "month").start;
    previousStart = addMonths(currentStart, -1);
  }
  const start = startOfWorkspaceDay(currentStart, timeZone);
  const fullStart = startOfWorkspaceDay(previousStart, timeZone);
  const elapsed = daysBetween(currentStart, today);
  const clock = zonedWallClockParts(now, timeZone);
  const samePoint = startOfWorkspaceDay(addDays(previousStart, elapsed), timeZone, clock.hour, clock.minute);
  // 31 March has no counterpart in February: the shorter month then counts whole.
  const previousEnd = samePoint < start ? samePoint : start;
  return {
    current: { start, end: now } as DateRange,
    previous: { start: fullStart, end: previousEnd } as DateRange,
    previousFull: { start: fullStart, end: start } as DateRange,
    elapsedDays: elapsed + 1,
  };
}
