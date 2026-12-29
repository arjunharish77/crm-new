import { zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import type { WorkingHours } from "@/lib/internal-tickets/category";

// Working minutes in the workspace's own time zone: a deadline of 4 working hours set at 5 pm runs on the
// next working day. Days off and holidays count nothing.

const MINUTE = 60_000;
/** Far more than any deadline needs; ends the walk when somebody lists a year of holidays. */
const MOST_DAYS = 800;

type Day = { year: number; month: number; day: number };
const nextDay = ({ year, month, day }: Day): Day => { const next = new Date(Date.UTC(year, month - 1, day + 1)); return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }; };
const dayKey = ({ year, month, day }: Day) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** This day's working time as [start, end] in ms, or null on a day off. */
function workingSpan(day: Day, hours: WorkingHours, timeZone: string): [number, number] | null {
    if (!hours.workingDays.includes(new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay()) || hours.holidays.includes(dayKey(day))) return null;
    const at = (clock: string) => { const [hour, minute] = clock.split(":").map(Number); return zonedWallClockToUTC(day.year, day.month, day.day, hour, minute, timeZone).getTime(); };
    const span: [number, number] = [at(hours.dayStart), at(hours.dayEnd)];
    return span[1] > span[0] ? span : null;
}

/** The moment `minutes` working minutes after `from`. `hours` null: day and night. */
export function addWorkingMinutes(from: Date, minutes: number, hours: WorkingHours | null, timeZone: string): Date {
    if (!hours || !hours.workingDays.length) return new Date(from.getTime() + minutes * MINUTE);
    let left = Math.max(0, minutes) * MINUTE;
    let day: Day = zonedWallClockParts(from, timeZone);
    for (let n = 0; n < MOST_DAYS; n++, day = nextDay(day)) {
        const span = workingSpan(day, hours, timeZone);
        if (!span) continue;
        const start = Math.max(span[0], from.getTime());
        if (start >= span[1]) continue;
        if (left <= span[1] - start) return new Date(start + left);
        left -= span[1] - start;
    }
    return new Date(from.getTime() + minutes * MINUTE);
}

/** Working minutes between two moments; negative when `to` is earlier. */
export function workingMinutesBetween(from: Date, to: Date, hours: WorkingHours | null, timeZone: string): number {
    if (to < from) return -workingMinutesBetween(to, from, hours, timeZone);
    if (!hours || !hours.workingDays.length) return Math.round((to.getTime() - from.getTime()) / MINUTE);
    let total = 0;
    let day: Day = zonedWallClockParts(from, timeZone);
    for (let n = 0; n < MOST_DAYS; n++, day = nextDay(day)) {
        const span = workingSpan(day, hours, timeZone);
        if (Date.UTC(day.year, day.month - 1, day.day - 1) > to.getTime()) break;
        if (span) total += Math.max(0, Math.min(span[1], to.getTime()) - Math.max(span[0], from.getTime()));
    }
    return Math.round(total / MINUTE);
}
