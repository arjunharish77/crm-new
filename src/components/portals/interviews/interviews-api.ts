import { apiFetch } from "@/lib/api";
import { clockText, WEEKDAYS, type InterviewSettings, type InterviewTime } from "@/lib/portals/interviews";
import { dayText } from "../payments/shared";

// The calls behind online interviews (src/app/api/portals/interviews, [id]/interviewers, [id]/interview-times).

export type InterviewWhen = "AHEAD" | "OPEN" | "DONE" | "MISSED" | "CANCELLED" | "ALL";
export type StaffInterview = {
    id: string; portalId: string; portalName: string; submissionId: string; number: number; about: string; word: string; person: { name: string; email: string | null; phone: string | null }; interviewer: { id: string; name: string; hasLeft: boolean };
    startsAt: string; endsAt: string; when: string; meetingUrl: string | null; status: "BOOKED" | "CANCELLED" | "DONE" | "MISSED"; note: string | null; mayRebook: boolean; endedBy: "PERSON" | "STAFF" | "SYSTEM" | null; isTest: boolean; canOpen: boolean; canChange: boolean;
};
export type InterviewsAnswer = { interviews: StaffInterview[]; counts: Partial<Record<InterviewWhen, number>>; total: number; page: number; pageSize: number; interviewers: Array<{ id: string; name: string }> };
export type SetTime = InterviewTime & { id: string };
export type Interviewer = { userId: string; name: string; isActive: boolean; hasLeft: boolean; meetingUrl: string | null; ahead: number; times: SetTime[]; canChange: boolean };
export type SetupAnswer = { settings: InterviewSettings; interviewers: Interviewer[]; people: Array<{ id: string; name: string }>; can: { manage: boolean }; me: string };
export type TimesAnswer = { slots: Array<{ startsAt: string; userIds: string[] }>; interviewers: Array<{ id: string; name: string }>; minutes: number; on: boolean };
export type TimeInput = { kind: "WEEKLY"; userId: string; weekdays: number[]; fromDate?: string | null; untilDate?: string | null; startMinute: number; endMinute: number } | { kind: "ONCE" | "OFF"; userId: string; fromDate: string; untilDate?: string | null; startMinute: number; endMinute: number };

const json = (method: string, body: unknown = {}): RequestInit => ({ method, body: JSON.stringify(body) }), part = encodeURIComponent;
export const interviewsPath = (params: Record<string, string | null>) => { const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1])).toString(); return `/portals/interviews${search ? `?${search}` : ""}`; };
export const setupPath = (portalId: string) => `/portals/${part(portalId)}/interviewers`;
export const timesPath = (submissionId: string) => `/portals/submissions/${part(submissionId)}/interview`;
export const interviewsApi = {
    change: (id: string, input: Record<string, unknown>) => apiFetch(`/portals/interviews/${part(id)}`, json("PATCH", input)),
    book: (submissionId: string, input: Record<string, unknown>) => apiFetch<{ id: string }>(timesPath(submissionId), json("POST", input)),
    saveInterviewer: (portalId: string, input: { userId: string; meetingUrl?: string | null; isActive?: boolean }) => apiFetch<SetupAnswer>(setupPath(portalId), json("PUT", input)),
    removeInterviewer: (portalId: string, userId: string) => apiFetch<SetupAnswer>(`${setupPath(portalId)}/${part(userId)}`, json("DELETE")),
    addTimes: (portalId: string, input: TimeInput) => apiFetch<SetupAnswer>(`/portals/${part(portalId)}/interview-times`, json("POST", input)),
    removeTime: (portalId: string, timeId: string) => apiFetch<SetupAnswer>(`/portals/${part(portalId)}/interview-times/${part(timeId)}`, json("DELETE")),
};

export const INTERVIEW_STATES: Record<StaffInterview["status"], { label: string; tone: "info" | "neutral" | "success" | "warning" }> = { BOOKED: { label: "Booked", tone: "info" }, DONE: { label: "Held", tone: "success" }, MISSED: { label: "Missed", tone: "warning" }, CANCELLED: { label: "Cancelled", tone: "neutral" } };
/** 600 as "10:00 am"; the end of the day is midnight. */
export const minuteText = (minute: number) => clockText(Date.UTC(2027, 0, 1, 0, minute % 1440) - 330 * 60_000);
/** The times as they were added: one line for the days of a week that have the same hours. */
export function timeLines(times: SetTime[]): Array<{ ids: string[]; kind: SetTime["kind"]; days: string; hours: string }> {
    const groups = new Map<string, SetTime[]>();
    for (const time of times) { const key = time.kind === "WEEKLY" ? [time.kind, time.fromDate, time.untilDate, time.startMinute, time.endMinute].join() : time.id; groups.set(key, [...(groups.get(key) ?? []), time]); }
    return [...groups.values()].map((group) => {
        const [first] = group, weekdays = group.map((time) => time.weekday ?? 0).sort((a, b) => a - b), isRow = weekdays.length > 2 && weekdays.every((day, at) => !at || day === weekdays[at - 1] + 1), name = (day: number) => WEEKDAYS[day - 1] ?? "";
        const span = first.untilDate && first.untilDate !== first.fromDate ? `${dayText(first.fromDate)} to ${dayText(first.untilDate)}` : dayText(first.fromDate);
        const days = first.kind !== "WEEKLY" ? span : `${weekdays.length === 7 ? "Every day" : isRow ? `${name(weekdays[0])} to ${name(weekdays.at(-1)!)}` : weekdays.map(name).join(", ")}${first.untilDate ? `, until ${dayText(first.untilDate)}` : ""}`;
        return { ids: group.map((time) => time.id), kind: first.kind, days, hours: first.startMinute === 0 && first.endMinute === 1440 ? "All day" : `${minuteText(first.startMinute)} to ${minuteText(first.endMinute)}` };
    });
}
/** "10:30" as 630. */
export const minuteOfText = (text: string): number | null => { const found = /^(\d{2}):(\d{2})$/.exec(text); return found ? Number(found[1]) * 60 + Number(found[2]) : null; };
