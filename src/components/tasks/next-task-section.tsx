"use client";

import { CalendarClock } from "lucide-react";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { taskTimingLabel } from "@/components/tasks/task-overdue";
import { cn } from "@/lib/utils";

export type NextTaskRow = { id: string; title: string; status: string; dueAt?: string | null; slaTarget?: string | null; slaStatus?: string | null; owner?: { name?: string | null; email?: string | null } | null };

/** The open task due first; one without a date only when no other is open. */
export function nextTaskOf<T extends NextTaskRow>(tasks: T[]): T | null {
    const due = (task: T) => (task.dueAt ? new Date(task.dueAt).getTime() : Number.POSITIVE_INFINITY);
    return tasks.filter((task) => task.status !== "COMPLETED" && task.status !== "CANCELLED").reduce<T | null>((next, task) => (!next || due(task) < due(next) ? task : next), null);
}

// What to do next on this record, at the top of its summary. It opens the Tasks tab.
export function NextTaskSection({ tasks, onOpen }: { tasks: NextTaskRow[]; onOpen: () => void }) {
    const task = nextTaskOf(tasks);
    if (!task) return null;
    const late = taskTimingLabel(task);
    return (
        <section aria-labelledby="next-task-heading" className="border-b p-4">
            <h2 id="next-task-heading" className="mb-1 flex items-center gap-2 text-sm font-semibold"><CalendarClock className="size-4 text-muted-foreground" aria-hidden />Next task</h2>
            <button type="button" onClick={onOpen} className="block w-full break-words rounded-sm text-left text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{task.title}</button>
            <p className="text-xs text-muted-foreground">
                <span className={cn(late && "text-destructive")}>{[late, task.dueAt ? formatWorkspaceDateTime(task.dueAt) : "No due date"].filter(Boolean).join(" · ")}</span>
                {task.owner?.name || task.owner?.email ? ` · ${task.owner.name || task.owner.email}` : ""}
            </p>
        </section>
    );
}
