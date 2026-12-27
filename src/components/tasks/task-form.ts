import { dueInputFor } from "@/lib/task-due";

// What the task window holds and sends (UI review 23 Dec 2026, W6: one window for a new task and for
// an edit, wherever it is opened). No React here, so the rules can be tested on their own.

export type RecurrenceRule = {
    frequency: "DAILY" | "WEEKLY" | "MONTHLY";
    anchor?: "DUE_DATE" | "COMPLETION_DATE";
    endDate?: string | null;
};

export type TaskStatus = "OPEN" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
export type TaskPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

export const TASK_STATUS_OPTIONS: Array<{ value: TaskStatus; label: string }> = [
    { value: "OPEN", label: "Open" },
    { value: "IN_PROGRESS", label: "In progress" },
    { value: "COMPLETED", label: "Completed" },
    { value: "CANCELLED", label: "Cancelled" },
];

export const TASK_PRIORITY_OPTIONS: Array<{ value: TaskPriority; label: string }> = [
    { value: "LOW", label: "Low" },
    { value: "MEDIUM", label: "Medium" },
    { value: "HIGH", label: "High" },
    { value: "URGENT", label: "Urgent" },
];

export type TaskComment = { body: string; createdAt: string };

/** A saved task, as the task lists and `GET /tasks/:id` return it. */
export type EditableTask = {
    id: string;
    title: string;
    description?: string | null;
    status: TaskStatus;
    priority: TaskPriority;
    ownerId?: string | null;
    leadId?: string | null;
    opportunityId?: string | null;
    activityId?: string | null;
    dueAt?: string | null;
    reminderAt?: string | null;
    completedAt?: string | null;
    metadata?: ({ comments?: TaskComment[] } & Record<string, unknown>) | null;
    activity?: { notes?: string | null; outcome?: string | null } | null;
    parentTaskId?: string | null;
    /** `closed`: a task this person can't open; its title then says so. */
    parentTask?: { title: string; closed?: boolean } | null;
    requireCompletionNote?: boolean;
    completionNote?: string | null;
    checklist?: Array<{ id: string; title: string; isDone: boolean }>;
    blockedBy?: Array<{ taskId: string; title: string; status: string }>;
    isBlocked?: boolean;
    subtaskCount?: number;
    recurrenceRule?: RecurrenceRule | null;
    escalateAfterMinutes?: number | null;
    escalateToUserId?: string | null;
    queueId?: string | null;
    claimedBy?: string | null;
};

/** The boxes of the window. Dates are the values of date-and-time boxes, on the workspace's clock. */
export type TaskForm = {
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    // "" = the person signed in.
    ownerId: string;
    leadId: string;
    opportunityId: string;
    activityId: string;
    dueAt: string;
    reminderAt: string;
    comment: string;
    recurrenceRule: RecurrenceRule | null;
    escalateAfterMinutes: number | null;
    escalateToUserId: string | null;
    // The three below are for a saved task only.
    parentTaskId: string;
    blockedBy: string[];
    requireCompletionNote: boolean;
    completionNote: string;
};

type ToInput = (value: string | null | undefined) => string;
type ToIso = (value: string | null | undefined) => string | null;

/** A new task: due tomorrow at 5 pm, everything else left alone. */
export function newTaskForm(now: string, links: { leadId?: string | null; opportunityId?: string | null; activityId?: string | null } = {}): TaskForm {
    return {
        title: "",
        description: "",
        status: "OPEN",
        priority: "MEDIUM",
        ownerId: "",
        leadId: links.leadId ?? "",
        opportunityId: links.opportunityId ?? "",
        activityId: links.activityId ?? "",
        dueAt: now ? dueInputFor("tomorrow", now) : "",
        reminderAt: "",
        comment: "",
        recurrenceRule: null,
        escalateAfterMinutes: null,
        escalateToUserId: null,
        parentTaskId: "",
        blockedBy: [],
        requireCompletionNote: false,
        completionNote: "",
    };
}

/** The same boxes, filled in from a saved task. */
export function taskFormOf(task: EditableTask, toInput: ToInput): TaskForm {
    return {
        title: task.title ?? "",
        description: task.description ?? "",
        status: task.status,
        priority: task.priority,
        ownerId: task.ownerId ?? "",
        leadId: task.leadId ?? "",
        opportunityId: task.opportunityId ?? "",
        activityId: task.activityId ?? "",
        dueAt: toInput(task.dueAt),
        reminderAt: toInput(task.reminderAt),
        comment: "",
        recurrenceRule: task.recurrenceRule ?? null,
        escalateAfterMinutes: task.escalateAfterMinutes ?? null,
        escalateToUserId: task.escalateToUserId ?? null,
        parentTaskId: task.parentTaskId ?? "",
        blockedBy: (task.blockedBy ?? []).map((blocker) => blocker.taskId),
        requireCompletionNote: task.requireCompletionNote ?? false,
        completionNote: task.completionNote ?? "",
    };
}

/** "More options" opens by itself for a task that already uses something kept under it. */
export function usesMoreOptions(task: EditableTask): boolean {
    return !!(
        task.description?.trim()
        || task.status !== "OPEN"
        || task.priority !== "MEDIUM"
        || task.reminderAt
        || task.recurrenceRule
        || task.escalateAfterMinutes
        || task.escalateToUserId
        || task.parentTaskId
        || task.checklist?.length
        || task.blockedBy?.length
        || task.activityId
        || task.requireCompletionNote
        || task.completionNote?.trim()
        || task.queueId
        || task.metadata?.comments?.length
    );
}

