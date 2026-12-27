"use client";

import { useState } from "react";
import { Plus, X } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { statusDisplay } from "@/lib/display/status";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { EditableTask } from "@/components/tasks/task-form";

// The parts of the task window that need a saved task (UI review 23 Dec 2026, W6). They sit under
// "More options" when a task is edited. The checklist and the team queue save as you go, like ticking
// a box on paper; parent task, "blocked by" and the completion note are saved with "Save changes".

type ChecklistItem = { id: string; title: string; isDone: boolean };
export type SiblingTask = { id: string; title: string; status: string };

const NO_PARENT = "__none__";

export function TaskChecklist({ taskId, items, onChanged }: { taskId: string; items: ChecklistItem[]; onChanged: () => void }) {
    const [newTitle, setNewTitle] = useState("");
    const [busy, setBusy] = useState(false);
    const done = items.filter((item) => item.isDone).length;

    const run = async (request: () => Promise<unknown>, failure: string) => {
        setBusy(true);
        try {
            await request();
            onChanged();
            return true;
        } catch (error: any) {
            toast.error(error?.message || failure);
            return false;
        } finally {
            setBusy(false);
        }
    };
    const replace = (next: Array<{ title: string; isDone: boolean }>, failure: string) =>
        run(() => apiFetch(`/tasks/${taskId}/checklist`, { method: "PUT", body: JSON.stringify({ items: next }) }), failure);
    const plain = (item: ChecklistItem) => ({ title: item.title, isDone: item.isDone });

    const add = async () => {
        const title = newTitle.trim();
        if (!title || busy) return;
        if (await replace([...items.map(plain), { title, isDone: false }], "The checklist item couldn't be added")) setNewTitle("");
    };

    return (
        <div className="space-y-1.5">
            <Label htmlFor="task-checklist-new">Checklist {items.length ? <span className="font-normal tabular-nums text-muted-foreground">{done} of {items.length} done</span> : null}</Label>
            {items.length ? (
                <ul className="space-y-0.5">
                    {items.map((item) => (
                        <li key={item.id} className="flex min-w-0 items-center gap-2">
                            <Checkbox
                                aria-label={item.title}
                                checked={item.isDone}
                                disabled={busy}
                                onCheckedChange={(checked) => run(() => apiFetch(`/tasks/${taskId}/checklist/${item.id}`, { method: "PATCH", body: JSON.stringify({ isDone: checked === true }) }), "The checklist item couldn't be updated")}
                            />
                            <span className={item.isDone ? "min-w-0 flex-1 break-words text-sm text-muted-foreground line-through" : "min-w-0 flex-1 break-words text-sm"}>{item.title}</span>
                            <IconButton label={`Remove “${item.title}”`} size="icon-xs" disabled={busy} onClick={() => replace(items.filter((other) => other.id !== item.id).map(plain), "The checklist item couldn't be removed")}>
                                <X className="size-3.5" />
                            </IconButton>
                        </li>
                    ))}
                </ul>
            ) : null}
            <div className="flex gap-2">
                <Input
                    id="task-checklist-new"
                    placeholder="Add a step"
                    value={newTitle}
                    onChange={(event) => setNewTitle(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void add(); } }}
                />
                <Button type="button" variant="outline" onClick={add} disabled={busy || !newTitle.trim()}><Plus className="size-4" />Add</Button>
            </div>
        </div>
    );
}

