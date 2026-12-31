import type { NextTry, RuleSettings } from "@/lib/first-call/rules";

// When a first call may be made, in the workspace's time zone. The server passes its own clock functions
// (lib/server/date-format.ts), so that this file stays small and can be tried on its own.

export type WallClock = { year: number; month: number; day: number; hour: number; minute: number };
export type Zone = { parts(at: Date): WallClock; toUtc(year: number, month: number, day: number, hour: number, minute: number): Date };
type Hours = RuleSettings["hours"];

const two = (value: number) => String(value).padStart(2, "0");
const clock = (value: string) => { const [hour, minute] = value.split(":").map(Number); return { hour, minute }; };
const dayAfter = (today: WallClock, days: number) => new Date(Date.UTC(today.year, today.month - 1, today.day + days));

/** The first moment at or after `from` in working time, or null when none comes in the next four weeks. */
export function nextOpen(hours: Hours, holidays: ReadonlySet<string>, zone: Zone, from: Date): Date | null {
  const today = zone.parts(from), start = clock(hours.start), end = clock(hours.end);
  for (let days = 0; days < 28; days++) {
    const day = dayAfter(today, days), [year, month, date] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
    if (!hours.days.includes(day.getUTCDay()) || (hours.skipHolidays && holidays.has(`${year}-${two(month)}-${two(date)}`))) continue;
    const opens = zone.toUtc(year, month, date, start.hour, start.minute), closes = zone.toUtc(year, month, date, end.hour, end.minute);
    // Not in the last minute: nobody could accept in time.
    if (from.getTime() < closes.getTime() - 60_000) return from >= opens ? from : opens;
  }
  return null;
}

/** When the next try is due: at least five minutes from now, and inside working time. Null: there is none left. */
export function nextTryAt(tries: NextTry[], done: number, hours: Hours, holidays: ReadonlySet<string>, zone: Zone, now: Date): Date | null {
  const next = tries[done];
  if (!next) return null;
  let at: Date;
  if ("minutes" in next) at = new Date(now.getTime() + next.minutes * 60_000);
  else {
    const day = dayAfter(zone.parts(now), next.day === "NEXT" ? 1 : 0), { hour, minute } = clock(next.at);
    at = zone.toUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute);
    // "The same evening" when it is evening already: an hour from now, or as soon as it is working time again.
    if (at.getTime() < now.getTime() + 5 * 60_000) at = new Date(now.getTime() + 60 * 60_000);
  }
  return nextOpen(hours, holidays, zone, at);
}
