"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ChevronDown, ListPlus, Pencil } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime, formatWorkspaceDateTimeInput, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { isPartnerUser } from "@/lib/navigation-access";
import { DUE_CHOICES, dueChoiceOf, dueInputFor } from "@/lib/task-due";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { RecordPicker } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { NextBestActionPanel } from "@/components/next-best-action/nba-panel";
import { TaskChecklist, TaskCompletionNote, TaskParentAndBlockers, TaskQueueSection, type SiblingTask } from "@/components/tasks/task-checklist-dependencies-panel";
import {
    formWithDraft, isSubmitEnter, moreOptionsHint, newTaskForm, sameIds, taskCreatePayload, taskFormChanges, taskFormNeedsGuard, taskFormOf, taskUpdatePayload, usesMoreOptions,
    TASK_PRIORITY_OPTIONS, TASK_STATUS_OPTIONS, type EditableTask, type TaskForm, type TaskPriority, type TaskStatus,
} from "@/components/tasks/task-form";
import { TaskRecurrenceEscalationFields } from "@/components/tasks/task-recurrence-escalation-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

type UserOption = { id: string; name?: string | null; email?: string | null };
type ActivityOption = {
    id: string;
    createdAt?: string | null;
    type?: { name?: string | null } | null;
    lead?: { name?: string | null; email?: string | null } | null;
    opportunity?: { title?: string | null } | null;
};

const NO_ACTIVITY = "__none__";

function activityLabel(activity: ActivityOption) {
    const related = activity.opportunity?.title || activity.lead?.name || activity.lead?.email;
    return [activity.type?.name || "Activity", related, activity.createdAt ? formatWorkspaceDateTime(activity.createdAt) : ""].filter(Boolean).join(" · ");
}

export type TaskDialogProps = {
    open: boolean;
    onClose: () => void;
    /** A new task was saved. */
    onCreated?: () => void;
    /** An edit was saved. */
    onSaved?: () => void;
    /** A part that saves as you go changed (checklist, team queue), so the list behind can reload. */
    onChanged?: () => void;
    leadId?: string | null;
    opportunityId?: string | null;
    activityId?: string | null;
    /** The window was opened on this record's own page: its name is shown and the record can't be changed. */
    recordName?: string | null;
    /** The task to edit. Without one, the window adds a task. */
    task?: EditableTask | null;
};

