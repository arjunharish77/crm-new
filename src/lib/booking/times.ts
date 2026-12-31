import { workingDayNumbers } from "@/lib/working-days";
import type { BookingSettings, DayOff } from "./settings";

// Which times can be booked. Hours are the workspace's own clock, whoever looks; the visitor's time zone is only for
// showing. Everything is counted in moments (ms), so a day on which the clock changes is right by itself.

const MINUTE = 60_000;
export type Range = [number, number];

const clocks = new Map<string, Intl.DateTimeFormat>();
function clockFor(zone: string) {
  let clock = clocks.get(zone);
  if (!clock) { clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }); clocks.set(zone, clock); }
  return clock;
}
export const isZone = (zone: unknown): zone is string => { try { return typeof zone === "string" && !!zone && zone.length <= 64 && !!clockFor(zone); } catch { return false; } };
/** What the clock in this zone says, as if it were UTC. */
function wallClock(at: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of clockFor(zone).formatToParts(at)) if (type !== "literal") parts[type] = Number(value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}
export const dayIn = (at: number, zone: string) => new Date(wallClock(at, zone)).toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
/**
 * The moment the clock shows this many minutes after midnight. One that the clock jumps over is moved on by the jump
 * (2:30 becomes 3:30), one that it shows twice is the first of the two.
 */
export function momentOf(day: string, minute: number, zone: string): number {
  const wanted = Date.parse(`${day}T00:00:00Z`) + minute * MINUTE, as = (near: number) => wanted - (wallClock(near, zone) - near);
  // By the clock of a day earlier and of a day later: they differ only around a change.
  const before = as(wanted - 1440 * MINUTE), after = as(wanted + 1440 * MINUTE);
  if (before === after) return before;
  const right = [before, after].filter((at) => wallClock(at, zone) === wanted);
  return right.length ? Math.min(...right) : Math.max(before, after);
}

const minuteOf = (text: unknown, start: number) => { const found = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? "").trim()); return found && Number(found[1]) < 24 && Number(found[2]) < 60 ? Number(found[1]) * 60 + Number(found[2]) : start; };
export type Hours = { start: number; end: number; days: number[] | null };
/** The hours in Agent capacity. They name no days. */
export function personHours(raw: unknown): Hours {
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}, isSet = given.enabled === true;
  return { start: isSet ? minuteOf(given.start, 540) : 540, end: isSet ? minuteOf(given.end, 1080) : 1080, days: null };
}
/** The hours and days of a team; null when it has none. */
export function teamHours(raw: unknown): Hours | null {
  const given = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null, days = workingDayNumbers(given?.days), hasTimes = !!given && (!!given.start || !!given.end);
  return !hasTimes && !days.length ? null : { start: hasTimes ? minuteOf(given!.start, 0) : 0, end: hasTimes ? minuteOf(given!.end, 1440) : 1440, days: days.length ? days : null };
}
const WEEK = [1, 2, 3, 4, 5, 6];
/** Where both are open. Both in order and without overlaps. */
function meet(a: Range[], b: Range[]): Range[] {
  const both: Range[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const from = Math.max(a[i][0], b[j][0]), to = Math.min(a[i][1], b[j][1]);
    if (to > from) both.push([from, to]);
    if (a[i][1] < b[j][1]) i += 1; else j += 1;
  }
  return both;
}
/** Hours that go on past midnight and the next day's: one stretch. */
const joined = (ranges: Range[]) => [...ranges].sort((a, b) => a[0] - b[0]).reduce<Range[]>((all, [from, to]) => { const last = all.at(-1); if (last && from <= last[1]) last[1] = Math.max(last[1], to); else all.push([from, to]); return all; }, []);

export type Host = { userId: string; hours: unknown; daysOff: DayOff[] };
/** `isBooking`: counts for "most a day"; an interview of a portal only takes the time. */
export type Busy = { userId: string; startsAt: number; endsAt: number; isBooking: boolean };
export type Slot = { startsAt: number; userIds: string[] };
export type TimeRules = Pick<BookingSettings, "gapMinutes" | "noticeMinutes" | "daysAhead" | "everyMinutes" | "mostADay">;

