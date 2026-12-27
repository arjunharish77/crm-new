import { queryOne, type Queryable } from "@/lib/db/query";
import { DEFAULT_SERVER_TIME_ZONE } from "@/lib/timezone";
import { resolveRelativeDateRange } from "@/lib/query-filters";

export { DEFAULT_SERVER_TIME_ZONE };

function normalizeTimestamp(value: string) {
  const trimmed = value.trim();
  const hasTimezone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const isDateTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed);
  return isDateTime && !hasTimezone ? `${trimmed.replace(" ", "T")}Z` : trimmed;
}

function parseDate(value: unknown) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(typeof value === "string" ? normalizeTimestamp(value) : String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizeTenantTimeZone(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return DEFAULT_SERVER_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-IN", { timeZone: value }).format(new Date());
    return value;
  } catch {
    return DEFAULT_SERVER_TIME_ZONE;
  }
}

export function isValidTimeZone(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && normalizeTenantTimeZone(value) === value;
}

// Wall-clock day-of-week/hour/minute a UTC instant corresponds to in a given IANA zone --
// for time-window comparisons (e.g. "is it currently within this team's working hours"),
// not display formatting like the rest of this file. Also returns year/month/day (WP10/F16)
// so a caller can construct another instant on the correct calendar day in this same zone
// (see zonedWallClockToUTC below) without a second, separate Intl.DateTimeFormat call.
export function zonedWallClockParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: normalizeTenantTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get("year") || 0),
    month: Number(get("month") || 0),
    day: Number(get("day") || 0),
    dayOfWeek: WEEKDAY_INDEX[get("weekday")] ?? date.getUTCDay(),
    hour: Number(get("hour") || 0),
    minute: Number(get("minute") || 0),
  };
}

// WP10 (F16): the inverse of zonedWallClockParts -- given a Y-M-D-H-M wall-clock reading in
// `timeZone`, returns the concrete UTC instant it represents. Used for scheduling decisions
// (e.g. "the next moment quiet hours end") where a tenant-local wall-clock deadline needs to
// become a real, storable, comparable UTC instant rather than staying implicitly tied to
// whatever timezone the process happens to run under.
export function zonedWallClockToUTC(year: number, month1to12: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const zone = normalizeTenantTimeZone(timeZone);
  const guess = new Date(Date.UTC(year, month1to12 - 1, day, hour, minute, 0));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(guess);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wallAsUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const offsetMs = wallAsUTC - guess.getTime();
  // `guess` shifted back by the zone's own offset at this instant is the real UTC instant whose
  // wall-clock reading IN `timeZone` is exactly year-month1to12-day hour:minute:00.
  return new Date(guess.getTime() - offsetMs);
}

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
// Ends with a time that isn't the offset of a time zone: "28 Dec 2026 10:00", "12/28/2026 9:00 PM".
const ENDS_WITH_TIME = /(?<![+\-:.\d])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[ap]m)?$/i;

/** Whether a text is a date with a time but no time zone ("2026-12-28T10:00"), as a date-time box, a file or an outside system writes it. */
export function isWallClockText(value: unknown): value is string {
  return typeof value === "string" && value.length <= 60 && value.trim().length > 5 && ENDS_WITH_TIME.test(value.trim());
}

/**
 * A date and time given as text. Without a time zone it is the workspace's own time: `new Date()`
 * would read it in the server's zone, which is UTC in production, so "10:00" became 15:30 in India.
 * A text with a zone, a date without a time and anything else are read as they are. Null when it
 * isn't a date, or a day that doesn't exist.
 */
export function parseInWorkspaceZone(value: unknown, timeZone: string): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const wallClock = isWallClockText(value);
  const match = wallClock ? WALL_CLOCK.exec(value.trim()) : null;
  if (match) {
    const [year, month, day, hour, minute, second] = match.slice(1).map((part) => Number(part ?? 0));
    const real = new Date(Date.UTC(year, month - 1, day));
    // 30 February would quietly become 2 March.
    if (real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return null;
    return new Date(zonedWallClockToUTC(year, month, day, hour, minute, timeZone).getTime() + second * 1000);
  }
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  // Another spelling of a time without a zone was read in the server's zone: its clock is what was meant.
  if (wallClock) return new Date(zonedWallClockToUTC(date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), timeZone).getTime() + date.getSeconds() * 1000);
  return date;
}

/**
 * A record's own times on their way into the database: a text without a time zone becomes the moment
 * it means in the workspace. Reads the workspace's zone only when there is such a text.
 */
export async function withWorkspaceTimes<T extends Record<string, unknown>>(tenantId: string | null | undefined, values: T, keys: string[]): Promise<T> {
  const given = keys.filter((key) => isWallClockText(values[key]));
  if (!tenantId || !given.length) return values;
  const timeZone = await getTenantTimeZone(tenantId);
  return { ...values, ...Object.fromEntries(given.map((key) => [key, parseInWorkspaceZone(values[key], timeZone)?.toISOString() ?? values[key]])) };
}

/**
 * "Before" and "after" in a condition (automations, assignment, points, commissions, call scripts, next
 * best action). A day starts at the workspace's midnight, as in the lists' filters (owner, 27 Dec 2026);
 * it was midnight UTC, 05:30 in India. A Date field is kept as its day at 00:00 UTC and is compared as a day.
 */