// Two cells of the window's grid: the task this one is part of, and the tasks that must be done first.
export function TaskParentAndBlockers({ task, candidates, loading, parentTaskId, onParentChange, blockedBy, onBlockedByChange }: {
    task: EditableTask;
    /** Other tasks on the same lead or opportunity. */
    candidates: SiblingTask[];
    loading?: boolean;
    parentTaskId: string;
    onParentChange: (id: string) => void;
    blockedBy: string[];
    onBlockedByChange: (ids: string[]) => void;
}) {
    const others = candidates.filter((candidate) => candidate.id !== task.id);
    // A blocker chosen earlier stays in the list even when it isn't on this record any more.
    const blockers = [...others, ...(task.blockedBy ?? []).filter((blocker) => !others.some((other) => other.id === blocker.taskId)).map((blocker) => ({ id: blocker.taskId, title: blocker.title, status: blocker.status }))];
    const parentListed = !parentTaskId || others.some((other) => other.id === parentTaskId);

    return (
        <>
            <div className="min-w-0 space-y-1.5">
                <Label htmlFor="task-parent">Parent task {task.subtaskCount ? <span className="font-normal text-muted-foreground">({task.subtaskCount} {task.subtaskCount === 1 ? "subtask" : "subtasks"})</span> : null}</Label>
                <Select value={parentTaskId || NO_PARENT} onValueChange={(value) => onParentChange(value === NO_PARENT ? "" : value)}>
                    <SelectTrigger id="task-parent" className="w-full"><SelectValue placeholder="No parent task" /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NO_PARENT}>No parent task</SelectItem>
                        {others.map((other) => <SelectItem key={other.id} value={other.id}>{other.title}</SelectItem>)}
                        {!parentListed ? <SelectItem value={parentTaskId}>{task.parentTask?.closed ? task.parentTask.title : "Current parent task"}</SelectItem> : null}
                    </SelectContent>
                </Select>
            </div>
            <div role="group" aria-labelledby="task-blocked-by-label" className="min-w-0 space-y-1.5">
                <p id="task-blocked-by-label" className="text-sm font-medium leading-none">Blocked by</p>
                {blockers.length === 0 ? (
                    <p className="flex min-h-8 items-center text-xs text-muted-foreground">{loading ? "Loading the other tasks…" : "No other tasks on this record yet."}</p>
                ) : (
                    <div className="max-h-24 space-y-1 overflow-y-auto rounded-md border px-2 py-1.5">
                        {blockers.map((blocker) => (
                            <label key={blocker.id} className="flex min-w-0 items-center gap-2 text-sm">
                                <Checkbox
                                    checked={blockedBy.includes(blocker.id)}
                                    onCheckedChange={(checked) => onBlockedByChange(checked === true ? [...blockedBy.filter((id) => id !== blocker.id), blocker.id] : blockedBy.filter((id) => id !== blocker.id))}
                                />
                                <span className="min-w-0 flex-1 truncate">{blocker.title}</span>
                                <span className="shrink-0 text-xs text-muted-foreground">{statusDisplay("taskStatus", blocker.status).label}</span>
                            </label>
                        ))}
                    </div>
                )}
                {blockers.length ? <p className="text-xs text-muted-foreground">This task can&apos;t be completed until the ticked ones are.</p> : null}
            </div>
        </>
    );
}

export function TaskCompletionNote({ required, onRequiredChange, note, onNoteChange }: { required: boolean; onRequiredChange: (required: boolean) => void; note: string; onNoteChange: (note: string) => void }) {
    return (
        <div className="space-y-1.5">
            <div className="flex items-center gap-2">
                <Switch id="task-require-note" checked={required} onCheckedChange={onRequiredChange} />
                <Label htmlFor="task-require-note" className="font-normal">Ask for a note before this task can be completed</Label>
            </div>
            {required || note ? (
                <Textarea aria-label="Completion note" placeholder="Completion note" rows={2} value={note} onChange={(event) => onNoteChange(event.target.value)} />
            ) : null}
        </div>
    );
}

// Send the task to a team's queue, or claim or release it there.
export function TaskQueueSection({ task, teams, onChanged }: { task: EditableTask; teams: Array<{ id: string; name: string }>; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const post = async (path: string, body: unknown, success: string, failure: string) => {
        setBusy(true);
        try {
            await apiFetch(`/tasks/${task.id}/${path}`, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
            toast.success(success);
            onChanged();
        } catch (error: any) {
            toast.error(error?.message || failure);
        } finally {
            setBusy(false);
        }
    };
    if (!task.queueId && teams.length === 0) return null;
    return (
        <section aria-labelledby="task-queue-heading" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2">
            <h3 id="task-queue-heading" className="text-sm font-medium">Team queue</h3>
            {task.queueId ? (
                <>
                    <span className="min-w-0 flex-1 text-sm text-muted-foreground">{teams.find((team) => team.id === task.queueId)?.name || "A team queue"} · {task.claimedBy ? "Claimed" : "Not claimed yet"}</span>
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => (task.claimedBy
                        ? post("unclaim", null, "Task released", "Couldn't release the task")
                        : post("claim", null, "Task claimed", "Couldn't claim the task"))}>
                        {task.claimedBy ? "Release" : "Claim"}
                    </Button>
                </>
            ) : (
                <>
                    <span className="min-w-0 flex-1 text-sm text-muted-foreground">Not in a queue</span>
                    <Select value="" disabled={busy} onValueChange={(queueId) => post("queue", { queueId }, "Task sent to the queue", "Couldn't send the task to the queue")}>
                        <SelectTrigger aria-label="Send task to a team queue" className="w-48"><SelectValue placeholder="Send to a queue…" /></SelectTrigger>
                        <SelectContent>{teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}</SelectContent>
                    </Select>
                </>
            )}
        </section>
    );
}
