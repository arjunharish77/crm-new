"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { CalendarDays, CheckCircle2, Clock, Edit3, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { TaskDialog } from "@/components/tasks/create-task-dialog";
import type { EditableTask } from "@/components/tasks/task-form";
import { taskTimingLabel } from "@/components/tasks/task-overdue";
import { statusDisplay } from "@/lib/display/status";
import { useConfirm } from "@/components/common/dialogs-provider";

type Task = EditableTask & {
    description: string | null;
    ownerId: string;
    dueAt: string | null;
    reminderAt: string | null;
    owner?: { name?: string | null; email?: string | null } | null;
    slaTarget?: string | null;
    slaStatus?: "PENDING" | "MET" | "BREACHED" | null;
};

type RelatedTasksPanelProps = {
    leadId?: string | null;
    opportunityId?: string | null;
    activityId?: string | null;
    currentUserId?: string | null;
    title?: string;
    // The record's name, shown in the task window: the task belongs to this record.
    recordName?: string | null;
    // The tasks each time they are read, for the page's own count and "Next task".
    onLoaded?: (tasks: Task[]) => void;
};

export function RelatedTasksPanel({ leadId, opportunityId, activityId, currentUserId, title = "Tasks", recordName, onLoaded }: RelatedTasksPanelProps) {
    const confirmAction = useConfirm();
    const [tasks, setTasks] = useState<Task[]>([]);
    const [loading, setLoading] = useState(true);
    // Adding and editing use the one task window. The task stays set while the window closes, so its title doesn't flip.
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editingTask, setEditingTask] = useState<Task | null>(null);

    const queryString = useMemo(() => {
        const params = new URLSearchParams();
        if (leadId) params.set("leadId", leadId);
        if (opportunityId) params.set("opportunityId", opportunityId);
        if (activityId) params.set("activityId", activityId);
        return params.toString();
    }, [activityId, leadId, opportunityId]);

    const fetchTasks = useCallback(async () => {
        setLoading(true);
        try {
            const data = await apiFetch<Task[]>(`/tasks${queryString ? `?${queryString}` : ""}`);
            const rows = Array.isArray(data) ? data : [];
            setTasks(rows);
            onLoaded?.(rows);
        } catch (error: any) {
            toast.error(error.message || "The tasks couldn't be loaded");
        } finally {
            setLoading(false);
        }
    }, [queryString, onLoaded]);

    useEffect(() => {
        fetchTasks();
    }, [fetchTasks]);

    // The window reads its own task again after a checklist or queue change; this keeps the row it was opened from current too.
    useEffect(() => {
        if (!editingTask) return;
        const fresh = tasks.find((task) => task.id === editingTask.id);
        if (fresh && fresh !== editingTask) setEditingTask(fresh);
    }, [tasks, editingTask]);

    const openCreate = () => {
        setEditingTask(null);
        setDialogOpen(true);
    };

    const openEdit = (task: Task) => {
        setEditingTask(task);
        setDialogOpen(true);
    };

    const updateTaskStatus = async (task: Task, status: Task["status"]) => {
        try {
            await apiFetch(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
            toast.success(status === "COMPLETED" ? "Task completed" : "Task updated");
            fetchTasks();
        } catch (error: any) {
            toast.error(error.message || "Failed to update task");
        }
    };

    const skipTaskOccurrence = async (task: Task) => {
        try {
            const result = await apiFetch<{ nextTask?: Task | null }>(`/tasks/${task.id}/skip`, { method: "POST" });
            toast.success(result.nextTask ? "Skipped; the next one is created" : "Task skipped");
            fetchTasks();
        } catch (error: any) {
            toast.error(error.message || "Failed to skip task");
        }
    };

    const deleteTask = async (task: Task) => {
        if (!(await confirmAction({ title: "Delete task?", description: `"${task.title}" will be deleted.`, confirmLabel: "Delete task", destructive: true }))) return;
        try {
            await apiFetch(`/tasks/${task.id}`, { method: "DELETE" });
            toast.success("Task deleted");
            fetchTasks();
        } catch (error: any) {
            toast.error(error.message || "Failed to delete task");
        }
    };

    const openTasks = tasks.filter((task) => task.status !== "COMPLETED" && task.status !== "CANCELLED").length;

    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                    <CheckCircle2 className="size-5 text-primary" />
                    <h3 className="text-base font-semibold">{title}</h3>
                    <Badge variant="secondary" className="rounded-md text-xs">{openTasks} open</Badge>
                </div>
                <Button size="sm" onClick={openCreate}>
                    <Plus className="size-4" />
                    Task
                </Button>
            </div>

            {loading ? (
                <TableSkeleton rows={3} columns={2} />
            ) : tasks.length === 0 ? (
                <EmptyState title="No tasks yet" description="Create a follow-up task for this record." />
            ) : (
                <div className="space-y-2">
                    {tasks.map((task) => (
                        <div key={task.id} className="rounded-xl border bg-card p-3">
                            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <p className={cn("text-sm font-medium", task.status === "COMPLETED" && "text-muted-foreground line-through")}>{task.title}</p>
                                        <Badge tone={statusDisplay("taskStatus", task.status).tone}>{statusDisplay("taskStatus", task.status).label}</Badge>
                                        <Badge tone="neutral">{statusDisplay("priority", task.priority).label} priority</Badge>
                                        {task.isBlocked && (
                                            <Badge tone="warning">Blocked</Badge>
                                        )}
                                        {task.checklist?.length ? (
                                            <Badge variant="outline" className="rounded-md text-xs">
                                                {task.checklist.filter((item) => item.isDone).length}/{task.checklist.length}
                                            </Badge>
                                        ) : null}
                                        {taskTimingLabel(task) ? <Badge tone="danger">{taskTimingLabel(task)}</Badge> : null}
                                    </div>
                                    {task.description ? <p className="mt-1 text-xs text-muted-foreground">{task.description}</p> : null}
                                    <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
                                        <span>Owner: {task.owner?.name || task.owner?.email || (task.ownerId === currentUserId ? "Me" : "Someone else")}</span>
                                        {task.dueAt ? <span className="inline-flex items-center gap-1"><CalendarDays className="size-3" />{formatWorkspaceDateTime(task.dueAt)}</span> : null}
                                        {task.reminderAt ? <span className="inline-flex items-center gap-1"><Clock className="size-3" />{formatWorkspaceDateTime(task.reminderAt)}</span> : null}
                                    </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    {task.status !== "COMPLETED" ? (
                                        <Button size="sm" variant="outline" onClick={() => updateTaskStatus(task, "COMPLETED")}>Complete</Button>
                                    ) : (
                                        <Button size="sm" variant="outline" onClick={() => updateTaskStatus(task, "OPEN")}>Reopen</Button>
                                    )}
                                    {task.recurrenceRule && task.status !== "COMPLETED" && task.status !== "CANCELLED" && (
                                        <Button size="sm" variant="ghost" onClick={() => skipTaskOccurrence(task)}>Skip</Button>
                                    )}
                                    <Button size="icon-sm" variant="ghost" onClick={() => openEdit(task)} aria-label={`Edit ${task.title}`}>
                                        <Edit3 className="size-4" />
                                    </Button>
                                    <Button size="icon-sm" variant="ghost" onClick={() => deleteTask(task)} aria-label={`Delete ${task.title}`}>
                                        <Trash2 className="size-4" />
                                    </Button>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}

            <TaskDialog
                open={dialogOpen}
                onClose={() => setDialogOpen(false)}
                task={editingTask}
                leadId={leadId}
                opportunityId={opportunityId}
                activityId={activityId}
                recordName={recordName}
                onCreated={fetchTasks}
                onSaved={fetchTasks}
                onChanged={fetchTasks}
            />
        </div>
    );
}