/** `team`: the hours of the team, for its page. `only`: just this one time, for whoever is about to book it. */
export type TimesInput = { hosts: Host[]; team?: unknown; busy: Busy[]; now: number; zone: string; minutes: number; rules: TimeRules; only?: number };
/** The last place in `list` (in order) whose value isn't above `at`; -1 when there is none. */
function placeOf(list: readonly number[], at: number): number {
  let from = 0, to = list.length;
  while (from < to) { const half = (from + to) >> 1; if (list[half] <= at) from = half + 1; else to = half; }
  return from - 1;
}

/**
 * Goes through every time each person could take, with as little work as there is: a page of 100 people and 90 days is
 * asked for by anybody. `wants` says whether somebody has to be looked for at all at this place of `starts`.
 */
function look(input: TimesInput, starts: number[], found: (place: number, userId: string) => void, wants: (place: number) => boolean) {
  const { zone, now, rules, only } = input, length = input.minutes * MINUTE, gap = rules.gapMinutes * MINUTE, earliest = now + rules.noticeMinutes * MINUTE;
  // A day before today as well: its hours may go on after midnight. And where each day begins, to the end of the last.
  const first = addDays(dayIn(now, zone), -1), count = rules.daysAhead + 2, begins = Array.from({ length: count + 2 }, (_, index) => momentOf(addDays(first, index), 0, zone));
  const moment = (day: number, minute: number) => {
    const at = day + Math.floor(minute / 1440), rest = minute % 1440;
    return begins[at + 1] - begins[at] === 1440 * MINUTE ? begins[at] + rest * MINUTE : momentOf(addDays(first, at), rest, zone);
  };
  const one = only === undefined ? null : placeOf(begins, only);
  if (one !== null && (one < 1 || one >= count)) return;
  // The next day as well: what begins late may go on after midnight.
  const [from, until] = one === null ? [0, count - 1] : [one - 1, Math.min(one + 1, count - 1)], team = teamHours(input.team), work = team?.days ?? WEEK, weekdayOfFirst = weekday(first);
  const rangesOf = (hours: Hours): Range[] => {
    const ranges: Range[] = [];
    if (hours.start !== hours.end) for (let day = from; day <= until; day += 1) if (work.includes((weekdayOfFirst + day) % 7)) ranges.push([moment(day, hours.start), moment(day, hours.end > hours.start ? hours.end : hours.end + 1440)]);
    return joined(ranges);
  };
  const teamOpen = team ? rangesOf(team) : null, dayOfStart: number[] = [];
  let last = earliest - 1;
  for (let day = Math.max(1, from); day <= until; day += 1) for (let minute = 0; minute < 1440; minute += rules.everyMinutes) {
    const at = moment(day, minute);
    if (at <= last) continue;
    last = at;
    if (only === undefined || at === only) { starts.push(at); dayOfStart.push(day); }
  }
  if (!starts.length) return;
  const busyOf = new Map<string, Busy[]>();
  for (const entry of input.busy) { const list = busyOf.get(entry.userId); if (list) list.push(entry); else busyOf.set(entry.userId, [entry]); }
  const dayPlace = (day: string) => Math.round((Date.parse(day) - Date.parse(first)) / 86_400_000), known = new Map<string, Range[]>();
  for (const host of input.hosts) {
    const hours = personHours(host.hours), key = `${hours.start}-${hours.end}`;
    // Most of a team work the same hours.
    let open = known.get(key);
    if (!open) { open = rangesOf(hours); if (teamOpen) open = meet(open, teamOpen); known.set(key, open); }
    const taken = busyOf.get(host.userId) ?? [], aDay = new Map<number, number>();
    if (rules.mostADay !== null) for (const entry of taken) if (entry.isBooking) { const day = placeOf(begins, entry.startsAt); aDay.set(day, (aDay.get(day) ?? 0) + 1); }
    // The times at which something can't begin, both ends left out: around what is booked, and into a day off.
    const blocks = joinedBlocks([
      ...taken.map((entry): Range => [entry.startsAt - length - gap, entry.endsAt + gap]),
      ...host.daysOff.flatMap((off): Range[] => { const start = dayPlace(off.from), end = dayPlace(off.until) + 1; return end <= from || start > until + 1 ? [] : [[begins[Math.max(0, start)] - length, begins[Math.min(begins.length - 1, end)]]]; }),
    ]);
    let block = 0;
    for (const [opens, closes] of open) {
      for (let place = placeOf(starts, opens - 1) + 1; place < starts.length && starts[place] + length <= closes; place += 1) {
        const at = starts[place];
        while (block < blocks.length && blocks[block][1] <= at) block += 1;
        if ((block < blocks.length && blocks[block][0] < at) || !wants(place) || (rules.mostADay !== null && (aDay.get(dayOfStart[place]) ?? 0) >= rules.mostADay)) continue;
        found(place, host.userId);
      }
    }
  }
}
/** In order and without overlaps. Two that only touch stay apart: the moment between them is free. */
const joinedBlocks = (blocks: Range[]) => blocks.sort((a, b) => a[0] - b[0]).reduce<Range[]>((all, [from, to]) => { const last = all.at(-1); if (last && from < last[1]) last[1] = Math.max(last[1], to); else all.push([from, to]); return all; }, []);

