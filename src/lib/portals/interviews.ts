import { z } from "zod";
import { clockText, dayIn, dayText, momentOf, zoneName } from "@/lib/booking/times";

// Interview times: which ones can be booked, worked out from the hours the interviewers gave. Pure, client-safe.
// Hours are the workspace's own clock (`zone`), whoever looks; everything is counted in moments, so a day on which the
// clock changes is right by itself.

const DAY = 86_400_000, MINUTE = 60_000;
export const dayOf = (at: Date | number, zone: string) => dayIn(+at, zone);
export const atMinute = momentOf;
export const nextDay = (day: string, days = 1) => new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY).toISOString().slice(0, 10);
/** 1 is Monday, 7 is Sunday. */
export const weekdayOf = (day: string) => new Date(`${day}T00:00:00.000Z`).getUTCDay() || 7;
export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const id = z.string().max(64);
export const interviewSettingsSchema = z.strictObject({
  on: z.boolean().default(false),
  /** Booking opens while the record is in one of these stages (or in one of the same name in another programme). */
  stageIds: z.array(id).max(50).default([]),
  /** Where the record goes once a time is booked; empty: it stays. */
  bookedStageId: id.nullish(),
  minutes: z.number().int().min(5).max(240).default(30),
  /** Free time after each one. */
  gapMinutes: z.number().int().min(0).max(120).default(0),
  /** A time can be booked until this long before it. */
  noticeHours: z.number().int().min(0).max(336).default(12),
  daysAhead: z.number().int().min(1).max(120).default(30),
  /** The person may move or cancel it until this long before, and this often. */
  changeHours: z.number().int().min(0).max(336).default(24),
  maxChanges: z.number().int().min(0).max(20).default(2),
  reminderHours: z.array(z.number().int().min(1).max(168)).max(3).default([24, 1]),
  /** What to have ready; on the page and in the message. */
  text: z.string().max(1000).default(""),
});
export type InterviewSettings = z.infer<typeof interviewSettingsSchema>;

export type InterviewTime = { userId: string; kind: "ONCE" | "WEEKLY" | "OFF"; fromDate: string; untilDate: string | null; weekday: number | null; startMinute: number; endMinute: number };
export type Busy = { userId: string; startsAt: Date | number; endsAt: Date | number };
export type Slot = { startsAt: number; userIds: string[] };
type Range = [number, number];

const holds = (time: InterviewTime, day: string) => day >= time.fromDate && (time.untilDate === null || day <= time.untilDate) && (time.kind !== "WEEKLY" || time.weekday === weekdayOf(day));
/** The hours of one interviewer on one day: what they gave, joined where it overlaps, without their time off. */
export function hoursOn(times: InterviewTime[], day: string): Range[] {
  const of = (off: boolean) => times.filter((time) => (time.kind === "OFF") === off && holds(time, day)).map((time): Range => [time.startMinute, time.endMinute]).sort((a, b) => a[0] - b[0]);
  const joined: Range[] = [];
  for (const [from, to] of of(false)) { const last = joined.at(-1); if (last && from <= last[1]) last[1] = Math.max(last[1], to); else joined.push([from, to]); }
  let free = joined;
  for (const [from, to] of of(true)) free = free.flatMap(([start, end]): Range[] => (to <= start || from >= end ? [[start, end]] : [[start, Math.min(end, from)], [Math.max(start, to), end]].filter((part) => part[1] > part[0]) as Range[]));
  return free;
}

