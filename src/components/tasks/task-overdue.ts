import { getDisplaySettingsSnapshot } from "@/lib/date-format";
import { resolveRelativeDateRange } from "@/lib/query-filters";

// One red label per task (UI review 23 Dec 2026, P7). "Overdue" is about the due date, as in the
// Overdue filter. A task that isn't past its due date but missed its service level says so instead;
// the two never show together.
export type TaskTiming = { status: string; dueAt?: string | null; slaTarget?: string | null; slaStatus?: string | null };

export function taskTimingLabel(task: TaskTiming, now: Date = new Date()): "Overdue" | "Past target time" | null {
    if (task.status === "COMPLETED" || task.status === "CANCELLED") return null;
    const past = (value: string | null | undefined) => !!value && new Date(value).getTime() < now.getTime();
    if (past(task.dueAt)) return "Overdue";
    return task.slaStatus === "BREACHED" || past(task.slaTarget) ? "Past target time" : null;
}

/** When the workspace's today ends, in its own time zone and not the browser's. */
export function endOfWorkspaceToday(now: Date = new Date()): Date {
    return new Date(resolveRelativeDateRange("@today", getDisplaySettingsSnapshot().timezone, now)!.end);
}

/**
 * "Due" of a task in a view's tab: what its count and its list both go by. Only open work is overdue, due
 * today or upcoming, as on the Tasks page; a cancelled task is none of them. For a whole list, work out
 * `endOfToday` once.
 */
export function taskDueSegment(task: { status?: string | null; dueAt?: string | null }, now: Date = new Date(), endOfToday: Date = endOfWorkspaceToday(now)): "overdue" | "today" | "upcoming" | "completed" | "" {
    const status = String(task.status ?? "").toUpperCase();
    if (status === "COMPLETED") return "completed";
    const due = task.dueAt ? new Date(task.dueAt).getTime() : Number.NaN;
    if (status === "CANCELLED" || Number.isNaN(due)) return "";
    if (due < now.getTime()) return "overdue";
    return due < endOfToday.getTime() ? "today" : "upcoming";
}