/** Every time that can be booked now, earliest first, and who could take it. */
export function freeTimes(input: TimesInput): Slot[] {
  const starts: number[] = [], who: Array<string[] | undefined> = [];
  look(input, starts, (place, userId) => { (who[place] ??= []).push(userId); }, () => true);
  return starts.flatMap((startsAt, place) => (who[place] ? [{ startsAt, userIds: who[place] }] : []));
}
/** The same times without who: a time somebody has isn't looked at again. */
export function freeStarts(input: TimesInput): number[] {
  const starts: number[] = [], isFree: boolean[] = [];
  look(input, starts, (place) => { isFree[place] = true; }, (place) => !isFree[place]);
  return starts.filter((_, place) => isFree[place]);
}
/** Who gets it: whoever has the fewest bookings coming, so that the work is spread. */
export function pickHost(userIds: string[], busy: Busy[], now: number): string | null {
  const load = new Map(userIds.map((userId) => [userId, 0]));
  for (const { userId, isBooking, endsAt } of busy) if (isBooking && endsAt > now && load.has(userId)) load.set(userId, load.get(userId)! + 1);
  return [...userIds].sort((a, b) => load.get(a)! - load.get(b)! || a.localeCompare(b))[0] ?? null;
}

export const minutesText = (minutes: number) => {
  const [count, word] = minutes >= 2880 && minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes >= 60 && minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${count} ${word}${count === 1 ? "" : "s"}`;
};
/** What the visitor may do with a booking, and why not. */
export function changeRules(booking: { startsAt: Date | number; changes: number; status: string }, changes: BookingSettings["changes"], now: number): { canMove: boolean; canCancel: boolean; until: number; why: string | null } {
  const until = +booking.startsAt - changes.untilMinutes * MINUTE, isOpen = booking.status === "BOOKED" && now <= until, mayMoveMore = booking.changes < changes.most;
  const why = booking.status !== "BOOKED" ? null : now > +booking.startsAt ? "It has begun already." : now > until ? `It can be changed until ${minutesText(changes.untilMinutes)} before it begins.` : !changes.move && !changes.cancel ? "It can't be changed here." : changes.move && !mayMoveMore ? "You have moved it as often as you can." : null;
  return { canMove: isOpen && changes.move && mayMoveMore, canCancel: isOpen && changes.cancel, until, why };
}

const shown = new Map<string, Intl.DateTimeFormat>();
const inZone = (key: string, zone: string, options: Intl.DateTimeFormatOptions, locale = "en-GB") => {
  const id = `${key}|${zone}`;
  let format = shown.get(id);
  if (!format) { format = new Intl.DateTimeFormat(locale, { timeZone: zone, ...options }); shown.set(id, format); }
  return format;
};
const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");
/** "3:30 pm" */
export const clockText = (at: number, zone: string) => plain(inZone("clock", zone, { hour: "numeric", minute: "2-digit", hour12: true }, "en-IN").format(at)).toLowerCase();
/** "Monday 4 January 2027" */
export const dayText = (at: number, zone: string) => inZone("day", zone, { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(at).replace(",", "");
/** "India Standard Time" */
export const zoneName = (zone: string, at = Date.now()) => inZone("zone", zone, { timeZoneName: "long" }).formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? zone;
export const whenText = (at: Date | number, zone: string) => `${dayText(+at, zone)} at ${clockText(+at, zone)} (${zoneName(zone, +at)})`;
/** For the list of times: the days as this zone counts them. */
export function byDay(times: number[], zone: string): Array<{ day: string; label: string; times: number[] }> {
  const days = new Map<string, number[]>();
  for (const at of times) { const day = dayIn(at, zone); days.set(day, [...(days.get(day) ?? []), at]); }
  return [...days].map(([day, list]) => ({ day, label: dayText(list[0], zone), times: list }));
}
