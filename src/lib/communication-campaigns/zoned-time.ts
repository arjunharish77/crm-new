// Communications P3 WP-3E (P3_PLAN §6.2; spec §14 "timezone-aware scheduling"; owner decision P3-Q8):
// wall-clock time in an IANA zone <-> UTC instants, with the documented daylight-saving rules.
// Pure and browser-safe (Intl only, no dependency, no server import).
//
// DST rules (P3-Q8, tested in tests/comm-campaign-schedule.test.ts with Asia/Kolkata, Europe/London and
// America/New_York):
//   - NONEXISTENT local time (spring-forward gap, e.g. 02:30 on the day New York jumps 02:00 -> 03:00):
//     the occurrence runs at the NEXT VALID MINUTE, i.e. the first instant whose local reading is at or
//     after the requested wall time. Every time inside the gap maps to the end of the gap (03:00 local).
//     adjustment = "GAP_NEXT_VALID_MINUTE".
//   - AMBIGUOUS local time (fall-back overlap, e.g. 01:30 on the day New York repeats 01:00-01:59):
//     the occurrence runs ONCE, at the FIRST instance (the earlier UTC instant, still on summer time).
//     adjustment = "AMBIGUOUS_FIRST".
//   - Otherwise adjustment = "NONE". Zones without DST (Asia/Kolkata) are always "NONE".
// Seconds are always zero: schedules have minute resolution.

export type LocalDate = { year: number; month: number; day: number };
export type LocalDateTime = LocalDate & { hour: number; minute: number };
export type DstAdjustment = "NONE" | "GAP_NEXT_VALID_MINUTE" | "AMBIGUOUS_FIRST";
export type ResolvedLocalTime = { instant: Date; adjustment: DstAdjustment };

const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** True for an IANA zone name this runtime knows (e.g. "Europe/London"). */
export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64 || !/^[A-Za-z0-9_+/-]+$/.test(value)) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/** The local wall-clock reading of an instant in a zone (seconds included, for offset maths). */
export function localPartsOf(instant: Date | number, timeZone: string): LocalDateTime & { second: number } {
  const ms = typeof instant === "number" ? instant : instant.getTime();
  const parts = formatter(timeZone).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value ?? "0");
  const hour = get("hour");
  return { year: get("year"), month: get("month"), day: get("day"), hour: hour === 24 ? 0 : hour, minute: get("minute"), second: get("second") };
}

/** The local reading as if it were UTC, in ms (minute resolution). */
function localNaiveMs(ms: number, timeZone: string): number {
  const p = localPartsOf(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
}

/** The zone's UTC offset at an instant, in ms (local - UTC). */
export function offsetMsAt(ms: number, timeZone: string): number {
  const p = localPartsOf(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

function sameWallTime(ms: number, local: LocalDateTime, timeZone: string) {
  const p = localPartsOf(ms, timeZone);
  return p.year === local.year && p.month === local.month && p.day === local.day && p.hour === local.hour && p.minute === local.minute;
}

/**
 * The UTC instant of a local wall-clock time in a zone, applying the DST rules above.
 * Assumes at most one offset change within 24 hours either side (true for every IANA zone in use).
 */
export function resolveLocalDateTime(local: LocalDateTime, timeZone: string): ResolvedLocalTime {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0);
  const before = offsetMsAt(naive - DAY_MS, timeZone);
  const after = offsetMsAt(naive + DAY_MS, timeZone);
  const candidates = [...new Set([naive - before, naive - after, naive - offsetMsAt(naive, timeZone)])]
    .filter(ms => sameWallTime(ms, local, timeZone))
    .sort((a, b) => a - b);
  if (candidates.length >= 2) return { instant: new Date(candidates[0]), adjustment: "AMBIGUOUS_FIRST" };
  if (candidates.length === 1) return { instant: new Date(candidates[0]), adjustment: "NONE" };

  // Gap: the wall time was skipped. Find the first minute whose local reading is at or after it.
  let lo = naive - Math.max(before, after);
  let hi = naive - Math.min(before, after);
  lo = Math.floor(lo / MINUTE_MS) * MINUTE_MS;
  hi = Math.ceil(hi / MINUTE_MS) * MINUTE_MS;
  if (localNaiveMs(hi, timeZone) < naive) hi += DAY_MS; // defensive; never needed for real zones
  while (hi - lo > MINUTE_MS) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
    if (localNaiveMs(mid, timeZone) >= naive) hi = mid;
    else lo = mid;
  }
  return { instant: new Date(localNaiveMs(lo, timeZone) >= naive ? lo : hi), adjustment: "GAP_NEXT_VALID_MINUTE" };
}

// ---------------------------------------------------------------------------------------------
// Local calendar arithmetic on day numbers (days since 1970-01-01), independent of any zone.
// ---------------------------------------------------------------------------------------------
export function dayNumber(date: LocalDate): number {
  return Math.floor(Date.UTC(date.year, date.month - 1, date.day) / DAY_MS);
}

export function fromDayNumber(n: number): LocalDate {
  const d = new Date(n * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** ISO weekday: 1 = Monday ... 7 = Sunday. */
export function isoWeekday(n: number): number {
  return ((((n + 3) % 7) + 7) % 7) + 1;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function parseLocalDate(value: unknown): LocalDate | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (date.year < 2000 || date.year > 2200 || date.month < 1 || date.month > 12 || date.day < 1 || date.day > daysInMonth(date.year, date.month)) return null;
  return date;
}

export function parseTimeOfDay(value: unknown): { hour: number; minute: number } | null {
  if (typeof value !== "string") return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function formatLocalDate(date: LocalDate): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

/** "YYYY-MM-DDTHH:MM" local reading of an instant in a zone (for calendars and notices). */
export function formatLocalDateTime(instant: Date, timeZone: string): string {
  const p = localPartsOf(instant, timeZone);
  return `${formatLocalDate(p)}T${pad(p.hour)}:${pad(p.minute)}`;
}