type Rules = Pick<InterviewSettings, "minutes" | "gapMinutes" | "noticeHours" | "daysAhead">;
/** Every time that can be booked now, earliest first, and who could hold it. */
export function freeSlots(input: { times: InterviewTime[]; busy: Busy[]; now: number; rules: Rules; zone: string }): Slot[] {
  const { rules, now, zone } = input, length = rules.minutes * MINUTE, gap = rules.gapMinutes * MINUTE, earliest = now + rules.noticeHours * 60 * MINUTE, slots = new Map<number, string[]>();
  // Where each day begins is asked once; on a day of 24 hours the rest is counting.
  const begins = new Map<string, number>(), beginOf = (day: string) => { let at = begins.get(day); if (at === undefined) { at = atMinute(day, 0, zone); begins.set(day, at); } return at; };
  const moment = (day: string, minute: number) => (beginOf(nextDay(day)) - beginOf(day) === DAY ? beginOf(day) + minute * MINUTE : atMinute(day, minute, zone));
  const today = dayOf(now, zone), byUser = new Map<string, InterviewTime[]>();
  for (const time of input.times) byUser.set(time.userId, [...(byUser.get(time.userId) ?? []), time]);
  for (const [userId, times] of byUser) {
    const taken = input.busy.filter((entry) => entry.userId === userId).map((entry): Range => [+entry.startsAt, +entry.endsAt]);
    for (let day = today, left = rules.daysAhead; left >= 0; day = nextDay(day), left -= 1) {
      for (const [from, to] of hoursOn(times, day)) {
        const end = moment(day, to);
        for (let at = moment(day, from); at + length <= end; at += length + gap) {
          if (at < earliest || taken.some(([start, stop]) => at < stop + gap && at + length + gap > start)) continue;
          slots.set(at, [...(slots.get(at) ?? []), userId]);
        }
      }
    }
  }
  return [...slots].sort((a, b) => a[0] - b[0]).map(([startsAt, userIds]) => ({ startsAt, userIds }));
}
/** Who gets it: whoever has the fewest that day, so that the work is spread. */
export function fairOrder(userIds: string[], busy: Busy[], startsAt: number, zone: string): string[] {
  const day = dayOf(startsAt, zone), load = (userId: string) => busy.filter((entry) => entry.userId === userId && dayOf(entry.startsAt, zone) === day).length;
  return [...userIds].sort((a, b) => load(a) - load(b) || busy.filter((entry) => entry.userId === a).length - busy.filter((entry) => entry.userId === b).length || a.localeCompare(b));
}

export { clockText };
const INDIA = "Asia/Kolkata";
/** "India time", or the zone's own name ("Gulf Standard Time"). */
export const zoneLabel = (zone: string, at: Date | number = Date.now()) => (zone === INDIA ? "India time" : zoneName(zone, +at));
/** "Monday 4 January 2027 at 3:30 pm (India time)" */
export const whenText = (at: Date | number, zone: string) => `${dayText(+at, zone)} at ${clockText(+at, zone)} (${zoneLabel(zone, at)})`;
export const hoursText = (hours: number) => (hours % 24 === 0 && hours >= 48 ? `${hours / 24} days` : `${hours} ${hours === 1 ? "hour" : "hours"}`);

/** What the person may do with the one they booked, and why not. */
export function changeRules(booking: { startsAt: Date | number; changes: number }, settings: Pick<InterviewSettings, "changeHours" | "maxChanges">, now: number): { canChange: boolean; until: number; left: number; why: string | null } {
  const until = +booking.startsAt - settings.changeHours * 60 * MINUTE, left = Math.max(0, settings.maxChanges - booking.changes);
  const why = left <= 0 ? (settings.maxChanges ? "You have changed it as often as is possible." : "It can't be changed here.") : now > until ? `It can be changed until ${hoursText(settings.changeHours)} before.` : null;
  return { canChange: !why, until, left, why: why && `${why} Ask us if you can't come.` };
}

const stamp = (at: Date | number) => new Date(+at).toISOString().replace(/[-:]|\.\d{3}/g, "");
const escaped = (text: string) => text.replace(/[\r\n]+/g, "\n").replace(/([\\;,])/g, "\\$1").replace(/\n/g, "\\n");
/** Lines of a calendar file are at most 75 bytes long. */
function folded(line: string): string {
  const parts: string[] = [];
  let now = "";
  for (const sign of line) { if (bytesOf(now + sign) > 73) { parts.push(now); now = ""; } now += sign; }
  return [...parts, now].join("\r\n ");
}
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
export function calendarFile(input: { uid: string; revision: number; startsAt: Date | number; endsAt: Date | number; title: string; text: string; url: string | null; now: number }): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Portal//Interview//EN", "METHOD:PUBLISH", "BEGIN:VEVENT", `UID:${input.uid}`, `SEQUENCE:${input.revision}`, `DTSTAMP:${stamp(input.now)}`, `DTSTART:${stamp(input.startsAt)}`, `DTEND:${stamp(input.endsAt)}`, `SUMMARY:${escaped(input.title)}`,
    ...(input.text ? [`DESCRIPTION:${escaped(input.text)}`] : []), ...(input.url ? [`LOCATION:${escaped(input.url)}`, `URL:${input.url}`] : []), "END:VEVENT", "END:VCALENDAR", ""].map((line) => folded(line)).join("\r\n");
}
export const MEETING_URL = /^https:\/\/[^\s"'<>\\]+$/i;
