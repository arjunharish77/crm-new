"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ColumnDef } from "@tanstack/react-table";
import { CalendarClock, CalendarDays, CheckCircle2, History, Inbox, ListChecks, MoreHorizontal, Pencil, Plus, RotateCcw, SkipForward, Star, Trash2, UserCog } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { IconButton } from "@/components/ui/icon-button";
import { DataTable } from "@/components/ui/data-table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useUrlState } from "@/hooks/use-url-state";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useListScrollRestore } from "@/components/records/use-list-url";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { useAuth } from "@/providers/auth-provider";
import { isPartnerUser } from "@/lib/navigation-access";
import { StandardDialog } from "@/components/common/standard-dialog";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { SelectionBar } from "@/components/common/selection-bar";
import { SegmentedControl } from "@/components/common/page-tabs";
import { RecordPicker } from "@/components/common/record-picker";
import { useConfirm } from "@/components/common/dialogs-provider";
import { formatWorkspaceDateParts, formatWorkspaceDateTime, formatWorkspaceTime, isWorkspaceToday, workspaceDateTimeInputToIso, workspaceDayStart } from "@/lib/date-format";
import { closedLink } from "@/lib/closed-links";
import { statusDisplay } from "@/lib/display/status";
import { formatCount } from "@/lib/display/format";
import { plural } from "@/lib/bulk-selection";
import { useRecordsChanged } from "@/lib/records-events";
import { cn } from "@/lib/utils";
import { RecordHistory } from "@/components/governance/record-history";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { TaskDialog } from "@/components/tasks/create-task-dialog";
import { TASK_PRIORITY_OPTIONS as PRIORITY_OPTIONS, type RecurrenceRule } from "@/components/tasks/task-form";
import { taskTimingLabel } from "@/components/tasks/task-overdue";
import { getFavoriteRecords, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { getSavedViewMode, saveViewMode } from "@/lib/workspace-layout";
import { RecordPreviewPopover } from "@/components/common/record-preview-popover";

type Task = {
    id: string;
    title: string;
    description: string | null;
    status: "OPEN" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
    priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT";
    ownerId: string;
    leadId: string | null;
    opportunityId: string | null;
    activityId: string | null;
    dueAt: string | null;
    reminderAt: string | null;
    completedAt: string | null;
    metadata?: { comments?: Array<{ body: string; createdAt: string }> } | null;
    owner?: { name?: string | null; email?: string | null } | null;
    lead?: { name?: string | null; email?: string | null; company?: string | null } | null;
    opportunity?: { title?: string | null } | null;
    leadClosed?: boolean;
    leadName?: string | null;
    opportunityClosed?: boolean;
    activity?: { notes?: string | null; outcome?: string | null } | null;
    parentTaskId?: string | null;
    requireCompletionNote?: boolean;
    completionNote?: string | null;
    checklist?: Array<{ id: string; title: string; isDone: boolean }>;
    blockedBy?: Array<{ taskId: string; title: string; status: string }>;
    isBlocked?: boolean;
    subtaskCount?: number;
    recurrenceRule?: RecurrenceRule | null;
    seriesId?: string | null;
    escalateAfterMinutes?: number | null;
    escalateToUserId?: string | null;
    slaTarget?: string | null;
    slaStatus?: "PENDING" | "MET" | "BREACHED" | null;
    queueId?: string | null;
    queuedAt?: string | null;
    claimedBy?: string | null;
};

type UserOption = { id: string; name?: string | null; email?: string | null };
type Paged<T> = { data: T[]; meta: { total: number; page: number; limit: number; last_page: number } };

// Quick views (UI/UX plan §10.4): open work first, then due-based views.
const VIEWS = ["open", "overdue", "today", "upcoming", "completed", "all"] as const;
type View = (typeof VIEWS)[number];
const VIEW_LABEL: Record<View, string> = { open: "Open", overdue: "Overdue", today: "Due today", upcoming: "Upcoming", completed: "Completed", all: "All" };
const PRIORITIES = ["all", "URGENT", "HIGH", "MEDIUM", "LOW"] as const;

function isClosedTask(task: Task) {
    return task.status === "COMPLETED" || task.status === "CANCELLED";
}

function viewParams(view: View, params: URLSearchParams) {
    if (view === "open") params.set("open", "1");
    else if (view !== "all") params.set("due", view);
}

// Due as people read it: the red "Overdue" label when it applies, then "Today, time" or the date and time.
function DueText({ task }: { task: Task }) {
    const late = taskTimingLabel(task);
    return (
        <span className="inline-flex items-center gap-x-1.5 whitespace-nowrap">
            {late ? <Badge tone="danger">{late}</Badge> : null}
            {!task.dueAt ? <span className="text-muted-foreground">No due date</span>
                : isWorkspaceToday(task.dueAt) ? <span>Today, {formatWorkspaceTime(task.dueAt)}</span>
                    : <span className="text-muted-foreground">{formatWorkspaceDateTime(task.dueAt)}</span>}
        </span>
    );
}

// Small flags next to the title, only when they matter.
function TaskFlags({ task }: { task: Task }) {
    const done = task.checklist?.filter((item) => item.isDone).length ?? 0;
    return (
        <>
            {task.isBlocked ? <Badge tone="warning">Blocked</Badge> : null}
            {task.checklist?.length ? <span className="text-xs tabular-nums text-muted-foreground">{done}/{task.checklist.length}</span> : null}
            {task.queueId && !task.claimedBy ? <Badge tone="neutral">Unclaimed</Badge> : null}
            {task.recurrenceRule ? <span className="text-xs text-muted-foreground">Repeats</span> : null}
        </>
    );
}

const TASK_SORTABLE = ["title", "dueAt", "priority", "owner", "status"];

export default function TasksPage() {
    const { user } = useAuth();
    const confirm = useConfirm();
    // An older list or count request can't land after a newer one.
    const nextListSignal = useAbortableRequest();
    const nextCountSignal = useAbortableRequest();
    const [tasks, setTasks] = useState<Task[]>([]);
    const [totalItems, setTotalItems] = useState(0);
    const [counts, setCounts] = useState<Record<View, number | null>>({ open: null, overdue: null, today: null, upcoming: null, completed: null, all: null });
    const [users, setUsers] = useState<UserOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);

    const [search, setSearch] = useUrlState<string>("q", "");
    // Column sort, on the server (?sort=title or ?sort=-dueAt).
    const [sortParam, setSortParam] = useUrlState<string>("sort", "");
    const sort = useMemo(() => {
        const id = sortParam.replace(/^-/, "");
        return TASK_SORTABLE.includes(id) ? { id, desc: sortParam.startsWith("-") } : null;
    }, [sortParam]);
    const [view, setView] = useUrlState<View>("view", "open", { allowed: VIEWS });
    // "me" by default: the page opens on "My open tasks".
    const [owner, setOwner] = useUrlState<string>("owner", "me");
    const [priority, setPriority] = useUrlState<(typeof PRIORITIES)[number]>("priority", "all", { allowed: PRIORITIES });
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([]);
    const [viewMode, setViewModeState] = useState<"list" | "calendar">(() => (getSavedViewMode("tasks") === "calendar" ? "calendar" : "list"));
    const setViewMode = (mode: "list" | "calendar") => { setViewModeState(mode); saveViewMode("tasks", mode); };
    const [calendarMode, setCalendarMode] = useState<"day" | "week" | "month">("week");
    const [favoriteTaskIds, setFavoriteTaskIds] = useState<string[]>([]);

    // Adding and editing use the one task window (components/tasks/create-task-dialog). What it was
    // opened with stays set while it closes, so its title doesn't flip on the way out.
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editor, setEditor] = useState<{ task: Task | null; leadId?: string | null; opportunityId?: string | null }>({ task: null });

    const [assignOpen, setAssignOpen] = useState(false);
    const [assignUserId, setAssignUserId] = useState<string | null>(null);
    const [rescheduleOpen, setRescheduleOpen] = useState(false);
    const [rescheduleAt, setRescheduleAt] = useState("");
    const [bulkBusy, setBulkBusy] = useState(false);
    const [historyTask, setHistoryTask] = useState<Task | null>(null);

    useEffect(() => {
        setFavoriteTaskIds(getFavoriteRecords().filter((record) => record.type === "task").map((record) => record.id));
    }, []);
    // Partners can't list the workspace's people, so they aren't asked for (UI review 23 Dec 2026, B10).
    const isPartner = isPartnerUser(user as any);
    const signedIn = !!user;
    useEffect(() => {
        if (!signedIn || isPartner) return;
        apiFetch<UserOption[]>("/users").then((data) => setUsers(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, [signedIn, isPartner]);

    const baseParams = useCallback(() => {
        const params = new URLSearchParams();
        if (owner !== "all") params.set("ownerId", owner);
        if (priority !== "all") params.set("priority", priority);
        if (search.trim()) params.set("q", search.trim());
        return params;
    }, [owner, priority, search]);
    const listParams = useCallback(() => {
        const params = baseParams();
        if (sort) {
            params.set("sort", sort.id);
            params.set("dir", sort.desc ? "desc" : "asc");
        }
        return params;
    }, [baseParams, sort]);

    const fetchTasks = useCallback(async () => {
        if (!ready) return;
        setLoading(true);
        setFetchError(null);
        const signal = nextListSignal();
        try {
            const params = listParams();
            // The calendar shows overdue and upcoming open work, so it always asks for open tasks.
            if (viewMode === "calendar") {
                params.set("open", "1");
                params.set("page", "1");
                params.set("limit", "200");
            } else {
                viewParams(view, params);
                params.set("page", String(paging.page + 1));
                params.set("limit", String(paging.pageSize));
            }
            const response = await apiFetch<Paged<Task>>(`/tasks?${params.toString()}`, { signal });
            setTasks(Array.isArray(response?.data) ? response.data : []);
            setTotalItems(Number(response?.meta?.total ?? 0));
        } catch (error: any) {
            if (isAbortError(error)) return;
            setFetchError(error?.message || "Tasks couldn't be loaded.");
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [listParams, view, viewMode, paging, nextListSignal, ready]);

    const fetchCounts = useCallback(async () => {
        if (!ready) return;
        const signal = nextCountSignal();
        const entries = await Promise.all(VIEWS.map(async (value) => {
            try {
                const params = baseParams();
                viewParams(value, params);
                params.set("page", "1");
                params.set("limit", "1");
                const response = await apiFetch<Paged<Task>>(`/tasks?${params.toString()}`, { signal });
                return [value, Number(response?.meta?.total ?? 0)] as const;
            } catch {
                return [value, null] as const;
            }
        }));
        if (!signal.aborted) setCounts(Object.fromEntries(entries) as Record<View, number | null>);
    }, [baseParams, nextCountSignal, ready]);

    const refresh = useCallback(() => { fetchTasks(); fetchCounts(); }, [fetchTasks, fetchCounts]);
    useEffect(() => { fetchTasks(); }, [fetchTasks]);
    useListScrollRestore(!loading && tasks.length > 0);
    useEffect(() => { fetchCounts(); }, [fetchCounts]);
    useRecordsChanged(["task"], refresh);

    const resetPaging = () => {
        firstPage();
        setSelectedTaskIds([]);
    };

    // The row the task window was opened from follows the list when it reloads.
    useEffect(() => {
        const opened = editor.task;
        if (!opened) return;
        const fresh = tasks.find((task) => task.id === opened.id);
        if (fresh && fresh !== opened) setEditor((current) => ({ ...current, task: fresh }));
    }, [tasks, editor.task]);

    const openCreate = (links: { leadId?: string | null; opportunityId?: string | null } = {}) => {
        setEditor({ task: null, ...links });
        setDialogOpen(true);
    };

    const openEdit = useCallback((task: Task) => {
        recordRecentView("task", task.id, task.title);
        setEditor({ task });
        setDialogOpen(true);
    }, []);

    // Deep links: the command palette's and the header Create menu's "?create=1" (optionally
    // pre-linked to a lead or opportunity), and "?taskId=" from recent records and
    // notifications, which opens that task's editor. Read via window.location, matching this
    // app's convention, since this page isn't wrapped in a Suspense boundary.
    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        if (params.get("create") === "1") openCreate({ leadId: params.get("leadId"), opportunityId: params.get("opportunityId") });
        const taskId = params.get("taskId");
        if (taskId) {
            apiFetch<Task>(`/tasks/${taskId}`).then(openEdit).catch(() => toast.error("That task couldn't be opened"));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const skipTaskOccurrence = async (task: Task) => {
        try {
            const result = await apiFetch<{ nextTask?: Task | null }>(`/tasks/${task.id}/skip`, { method: "POST" });
            toast.success(result.nextTask ? "Skipped; the next one is created" : "Task skipped");
            refresh();
        } catch (error: any) {
            toast.error(error.message || "Couldn't skip the task");
        }
    };

    // Complete with Undo (reopen), since it is one click from the list.
    // The row changes at once and goes back if saving fails; only the tab counts are reloaded
    // (round-2 plan P7: it used to wait for the server and then reload the whole list).
    const setTaskStatus = async (task: Task, status: Task["status"]) => {
        const optimistic = { status, completedAt: status === "COMPLETED" ? new Date().toISOString() : null };
        setTasks((current) => current.map((item) => item.id === task.id ? { ...item, ...optimistic } : item));
        try {
            await apiFetch(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
            fetchCounts();
            toast.success(status === "COMPLETED" ? `Completed: ${task.title}` : `Reopened: ${task.title}`, {
                duration: 6000,
                action: status === "COMPLETED" ? {
                    label: "Undo",
                    onClick: async () => {
                        try {
                            await apiFetch(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status: task.status }) });
                            refresh();
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                } : undefined,
            });
        } catch (error: any) {
            setTasks((current) => current.map((item) => item.id === task.id ? { ...item, status: task.status, completedAt: task.completedAt } : item));
            toast.error(error.message || "Couldn't update the task");
        }
    };

    const updateTaskDueAt = async (task: Task, dueAt: string | null) => {
        try {
            await apiFetch(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ dueAt }) });
            toast.success("Task rescheduled");
            refresh();
        } catch (error: any) {
            toast.error(error.message || "Couldn't reschedule the task");
        }
    };

    const deleteTasks = async (ids: string[], label: string) => {
        const ok = await confirm({
            title: `Delete ${label}?`,
            description: "Checklist items and comments go with it. This can't be undone.",
            confirmLabel: "Delete",
            destructive: true,
            typedConfirmation: ids.length > 25 ? `DELETE ${ids.length}` : undefined,
        });
        if (!ok) return;
        const results = await Promise.allSettled(ids.map((id) => apiFetch(`/tasks/${id}`, { method: "DELETE" })));
        const failed = results.filter((result) => result.status === "rejected").length;
        if (failed) toast.warning(`${plural(ids.length - failed, "task", "tasks")} deleted; ${failed.toLocaleString()} couldn't be deleted`);
        else toast.success(`${ids.length === 1 ? "Task" : plural(ids.length, "task", "tasks")} deleted`);
        setSelectedTaskIds([]);
        refresh();
    };

    const bulkUpdateTasks = async (patch: { status?: Task["status"]; ownerId?: string | null; dueAt?: string | null }) => {
        if (!selectedTaskIds.length) return false;
        setBulkBusy(true);
        try {
            const result = await apiFetch<{ updated?: Task[]; skipped?: number }>("/tasks", { method: "PATCH", body: JSON.stringify({ ids: selectedTaskIds, ...patch }) });
            const updated = result.updated?.length ?? 0;
            const skipped = Number(result.skipped ?? 0);
            const message = `${plural(updated, "task", "tasks")} updated${skipped ? `; ${skipped.toLocaleString()} skipped` : ""}`;
            if (skipped) toast.warning(message); else toast.success(message);
            setSelectedTaskIds([]);
            refresh();
            return true;
        } catch (error: any) {
            toast.error(error.message || "Couldn't update the selected tasks");
            return false;
        } finally {
            setBulkBusy(false);
        }
    };

    const toggleFavoriteTask = (task: Task) => {
        const updated = toggleFavoriteRecord("task", task.id, task.title);
        setFavoriteTaskIds(updated.filter((record) => record.type === "task").map((record) => record.id));
    };

    // The columns are built once; their buttons call the latest handler through this ref, not
    // the first render's (which would refresh with the first render's filters).
    const setTaskStatusRef = useRef(setTaskStatus);
    useEffect(() => { setTaskStatusRef.current = setTaskStatus; });

    const columns = useMemo<ColumnDef<Task, any>[]>(() => [
        {
            id: "done", meta: { label: "Complete" }, header: () => <span className="sr-only">Complete</span>, size: 44,
            cell: ({ row }) => {
                const task = row.original;
                const closed = isClosedTask(task);
                return (
                    <IconButton
                        label={closed ? `Reopen ${task.title}` : `Complete ${task.title}`}
                        onClick={(event) => { event.stopPropagation(); setTaskStatusRef.current(task, closed ? "OPEN" : "COMPLETED"); }}
                        className={closed ? "text-status-success-foreground" : "text-muted-foreground"}
                    >
                        <CheckCircle2 className={cn("size-5", closed && "fill-status-success")} />
                    </IconButton>
                );
            },
        },
        {
            accessorKey: "title", id: "title", header: "Task", size: 280, enableSorting: true,
            cell: ({ row }) => {
                const task = row.original;
                return (
                    <div className="min-w-0 max-w-[20rem]">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className={cn("truncate font-medium", isClosedTask(task) && "text-muted-foreground line-through")}>{task.title}</span>
                            <TaskFlags task={task} />
                        </div>
                        {task.description ? <span className="block truncate text-xs text-muted-foreground">{task.description}</span> : null}
                    </div>
                );
            },
        },
        {
            accessorKey: "status", id: "status", header: "Status", size: 110, enableSorting: true,
            cell: ({ row }) => { const shown = statusDisplay("taskStatus", row.original.status); return <Badge tone={shown.tone}>{shown.label}</Badge>; },
        },
        { accessorKey: "dueAt", id: "dueAt", header: "Due", size: 200, enableSorting: true, cell: ({ row }) => <DueText task={row.original} /> },
        {
            id: "related", header: "Related to", size: 180,
            cell: ({ row }) => {
                const task = row.original;
                if (task.opportunityId && task.opportunity) {
                    return (
                        <RecordPreviewPopover entityType="opportunity" entityId={task.opportunityId}>
                            <button type="button" onClick={(event) => event.stopPropagation()} className="block max-w-48 truncate text-left hover:underline">{task.opportunity.title}</button>
                        </RecordPreviewPopover>
                    );
                }
                if (task.leadId && task.lead) {
                    return (
                        <RecordPreviewPopover entityType="lead" entityId={task.leadId}>
                            <button type="button" onClick={(event) => event.stopPropagation()} className="block max-w-48 truncate text-left hover:underline">{task.lead.name || task.lead.email}</button>
                        </RecordPreviewPopover>
                    );
                }
                return <span className="block max-w-48 truncate text-muted-foreground">{closedLink(task) ?? "—"}</span>;
            },
        },
        {
            accessorKey: "priority", id: "priority", header: "Priority", size: 100, enableSorting: true,
            cell: ({ row }) => {
                const shown = statusDisplay("priority", row.original.priority);
                return <span className={cn(shown.tone === "danger" ? "text-destructive" : shown.tone === "warning" ? "text-status-warning-foreground" : "text-muted-foreground")}>{shown.label}</span>;
            },
        },
        { id: "owner", header: "Owner", size: 140, enableSorting: true, cell: ({ row }) => <span className="block max-w-32 truncate">{row.original.owner?.name || row.original.owner?.email || "—"}</span> },
    ], []);

    const ownerLabel = owner === "me" ? "Me" : owner === "all" ? "Anyone" : users.find((item) => item.id === owner)?.name || "Someone";
    const selectedCount = selectedTaskIds.length;
    const hasNarrowing = !!search.trim() || view !== "all" || owner !== "all" || priority !== "all";

    const toolbar = (
        <ListToolbar
            search={{ value: search, onChange: (value) => { setSearch(value); resetPaging(); }, placeholder: "Search tasks", label: "Search tasks", inputId: "tasks-search" }}
            quickFilters={viewMode === "list" ? VIEWS.map((value) => ({ value, label: VIEW_LABEL[value], count: counts[value] ?? undefined })) : undefined}
            quickFilter={view}
            onQuickFilterChange={(value) => { setView(value as View); resetPaging(); }}
            actions={<>
                <Select value={owner} onValueChange={(value) => { setOwner(value); resetPaging(); }}>
                    <SelectTrigger size="sm" aria-label="Owner" className="w-36"><span className="truncate">Owner: {ownerLabel}</span></SelectTrigger>
                    {/* popper: the trigger shows its own text, so the menu can't align to an item. */}
                    <SelectContent position="popper">
                        <SelectItem value="me">Me</SelectItem>
                        <SelectItem value="all">Anyone</SelectItem>
                        {users.filter((item) => item.id !== user?.id).map((item) => <SelectItem key={item.id} value={item.id}>{item.name || item.email || "User"}</SelectItem>)}
                    </SelectContent>
                </Select>
                <Select value={priority} onValueChange={(value) => { setPriority(value as (typeof PRIORITIES)[number]); resetPaging(); }}>
                    <SelectTrigger size="sm" aria-label="Priority" className="w-32"><span className="truncate">{priority === "all" ? "Any priority" : statusDisplay("priority", priority).label}</span></SelectTrigger>
                    <SelectContent position="popper">
                        <SelectItem value="all">Any priority</SelectItem>
                        {PRIORITY_OPTIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectContent>
                </Select>
            </>}
        />
    );

    return (
        <div className={PAGE_WIDE}>
            <PageHeader
                title="Tasks"
                meta={counts.open != null ? <span className="tabular-nums">{owner === "me" ? "You have " : ""}{plural(counts.open, "open task", "open tasks")}{counts.overdue ? <>, <span className="text-destructive">{formatCount(counts.overdue)} overdue</span></> : null}</span> : undefined}
                primaryAction={<Button onClick={() => openCreate()}><Plus className="size-4" />Add task</Button>}
                secondaryActions={<>
                    <SegmentedControl
                        label="View"
                        value={viewMode}
                        onChange={(mode) => { setViewMode(mode); resetPaging(); }}
                        options={[{ value: "list", label: "List", icon: <ListChecks /> }, { value: "calendar", label: "Calendar", icon: <CalendarDays /> }]}
                    />
                    <QueueExportButton
                        moduleName="TASKS"
                        filters={{
                            due: view !== "all" && view !== "open" ? view : null,
                            open: view === "open" || null,
                            priority: priority !== "all" ? priority : null,
                            ownerId: owner === "me" ? user?.id ?? null : owner !== "all" ? owner : null,
                            q: search.trim() || null,
                        }}
                        selectedIds={selectedTaskIds}
                        currentPageIds={tasks.map((task) => task.id)}
                        totalItems={totalItems}
                    />
                    {isPartner ? null : <Button variant="outline" asChild><Link href="/dashboard/tasks/queues"><Inbox className="size-4" />Team queues</Link></Button>}
                </>}
            />

            {viewMode === "calendar" ? (
                <div className="space-y-3">
                    <div className="rounded-xl border bg-card px-3 py-1.5">{toolbar}</div>
                    {loading ? (
                        <div className="h-80 animate-pulse rounded-xl bg-muted" aria-busy="true" />
                    ) : fetchError ? (
                        <ErrorState description={fetchError} onRetry={fetchTasks} />
                    ) : tasks.length === 0 ? (
                        <EmptyState icon={<CalendarClock />} title="No open tasks" description={hasNarrowing ? "Nothing open matches this owner, priority or search." : "Open tasks with a due date show here."} action={<Button onClick={() => openCreate()}><Plus className="size-4" />Add task</Button>} />
                    ) : (
                        <>
                            {totalItems > tasks.length ? <p role="status" className="rounded-lg border border-status-warning-foreground/30 bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">Showing the first {tasks.length.toLocaleString()} of {totalItems.toLocaleString()} open tasks. Narrow the owner or priority, or use the list for the rest.</p> : null}
                            <TaskCalendar tasks={tasks} mode={calendarMode} onModeChange={setCalendarMode} onEdit={openEdit} onComplete={(task) => setTaskStatus(task, "COMPLETED")} onReschedule={updateTaskDueAt} />
                        </>
                    )}
                </div>
            ) : (
                <DataTable
                    storageKey="tasks-table"
                    data={tasks}
                    columns={columns}
                    loading={loading}
                    error={fetchError}
                    onRetry={fetchTasks}
                    getRowId={(row) => row.id}
                    onRowClick={openEdit}
                    enableRowSelection
                    rowSelectionIds={selectedTaskIds}
                    onRowSelectionIdsChange={setSelectedTaskIds}
                    totalItems={totalItems}
                    sort={sort}
                    onSortChange={(next) => { setSortParam(next ? `${next.desc ? "-" : ""}${next.id}` : ""); firstPage(); }}
                    pageIndex={paging.page}
                    pageSize={paging.pageSize}
                    pageSizeOptions={[25, 50, 100]}
                    onPaginationChange={(next) => { changePaging(next); setSelectedTaskIds([]); }}
                    toolbarActions={toolbar}
                    rowActions={(task) => (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${task.title}`}><MoreHorizontal className="size-4" /></Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={() => openEdit(task)}><Pencil className="size-4" />Edit</DropdownMenuItem>
                                {isClosedTask(task)
                                    ? <DropdownMenuItem onSelect={() => setTaskStatus(task, "OPEN")}><RotateCcw className="size-4" />Reopen</DropdownMenuItem>
                                    : <DropdownMenuItem onSelect={() => setTaskStatus(task, "COMPLETED")}><CheckCircle2 className="size-4" />Complete</DropdownMenuItem>}
                                {task.recurrenceRule && !isClosedTask(task) ? <DropdownMenuItem onSelect={() => skipTaskOccurrence(task)}><SkipForward className="size-4" />Skip this one</DropdownMenuItem> : null}
                                <DropdownMenuItem onSelect={() => toggleFavoriteTask(task)}>
                                    <Star className={cn("size-4", favoriteTaskIds.includes(task.id) && "fill-amber-500 text-amber-500")} />
                                    {favoriteTaskIds.includes(task.id) ? "Remove from favourites" : "Add to favourites"}
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => setHistoryTask(task)}><History className="size-4" />Change history</DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem variant="destructive" onSelect={() => deleteTasks([task.id], "this task")}><Trash2 className="size-4" />Delete</DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                    mobileCard={(task) => (
                        <div className="space-y-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <span className={cn("min-w-0 truncate font-medium", isClosedTask(task) && "text-muted-foreground line-through")}>{task.title}</span>
                                <TaskFlags task={task} />
                            </div>
                            <div className="text-sm"><DueText task={task} /></div>
                            <div className="truncate text-xs text-muted-foreground">
                                {[statusDisplay("taskStatus", task.status).label, task.opportunity?.title || task.lead?.name || closedLink(task), statusDisplay("priority", task.priority).label, task.owner?.name].filter(Boolean).join(" · ")}
                            </div>
                        </div>
                    )}
                    emptyState={hasNarrowing && view !== "open" ? {
                        title: "No tasks match", description: "Try another view, owner, priority or search.", kind: "no-match",
                        action: <Button variant="outline" onClick={() => { setSearch(""); setView("open"); setOwner("me"); setPriority("all"); resetPaging(); }}>Back to my open tasks</Button>,
                    } : view === "open" && owner === "me" && !search.trim() ? {
                        title: "You're all caught up", description: "No open tasks. Add one here, or from a lead or opportunity.",
                        action: <Button onClick={() => openCreate()}><Plus className="size-4" />Add task</Button>,
                    } : {
                        title: "No open tasks match", description: "Try another owner, priority or search.", kind: "no-match",
                    }}
                />
            )}

            <SelectionBar
                count={selectedCount}
                onClear={() => setSelectedTaskIds([])}
                actions={[
                    { label: "Complete", icon: <CheckCircle2 className="size-4" />, onClick: () => bulkUpdateTasks({ status: "COMPLETED" }), disabled: bulkBusy },
                    ...(isPartner ? [] : [{ label: "Assign", icon: <UserCog className="size-4" />, onClick: () => { setAssignUserId(null); setAssignOpen(true); } }]),
                    { label: "Reschedule", icon: <CalendarClock className="size-4" />, onClick: () => { setRescheduleAt(""); setRescheduleOpen(true); } },
                    { label: "Delete", icon: <Trash2 className="size-4" />, onClick: () => deleteTasks(selectedTaskIds, plural(selectedCount, "task", "tasks")), destructive: true },
                ]}
            />

            <StandardDialog open={!!historyTask} onClose={() => setHistoryTask(null)} title="Change history" subtitle={historyTask?.title} icon={<History className="size-4" />}>
                {historyTask ? <RecordHistory entityType="TASK" entityId={historyTask.id} /> : null}
            </StandardDialog>

            <StandardDialog
                open={assignOpen}
                onClose={() => setAssignOpen(false)}
                title={`Assign ${plural(selectedCount, "task", "tasks")}`}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" onClick={() => setAssignOpen(false)}>Cancel</Button>
                    <Button isLoading={bulkBusy} disabled={!assignUserId} onClick={async () => { if (await bulkUpdateTasks({ ownerId: assignUserId })) setAssignOpen(false); }}>Assign</Button>
                </>}
            >
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="tasks-bulk-owner">New owner</Label>
                    <RecordPicker id="tasks-bulk-owner" entity="user" value={assignUserId} allowClear={false} onChange={(id) => setAssignUserId(id)} placeholder="Choose a person" />
                </div>
            </StandardDialog>

            <StandardDialog
                open={rescheduleOpen}
                onClose={() => setRescheduleOpen(false)}
                title={`Reschedule ${plural(selectedCount, "task", "tasks")}`}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" onClick={() => setRescheduleOpen(false)}>Cancel</Button>
                    <Button isLoading={bulkBusy} disabled={!rescheduleAt} onClick={async () => { if (await bulkUpdateTasks({ dueAt: workspaceDateTimeInputToIso(rescheduleAt) })) setRescheduleOpen(false); }}>Reschedule</Button>
                </>}
            >
                <div className="space-y-1.5 pb-1">
                    <Label htmlFor="tasks-bulk-due">New due date</Label>
                    <Input id="tasks-bulk-due" type="datetime-local" value={rescheduleAt} onChange={(event) => setRescheduleAt(event.target.value)} />
                </div>
            </StandardDialog>

            <TaskDialog
                open={dialogOpen}
                onClose={() => setDialogOpen(false)}
                task={editor.task}
                leadId={editor.leadId}
                opportunityId={editor.opportunityId}
                onCreated={refresh}
                onSaved={refresh}
                onChanged={refresh}
            />
        </div>
    );
}

function TaskCalendar({
    tasks,
    mode,
    onModeChange,
    onEdit,
    onComplete,
    onReschedule,
}: {
    tasks: Task[];
    mode: "day" | "week" | "month";
    onModeChange: (mode: "day" | "week" | "month") => void;
    onEdit: (task: Task) => void;
    onComplete: (task: Task) => void;
    onReschedule: (task: Task, dueAt: string | null) => void;
}) {
    const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
    const lanes = useMemo(() => calendarLanes(tasks, mode), [mode, tasks]);
    const draggingTask = draggingTaskId ? tasks.find((task) => task.id === draggingTaskId) ?? null : null;
    return (
        <div className="@container/task-calendar min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">Overdue work stays in its own column. Drag a task to another column to reschedule it, or open it to change the date.</p>
                <SegmentedControl
                    label="Calendar range"
                    value={mode}
                    onChange={onModeChange}
                    options={[{ value: "day", label: "Days" }, { value: "week", label: "Weeks" }, { value: "month", label: "Months" }]}
                />
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-3 @min-[640px]/task-calendar:grid-cols-2 @min-[1100px]/task-calendar:grid-cols-5">
                {lanes.map((lane) => (
                    <section
                        key={lane.key}
                        aria-label={`${lane.label}, ${plural(lane.tasks.length, "task", "tasks")}`}
                        className={cn("min-h-[220px] min-w-0 rounded-xl border bg-card p-3", lane.key === "overdue" && "border-status-danger-foreground/30")}
                        onDragOver={(event) => { if (lane.startAt && draggingTask) event.preventDefault(); }}
                        onDrop={(event) => {
                            event.preventDefault();
                            if (!lane.startAt || !draggingTask) return;
                            onReschedule(draggingTask, lane.startAt);
                            setDraggingTaskId(null);
                        }}
                    >
                        <div className="mb-2 flex items-baseline justify-between gap-2">
                            <h3 className={cn("text-sm font-semibold", lane.key === "overdue" && "text-destructive")}>{lane.label}</h3>
                            <span className="text-xs tabular-nums text-muted-foreground">{lane.tasks.length}</span>
                        </div>
                        <ul className="space-y-1.5">
                            {lane.tasks.length === 0 ? (
                                <li className="py-4 text-center text-xs text-muted-foreground">Nothing due</li>
                            ) : lane.tasks.map((task) => (
                                <li
                                    key={task.id}
                                    draggable={!isClosedTask(task)}
                                    onDragStart={() => setDraggingTaskId(task.id)}
                                    onDragEnd={() => setDraggingTaskId(null)}
                                    className="flex min-w-0 items-start gap-1 rounded-lg border bg-background p-2"
                                >
                                    <IconButton label={`Complete ${task.title}`} className="-ml-1 shrink-0 text-muted-foreground" onClick={() => onComplete(task)}><CheckCircle2 className="size-4" /></IconButton>
                                    <button type="button" aria-label={`Edit ${task.title}`} onClick={() => onEdit(task)} className="block min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                        <span className="block break-words text-sm font-medium">{task.title}</span>
                                        <span className="block text-xs text-muted-foreground">
                                            {[task.dueAt ? formatWorkspaceDateTime(task.dueAt) : "No due date", statusDisplay("priority", task.priority).label].join(" · ")}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </section>
                ))}
            </div>
        </div>
    );
}

function calendarLanes(tasks: Task[], mode: "day" | "week" | "month") {
    // Lanes start at the workspace's midnight, not the browser's.
    const startToday = workspaceDayStart();
    const activeTasks = tasks.filter((task) => task.status !== "CANCELLED");
    const overdue = activeTasks.filter((task) => task.dueAt && new Date(task.dueAt).getTime() < startToday.getTime() && task.status !== "COMPLETED");
    const upcoming = activeTasks.filter((task) => !overdue.some((item) => item.id === task.id));
    const periods = mode === "day" ? 3 : 4;
    const lanes = [{ key: "overdue", label: "Overdue", tasks: overdue, startAt: null as string | null }];
    for (let index = 0; index < periods; index += 1) {
        const start = mode === "month" ? workspaceDayStart({ months: index }) : workspaceDayStart({ days: mode === "week" ? index * 7 : index });
        const end = mode === "month" ? workspaceDayStart({ months: index + 1 }) : workspaceDayStart({ days: mode === "week" ? (index + 1) * 7 : index + 1 });
        // Headings in the workspace's date style and time zone, not the browser's locale.
        const label = mode === "day"
            ? index === 0 ? "Today" : index === 1 ? "Tomorrow" : formatWorkspaceDateParts(start, { weekday: "short", day: "2-digit", month: "short" })
            : mode === "week"
                ? index === 0 ? "Next 7 days" : `${formatWorkspaceDateParts(start, { day: "2-digit", month: "short" })} – ${formatWorkspaceDateParts(new Date(end.getTime() - 1), { day: "2-digit", month: "short" })}`
                : formatWorkspaceDateParts(start, { month: "long", year: "numeric" });
        lanes.push({
            key: `${mode}-${index}`,
            label,
            tasks: upcoming.filter((task) => {
                if (!task.dueAt) return index === periods - 1;
                const due = new Date(task.dueAt).getTime();
                return due >= start.getTime() && due < end.getTime();
            }),
            startAt: start.toISOString(),
        });
    }
    return lanes;
}