/** What "More options" holds, said under the closed button. */
export function moreOptionsHint(editing: boolean): string {
    return editing
        ? "Description, status, priority, reminder, repeat, escalation, parent task, checklist, blocked by and comments"
        : "Description, status, priority, reminder, repeat, escalation, related activity and comment";
}

export function sameIds(a: string[], b: string[]): boolean {
    return a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");
}

export function taskFormChanged(initial: TaskForm, form: TaskForm): boolean {
    return JSON.stringify(form) !== JSON.stringify(initial);
}

/**
 * The boxes the person changed, and nothing else: this is what a kept draft holds. A draft opened
 * again later is laid over the task as it is then (`formWithDraft`), so a box someone else changed
 * in between (the task completed, its due date moved) isn't put back by this save.
 */
export function taskFormChanges(initial: TaskForm, form: TaskForm): Partial<TaskForm> {
    const changes: Partial<TaskForm> = {};
    for (const key of Object.keys(form) as Array<keyof TaskForm>) {
        if (JSON.stringify(form[key]) !== JSON.stringify(initial[key])) Object.assign(changes, { [key]: form[key] });
    }
    return changes;
}

/** The window's boxes: the task (or a new one) with the kept draft's changes on top. */
export function formWithDraft(initial: TaskForm, kept: Partial<TaskForm> | null | undefined): TaskForm {
    return kept ? { ...initial, ...kept } : initial;
}

/**
 * Whether closing would throw work away. An edit: any change. A new task: only typed words, so
 * trying another due date and closing doesn't ask "Discard?".
 */
export function taskFormNeedsGuard(initial: TaskForm, form: TaskForm, editing: boolean): boolean {
    if (editing) return taskFormChanged(initial, form);
    return !!(form.title.trim() || form.description.trim() || form.comment.trim());
}

function commentsWith(task: Pick<EditableTask, "metadata"> | null, comment: string, nowIso: string) {
    return { ...(task?.metadata ?? {}), comments: [...(task?.metadata?.comments ?? []), { body: comment.trim(), createdAt: nowIso }] };
}

/** The body of `POST /tasks`. Only what was set is sent; the server fills in the rest. */
export function taskCreatePayload(form: TaskForm, toIso: ToIso, nowIso: string): Record<string, unknown> {
    return {
        title: form.title.trim(),
        dueAt: toIso(form.dueAt),
        leadId: form.leadId || null,
        opportunityId: form.opportunityId || null,
        ...(form.ownerId ? { ownerId: form.ownerId } : {}),
        ...(form.description.trim() ? { description: form.description.trim() } : {}),
        ...(form.status !== "OPEN" ? { status: form.status } : {}),
        ...(form.priority !== "MEDIUM" ? { priority: form.priority } : {}),
        ...(form.activityId ? { activityId: form.activityId } : {}),
        ...(form.reminderAt ? { reminderAt: toIso(form.reminderAt) } : {}),
        ...(form.recurrenceRule ? { recurrenceRule: form.recurrenceRule } : {}),
        ...(form.escalateAfterMinutes ? { escalateAfterMinutes: form.escalateAfterMinutes, escalateToUserId: form.escalateToUserId } : {}),
        ...(form.comment.trim() ? { metadata: commentsWith(null, form.comment, nowIso) } : {}),
    };
}

/**
 * The body of `PATCH /tasks/:id`: only the boxes that changed, so a task someone else completed
 * or moved while this window was open isn't put back. "Blocked by" has its own request.
 */
export function taskUpdatePayload(initial: TaskForm, form: TaskForm, task: Pick<EditableTask, "metadata">, toIso: ToIso, nowIso: string): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (form.title.trim() !== initial.title.trim()) patch.title = form.title.trim();
    if (form.description.trim() !== initial.description.trim()) patch.description = form.description.trim() || null;
    if (form.status !== initial.status) patch.status = form.status;
    if (form.priority !== initial.priority) patch.priority = form.priority;
    if (form.ownerId !== initial.ownerId) patch.ownerId = form.ownerId || null;
    if (form.leadId !== initial.leadId) patch.leadId = form.leadId || null;
    if (form.opportunityId !== initial.opportunityId) patch.opportunityId = form.opportunityId || null;
    if (form.activityId !== initial.activityId) patch.activityId = form.activityId || null;
    if (form.dueAt !== initial.dueAt) patch.dueAt = toIso(form.dueAt);
    if (form.reminderAt !== initial.reminderAt) patch.reminderAt = toIso(form.reminderAt);
    if (JSON.stringify(form.recurrenceRule) !== JSON.stringify(initial.recurrenceRule)) patch.recurrenceRule = form.recurrenceRule;
    if (form.escalateAfterMinutes !== initial.escalateAfterMinutes) patch.escalateAfterMinutes = form.escalateAfterMinutes;
    if (form.escalateToUserId !== initial.escalateToUserId) patch.escalateToUserId = form.escalateToUserId;
    if (form.parentTaskId !== initial.parentTaskId) patch.parentTaskId = form.parentTaskId || null;
    if (form.requireCompletionNote !== initial.requireCompletionNote) patch.requireCompletionNote = form.requireCompletionNote;
    if (form.completionNote.trim() !== initial.completionNote.trim()) patch.completionNote = form.completionNote.trim() || null;
    if (form.comment.trim()) patch.metadata = commentsWith(task, form.comment, nowIso);
    return patch;
}

/**
 * Enter in the task box saves, but not the Enter that finishes a word being composed (typing Hindi
 * or another language through an input method): that one only commits the word.
 */
export function isSubmitEnter(event: { key: string; nativeEvent?: { isComposing?: boolean }; keyCode?: number }): boolean {
    return event.key === "Enter" && !event.nativeEvent?.isComposing && event.keyCode !== 229;
}
