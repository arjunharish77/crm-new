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