export function isBeforeOrAfter(actual: unknown, operator: "before" | "after", expected: unknown, timeZone: string): boolean {
  if (actual === null || actual === undefined || actual === "") return false;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay(expected));
  const value = parseInWorkspaceZone(actual, "UTC")?.getTime() ?? Number.NaN;
  const heldAsDay = value % 86_400_000 === 0;
  const limit = !day ? parseInWorkspaceZone(expected, timeZone)?.getTime() ?? Number.NaN
    : heldAsDay ? Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    : zonedWallClockToUTC(Number(day[1]), Number(day[2]), Number(day[3]), 0, 0, timeZone).getTime();
  return operator === "before" ? value < limit : value > limit;
}

/**
 * "On" a day ("Is" in the automation builder): the whole day in the workspace. It compared the text
 * "2027-01-01" with the record's full time and never matched (owner's answer A, 27 Dec 2026). Null when
 * this isn't a date compared with a day, so the caller compares the values as text.
 */
export function isOnDay(actual: unknown, expected: unknown, timeZone: string): boolean | null {
  if (!(actual instanceof Date) && !(typeof actual === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:/.test(actual))) return null;
  const day = isoDay(expected);
  const value = parseInWorkspaceZone(actual, "UTC");
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const { year, month, day: date } = zonedWallClockParts(value, value.getTime() % 86_400_000 === 0 ? "UTC" : timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}` === day;
}

// The automation builder's value is a plain text box: "1 Jan 2027" is the same day as "2027-01-01".
function isoDay(value: unknown): string {
  const text = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) || !/\d{4}/.test(text) || /[:T]\d|\dT/.test(text)) return text;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The workspace's zone for isBeforeOrAfter and isOnDay, read only when these conditions compare with a date. */
export async function conditionTimeZone(tenantId: string | null | undefined, conditions: unknown, client?: Queryable): Promise<string> {
  const text = tenantId ? JSON.stringify(conditions ?? null) : "";
  // A value with a year in it may be a day; reading the zone once too often costs nothing.
  return /"operator\\*":\s*\\*"(before|after)\\*"/.test(text) || /"value\\*":\s*\\*"[^"\\]*\b\d{4}\b/.test(text) ? getTenantTimeZone(tenantId, client) : "UTC";
}

/** An answer that is only a day, or a time without a zone, as the moment it means: a day alone is `dayTime` ("23:59") of that day. */
export function momentOfAnswer(value: unknown, timeZone: string, dayTime: string): unknown {
  const text = typeof value === "string" ? value.trim() : "";
  const full = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T${dayTime}` : text;
  return isWallClockText(full) ? parseInWorkspaceZone(full, timeZone)?.toISOString() ?? value : value;
}

export function timeZoneFromFeatureFlags(featureFlags: unknown) {
  if (!featureFlags || typeof featureFlags !== "object" || Array.isArray(featureFlags)) return DEFAULT_SERVER_TIME_ZONE;
  const generalSettings = (featureFlags as Record<string, unknown>).generalSettings;
  if (!generalSettings || typeof generalSettings !== "object" || Array.isArray(generalSettings)) return DEFAULT_SERVER_TIME_ZONE;
  return normalizeTenantTimeZone((generalSettings as Record<string, unknown>).timezone);
}

// A reservation/import already holding a transaction must read its configuration on that
// client, including uncommitted changes, rather than requesting another pooled connection.
export async function getTenantTimeZone(tenantId: string | null | undefined, client?: Queryable) {
  if (!tenantId) return DEFAULT_SERVER_TIME_ZONE;
  const config = await queryOne<{ featureFlags: Record<string, unknown> | null }>(
    'select "featureFlags" from "TenantConfig" where "tenantId" = $1 limit 1',
    [tenantId],
    client,
  );
  return timeZoneFromFeatureFlags(config?.featureFlags);
}

function dateParts(value: unknown, timeZone = DEFAULT_SERVER_TIME_ZONE, includeSeconds = false) {
  const date = parseDate(value);
  if (!date) return null;
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: normalizeTenantTimeZone(timeZone),
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: includeSeconds ? "2-digit" : undefined,
    hour12: true,
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

export function formatTenantDate(value: unknown, timeZone = DEFAULT_SERVER_TIME_ZONE) {
  const parts = dateParts(value, timeZone);
  if (!parts) return "";
  return `${parts.day}/${parts.month}/${parts.year}`;
}

export function formatTenantDateTime(value: unknown, timeZone = DEFAULT_SERVER_TIME_ZONE, options: { seconds?: boolean } = {}) {
  const parts = dateParts(value, timeZone, options.seconds);
  if (!parts) return "";
  const dayPeriod = parts.dayPeriod?.toUpperCase() ?? "";
  const time = options.seconds ? `${parts.hour}:${parts.minute}:${parts.second}` : `${parts.hour}:${parts.minute}`;
  return `${parts.day}/${parts.month}/${parts.year}, ${time} ${dayPeriod}`.trim();
}

export function formatExportDateValue(value: unknown, timeZone = DEFAULT_SERVER_TIME_ZONE) {
  if (value instanceof Date) return formatTenantDateTime(value, timeZone);
  if (typeof value !== "string") return value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatTenantDate(value, timeZone);
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) return formatTenantDateTime(value, timeZone);
  return value;
}

// Today in the workspace's time zone, as [start, end) ISO instants -- not the server's midnight
// (the server usually runs in UTC, so "today" used to start at 5:30 am in India).
export async function getTenantTodayRange(tenantId: string | null | undefined, now: Date = new Date()) {
  return resolveRelativeDateRange("@today", await getTenantTimeZone(tenantId), now)!;
}