// The one task window (UI review 23 Dec 2026, W6). Adding shows the short form: task, due, owner and
// record. Editing shows the same form filled in. Everything else is under "More options", which opens
// by itself for a task that already uses one of those. Used by the header, the search, the leads list,
// the Tasks page and the Tasks tab of a lead or opportunity.
// What is typed is kept while the person moves around the app, until it is saved or discarded.
export function TaskDialog({ open, onClose, onCreated, onSaved, onChanged, leadId, opportunityId, activityId, recordName, task }: TaskDialogProps) {
    const { user } = useAuth();
    // Partners can't list the workspace's people or use its team queues; their tasks are their own.
    const isPartner = isPartnerUser(user as any);
    const canChooseOwner = !!user && !isPartner;
    const editing = !!task;
    const taskId = task?.id ?? null;

    const draftKey = taskId ? `task:edit:${taskId}` : `task:new:${JSON.stringify([leadId ?? "", opportunityId ?? ""])}`;
    const { draft, current, update } = useRetainedEditorDraft(draftKey);

    // Taken once each time the window opens, so the page reloading behind it doesn't move the boxes.
    const now = useMemo(() => (open ? formatWorkspaceDateTimeInput(new Date()) : ""), [open]);
    const initial = useMemo<TaskForm>(
        () => (task ? taskFormOf(task, formatWorkspaceDateTimeInput) : newTaskForm(now, { leadId, opportunityId, activityId })),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [open, draftKey, now],
    );
    // The draft keeps only the boxes that were changed (taskFormChanges), so one opened again later
    // doesn't put back what changed on the task in between.
    const form: TaskForm = formWithDraft(initial, draft.values?.form as Partial<TaskForm> | undefined);
    const setForm = (change: (previous: TaskForm) => TaskForm) => {
        const next = change(formWithDraft(initial, current().values?.form as Partial<TaskForm> | undefined));
        const changes = taskFormChanges(initial, next);
        const changed = Object.keys(changes).length > 0;
        update({ values: changed ? { form: changes } : null, dirty: changed && taskFormNeedsGuard(initial, next, editing) });
    };
    const set = <K extends keyof TaskForm>(key: K, value: TaskForm[K]) => setForm((previous) => ({ ...previous, [key]: value }));

    // A draft left earlier comes back with a line saying so, and with "More options" open.
    const restored = useMemo(() => open && current().dirty, [open, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const opensWithMore = useMemo(() => open && (restored || (!!task && usesMoreOptions(task))), [open, draftKey, restored]); // eslint-disable-line react-hooks/exhaustive-deps
    const session = `${open}:${draftKey}`;
    const [moreChoice, setMoreChoice] = useState<{ session: string; open: boolean } | null>(null);
    const more = moreChoice?.session === session ? moreChoice.open : opensWithMore;
    const setMore = (next: boolean) => setMoreChoice({ session, open: next });
    // The person's own choice lasts until the window closes.
    useEffect(() => { if (!open) setMoreChoice(null); }, [open]);

    // The parts that save as you go are read again after each change, so the window never shows an old checklist.
    const [fresh, setFresh] = useState<EditableTask | null>(null);
    useEffect(() => { setFresh(null); }, [task]);
    const shown: EditableTask | null = task ? (fresh && fresh.id === task.id ? fresh : task) : null;
    const reloadTask = async () => {
        if (!taskId) return;
        try {
            setFresh(await apiFetch<EditableTask>(`/tasks/${taskId}`));
        } catch {
            // The list behind is reloaded below; it brings the task back.
        }
        onChanged?.();
    };

    const titleRef = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (!open) return;
        // A change that wasn't worth asking about (another due date, say) doesn't come back next time.
        const left = current();
        if (left.values && !left.dirty && !left.pending) update({ values: null, error: "" });
        if (taskId) return;
        const timer = window.setTimeout(() => titleRef.current?.focus(), 30);
        return () => window.clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, draftKey]);

    // Lists needed only under "More options" are asked for only when it is open.
    const [users, setUsers] = useState<UserOption[]>([]);
    useEffect(() => {
        if (!open || !more || !canChooseOwner || users.length) return;
        apiFetch<UserOption[]>("/users").then((rows) => setUsers(Array.isArray(rows) ? rows : [])).catch(() => undefined);
    }, [open, more, canChooseOwner, users.length]);

    const [teams, setTeams] = useState<Array<{ id: string; name: string }> | null>(null);
    useEffect(() => {
        if (!open || !more || !editing || isPartner || !user || teams) return;
        apiFetch<any>("/teams").then((rows) => setTeams(Array.isArray(rows) ? rows : [])).catch(() => setTeams([]));
    }, [open, more, editing, isPartner, user, teams]);

    // Activities to link, and the other tasks to depend on, are those of the record chosen in the window.
    const [activities, setActivities] = useState<ActivityOption[]>([]);
    const [siblings, setSiblings] = useState<SiblingTask[] | null>(null);
    useEffect(() => {
        if (!open || !more) return;
        const field = form.opportunityId ? "opportunityId" : form.leadId ? "leadId" : null;
        const id = form.opportunityId || form.leadId;
        if (!field || !id) { setActivities([]); setSiblings([]); return; }
        let cancelled = false;
        const filters = JSON.stringify([{ logic: "AND", conditions: [{ field, operator: "equals", value: id }] }]);
        apiFetch<any>(`/activities?limit=50&filters=${encodeURIComponent(filters)}`)
            .then((response) => { if (!cancelled) setActivities(Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : []); })
            .catch(() => { if (!cancelled) setActivities([]); });
        if (editing) {
            setSiblings(null);
            apiFetch<SiblingTask[]>(`/tasks?${field}=${encodeURIComponent(id)}`)
                .then((rows) => { if (!cancelled) setSiblings(Array.isArray(rows) ? rows : []); })
                .catch(() => { if (!cancelled) setSiblings([]); });
        }
        return () => { cancelled = true; };
    }, [open, more, editing, form.leadId, form.opportunityId]);

    // A task on an opportunity is also on its lead, unless another lead was chosen.
    const pickOpportunity = async (id: string | null) => {
        setForm((previous) => ({ ...previous, opportunityId: id ?? "", activityId: "" }));
        if (!id) return;
        try {
            const found = await apiFetch<{ leadId?: string | null }>(`/opportunities/${id}`);
            if (found?.leadId) setForm((previous) => (previous.opportunityId === id && !previous.leadId ? { ...previous, leadId: found.leadId ?? "" } : previous));
        } catch {
            // The link to the opportunity is enough; its lead can be chosen by hand.
        }
    };

    // Leaving the page while a save is on its way: the answer is kept with the draft and reported
    // the next time a task window with this draft is on screen.
    const onScreen = useRef(true);
    useEffect(() => { onScreen.current = true; return () => { onScreen.current = false; }; }, []);
    const afterSave = () => { (editing ? onSaved : onCreated)?.(); };
    useEffect(() => {
        if (!draft.savedValues || draft.pending) return;
        const finish = () => {
            // Several task windows can share a draft (the header's and the page's); the first one reports it.
            if (!current().savedValues) return;
            update({ savedValues: null, values: null, dirty: false, error: "" });
            toast.success("Your earlier task save finished");
            afterSave();
            if (open) onClose();
        };
        if (open) { finish(); return; }
        // The window that is open goes first, so it is the one that closes.
        const timer = window.setTimeout(finish, 0);
        return () => window.clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draft.savedValues, draft.pending]);

    const submit = async () => {
        if (current().pending || !form.title.trim()) return;
        update({ pending: true, error: "" });
        try {
            const nowIso = new Date().toISOString();
            let saved: unknown = null;
            let due: string | null = null;
            if (shown) {
                const patch = taskUpdatePayload(initial, form, shown, workspaceDateTimeInputToIso, nowIso);
                const blockersChanged = !sameIds(form.blockedBy, initial.blockedBy);
                // Nothing was changed: the window just closes.
                if (!blockersChanged && !Object.keys(patch).length) {
                    update({ values: null, dirty: false, error: "" });
                    onClose();
                    return;
                }
                // "Blocked by" first: a task freed from a blocker can be completed in the same save.
                if (blockersChanged) saved = await apiFetch(`/tasks/${shown.id}/dependencies`, { method: "PUT", body: JSON.stringify({ blockedByTaskIds: form.blockedBy }) });
                if (Object.keys(patch).length) saved = await apiFetch(`/tasks/${shown.id}`, { method: "PATCH", body: JSON.stringify(patch) });
            } else {
                const body = taskCreatePayload(form, workspaceDateTimeInputToIso, nowIso);
                due = typeof body.dueAt === "string" ? body.dueAt : null;
                saved = await apiFetch("/tasks", { method: "POST", body: JSON.stringify(body) });
            }
            const left = !onScreen.current;
            update({ values: null, dirty: false, error: "", savedValues: left ? ((saved && typeof saved === "object" ? saved : {}) as Record<string, any>) : null });
            if (left) return;
            toast.success(shown ? "Task saved" : due ? `Task added, due ${formatWorkspaceDateTime(due)}` : "Task added");
            afterSave();
            onClose();
        } catch (error: any) {
            update({ error: error?.message || "The task couldn't be saved. What you typed is still here." });
            // The server's reason is often about a box under "More options" (a completion note, a blocker).
            if (shown) setMore(true);
        } finally {
            update({ pending: false });
        }
    };

    // Asks before changes are thrown away (Cancel, Escape or a click outside).
    const clearDraft = () => update({ values: null, dirty: false, error: "" });
    const canDismiss = useEditorDismissGuard(open && draft.dirty, open && draft.pending, clearDraft);
    const requestClose = () => {
        if (!canDismiss(requestClose)) return;
        clearDraft();
        onClose();
    };

    const choice = now ? dueChoiceOf(form.dueAt, now) : null;
    const linked = !!(form.leadId || form.opportunityId);
    const waitingOn = shown?.isBlocked ? (shown.blockedBy ?? []).filter((blocker) => blocker.status !== "COMPLETED" && blocker.status !== "CANCELLED").map((blocker) => blocker.title) : [];
    const comments = shown?.metadata?.comments ?? [];

    return (
        <StandardDialog
            open={open}
            onClose={requestClose}
            title={editing ? "Edit task" : "Add task"}
            subtitle={recordName || undefined}
            icon={editing ? <Pencil className="size-4" /> : <ListPlus className="size-4" />}
            maxWidth="sm"
            actions={
                <>
                    <Button variant="outline" onClick={requestClose} disabled={draft.pending}>Cancel</Button>
                    <Button onClick={submit} disabled={!form.title.trim()} isLoading={draft.pending}>{editing ? "Save changes" : "Add task"}</Button>
                </>
            }
        >
            {restored && draft.dirty ? <p role="status" className="mb-2 text-xs text-muted-foreground">This is what you typed earlier. It is kept until you save or discard it.</p> : null}
            {draft.error ? <p role="alert" className="mb-2 break-words text-sm text-destructive">{draft.error}</p> : null}
            {waitingOn.length ? (
                <p role="status" className="mb-2 flex items-start gap-2 rounded-md bg-status-warning px-2.5 py-1.5 text-xs text-status-warning-foreground">
                    <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0 break-words">Can&apos;t be completed yet. Waiting on: {waitingOn.join(", ")}</span>
                </p>
            ) : null}
            <fieldset disabled={draft.pending} className="min-w-0 space-y-3">
                <div className="space-y-1.5">
                    <Label htmlFor="task-title">Task <span aria-hidden className="text-destructive">*</span></Label>
                    <Input id="task-title" ref={titleRef} aria-required placeholder="What needs doing?" value={form.title} onChange={(event) => set("title", event.target.value)}
                        onKeyDown={(event) => { if (isSubmitEnter(event)) { event.preventDefault(); void submit(); } }} />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="task-due">Due</Label>
                    <div className="flex flex-wrap items-center gap-1.5">
                        <div role="group" aria-label="Quick due dates" className="flex flex-wrap gap-1.5">
                            {DUE_CHOICES.map((option) => (
                                <button key={option.value} type="button" aria-pressed={choice === option.value} onClick={() => set("dueAt", dueInputFor(option.value, now))}
                                    className={cn(
                                        "h-8 rounded-full border px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                                        choice === option.value ? "border-transparent bg-selected text-primary" : "border-border-strong text-muted-foreground hover:bg-muted",
                                    )}>
                                    {option.label}
                                </button>
                            ))}
                        </div>
                        <Input id="task-due" type="datetime-local" className="min-w-48 flex-1" value={form.dueAt} onChange={(event) => set("dueAt", event.target.value)} />
                    </div>
                </div>
                {canChooseOwner ? (
                    <div className="space-y-1.5">
                        <Label htmlFor="task-owner">Owner</Label>
                        <RecordPicker id="task-owner" entity="user" activeOnly value={form.ownerId || null} onChange={(id) => set("ownerId", id ?? "")} placeholder="Me" />
                    </div>
                ) : null}
                {recordName ? null : (
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="task-lead">Lead</Label>
                            <RecordPicker id="task-lead" entity="lead" value={form.leadId || null} onChange={(id) => setForm((previous) => ({ ...previous, leadId: id ?? "", activityId: "" }))} placeholder="No lead" />
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="task-opportunity">Opportunity</Label>
                            <RecordPicker id="task-opportunity" entity="opportunity" value={form.opportunityId || null} onChange={(id) => { void pickOpportunity(id); }} placeholder="No opportunity" />
                        </div>
                    </div>
                )}
                <div>
                    <Button type="button" variant="ghost" size="sm" className="-ml-2" aria-expanded={more} aria-controls="task-more" onClick={() => setMore(!more)}>
                        <ChevronDown className={cn("size-4 transition-transform", !more && "-rotate-90")} aria-hidden />More options
                    </Button>
                    {more ? null : <p className="text-xs text-muted-foreground">{moreOptionsHint(editing)}</p>}
                </div>
                <div id="task-more" hidden={!more} className="space-y-3">
                    {more ? (
                        <>
                            <div className="space-y-1.5">
                                <Label htmlFor="task-description">Description</Label>
                                <Textarea id="task-description" rows={2} value={form.description} onChange={(event) => set("description", event.target.value)} />
                            </div>
                            <div className="grid gap-3 sm:grid-cols-2">
                                <div className="min-w-0 space-y-1.5">
                                    <Label htmlFor="task-status">Status</Label>
                                    <Select value={form.status} onValueChange={(value) => set("status", value as TaskStatus)}>
                                        <SelectTrigger id="task-status" className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>{TASK_STATUS_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                                    </Select>
                                    {shown?.completedAt && form.status === "COMPLETED" ? <p className="text-xs text-muted-foreground">Completed {formatWorkspaceDateTime(shown.completedAt)}</p> : null}
                                </div>
                                <div className="min-w-0 space-y-1.5">
                                    <Label htmlFor="task-priority">Priority</Label>
                                    <Select value={form.priority} onValueChange={(value) => set("priority", value as TaskPriority)}>
                                        <SelectTrigger id="task-priority" className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>{TASK_PRIORITY_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
                                    </Select>
                                </div>
                                <div className="min-w-0 space-y-1.5">
                                    <Label htmlFor="task-reminder">Reminder</Label>
                                    <Input id="task-reminder" type="datetime-local" value={form.reminderAt} onChange={(event) => set("reminderAt", event.target.value)} />
                                </div>
                                <TaskRecurrenceEscalationFields
                                    value={{ recurrenceRule: form.recurrenceRule, escalateAfterMinutes: form.escalateAfterMinutes, escalateToUserId: form.escalateToUserId }}
                                    onChange={(next) => setForm((previous) => ({ ...previous, ...next }))}
                                    users={users}
                                />
                                <div className="min-w-0 space-y-1.5">
                                    <Label htmlFor="task-activity">Related activity</Label>
                                    <Select value={form.activityId || NO_ACTIVITY} disabled={!linked} onValueChange={(value) => set("activityId", value === NO_ACTIVITY ? "" : value)}>
                                        <SelectTrigger id="task-activity" className="w-full"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value={NO_ACTIVITY}>{linked ? "No activity" : "Choose a lead or opportunity first"}</SelectItem>
                                            {activities.map((activity) => <SelectItem key={activity.id} value={activity.id}>{activityLabel(activity)}</SelectItem>)}
                                            {form.activityId && !activities.some((activity) => activity.id === form.activityId) ? <SelectItem value={form.activityId}>{shown?.activity?.notes || shown?.activity?.outcome || "Linked activity"}</SelectItem> : null}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="min-w-0 space-y-1.5">
                                    <Label htmlFor="task-comment">{editing ? "Add a comment" : "Comment"}</Label>
                                    <Input id="task-comment" value={form.comment} onChange={(event) => set("comment", event.target.value)} />
                                </div>
                                {shown ? (
                                    <TaskParentAndBlockers
                                        task={shown}
                                        candidates={siblings ?? []}
                                        loading={siblings === null}
                                        parentTaskId={form.parentTaskId}
                                        onParentChange={(id) => set("parentTaskId", id)}
                                        blockedBy={form.blockedBy}
                                        onBlockedByChange={(ids) => set("blockedBy", ids)}
                                    />
                                ) : null}
                            </div>
                            {shown ? (
                                <>
                                    <TaskChecklist taskId={shown.id} items={shown.checklist ?? []} onChanged={reloadTask} />
                                    <TaskCompletionNote required={form.requireCompletionNote} onRequiredChange={(required) => set("requireCompletionNote", required)} note={form.completionNote} onNoteChange={(note) => set("completionNote", note)} />
                                    {isPartner ? null : <TaskQueueSection task={shown} teams={teams ?? []} onChanged={reloadTask} />}
                                    {comments.length ? (
                                        <section aria-labelledby="task-comments-heading" className="space-y-1">
                                            <h3 id="task-comments-heading" className="text-sm font-medium">Recent comments</h3>
                                            <ul className="divide-y rounded-lg border text-sm">
                                                {comments.slice(-3).map((comment, index) => (
                                                    <li key={`${comment.createdAt}-${index}`} className="px-3 py-1.5">
                                                        <p className="break-words">{comment.body}</p>
                                                        <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(comment.createdAt)}</p>
                                                    </li>
                                                ))}
                                            </ul>
                                        </section>
                                    ) : null}
                                    {/* On the record's own page the recommendations are already next to the window.
                                        Elsewhere they are the opportunity's when the task has one: more specific than its lead's. */}
                                    {!recordName && (shown.opportunityId || shown.leadId) ? (
                                        <NextBestActionPanel
                                            recordType={shown.opportunityId ? "OPPORTUNITY" : "LEAD"}
                                            recordId={(shown.opportunityId || shown.leadId) as string}
                                            title="Recommended next actions"
                                        />
                                    ) : null}
                                </>
                            ) : null}
                        </>
                    ) : null}
                </div>
            </fieldset>
        </StandardDialog>
    );
}

/** The name the header, the search and the record pages open it by. */
export { TaskDialog as CreateTaskDialog };
