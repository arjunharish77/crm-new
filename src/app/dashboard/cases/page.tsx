"use client";

import { QueueExportButton } from "@/components/exports/queue-export-button";
import { tableExportRequest } from "@/lib/table-export-keys";
import { PageHeader } from "@/components/layout/page-header";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ColumnDef } from "@tanstack/react-table";
import { CirclePause, CirclePlay, Flag, Hand, Inbox, LifeBuoy, ListChecks, Plus, StickyNote, Tag, UserCog } from "lucide-react";
import { BulkCaseWindow, type BulkCaseKind } from "@/components/cases/bulk-case-window";
import { SelectionBar } from "@/components/common/selection-bar";
import { useRowTicks } from "@/hooks/use-row-ticks";
import { casePriorityTone, caseStatusTone } from "@/components/cases/case-badges";
import { SlaBadge } from "@/components/cases/sla-badge";
import { CASE_NONE, CASE_PAGE_SIZES, NO_CASE_FILTERS, caseListNarrowed, caseListRequest, caseListUrlSearch, parseCaseListUrl, type CaseListUrl } from "@/components/cases/case-list-url";
import { newCaseQueueWarning, type CaseQueueOption } from "@/components/cases/case-visibility";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataTable } from "@/components/ui/data-table";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { useTeams } from "@/components/records/use-teams";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { formatReportDay } from "@/lib/report-format";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useAuth } from "@/providers/auth-provider";
import { PageSkeleton } from "@/components/common/skeletons";
import type { CaseCreateOptions } from "@/lib/case-defaults";
import { personName } from "@/lib/person-name";

const ALL = "__all__";


// The address holds the search, filters, order and page; useSearchParams needs a Suspense boundary.
export default function CasesPage() {
    return <Suspense fallback={<PageSkeleton />}><CasesList /></Suspense>;
}

function CasesList() {
    const router = useRouter();
    const { user } = useAuth();
    const query = useSearchParams().toString();
    const list = useMemo(() => parseCaseListUrl(query), [query]);
    const updateList = useCallback((patch: Partial<CaseListUrl>) => {
        window.history.replaceState(null, "", `${window.location.pathname}${caseListUrlSearch(window.location.search, patch)}`);
    }, []);
    const setSearch = useCallback((q: string) => updateList({ q }), [updateList]);
    const serviceDeskEnabled = useModuleEnabled("SERVICE_DESK");

    const [data, setData] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [accessDenied, setAccessDenied] = useState(false);
    const [totalItems, setTotalItems] = useState(0);
    const lastRequest = useRef(0);

    const [statuses, setStatuses] = useState<any[]>([]);
    const [priorities, setPriorities] = useState<any[]>([]);
    const [queues, setQueues] = useState<CaseQueueOption[]>([]);
    const [types, setTypes] = useState<any[]>([]);
    const [users, setUsers] = useState<any[]>([]);

    const request = caseListRequest(list).split("?")[1] ?? "";
    const ticks = useRowTicks({ rows: data, total: totalItems, listPath: "/cases", request });
    const [bulk, setBulk] = useState<BulkCaseKind | null>(null);

    const [configError, setConfigError] = useState(false);
    const [subjectError, setSubjectError] = useState<string | null>(null);

    const [createOpen, setCreateOpen] = useState(false);
    const [createSubmitting, setCreateSubmitting] = useState(false);
    const [form, setForm] = useState({ subject: "", description: "", typeId: "", priorityId: "", queueId: "", requesterName: "", requesterEmail: "" });

    const teamFilterOn = canFilterByOwnerTeam(user);
    const teams = useTeams(teamFilterOn && serviceDeskEnabled);

    const fetchConfig = useCallback(async () => {
        setConfigError(false);
        try {
            // Read-only options any internal user may load; the /case-* endpoints are admin-only.
            const [options, usersData] = await Promise.all([
                apiFetch<CaseCreateOptions>("/cases/options"),
                apiFetch<any[]>("/users"),
            ]);
            setStatuses(Array.isArray(options?.statuses) ? options.statuses : []);
            setPriorities(Array.isArray(options?.priorities) ? options.priorities : []);
            setQueues(Array.isArray(options?.queues) ? options.queues : []);
            setTypes(Array.isArray(options?.types) ? options.types : []);
            setUsers(Array.isArray(usersData) ? usersData : []);
        } catch {
            // The list still loads; the filters and the create form say what's missing (UI/UX plan §5.15).
            setConfigError(true);
        }
    }, []);

    const fetchData = useCallback(async () => {
        const request = ++lastRequest.current;
        setLoading(true);
        setFetchError(null);
        try {
            const response = await apiFetch<{ data: any[]; meta: { total: number } }>(caseListRequest(list));
            if (request !== lastRequest.current) return;
            const rows = Array.isArray(response?.data) ? response.data : [];
            const total = response?.meta?.total ?? 0;
            // A page past the end (cases moved on, or an old link): show the last one there is.
            if (!rows.length && total > 0 && list.page > 0) {
                updateList({ page: Math.max(0, Math.ceil(total / list.size) - 1) });
                return;
            }
            setAccessDenied(false);
            setData(rows);
            setTotalItems(total);
        } catch (error: any) {
            if (request !== lastRequest.current) return;
            if (error?.status === 403) setAccessDenied(true);
            else setFetchError("The cases couldn't be loaded.");
        } finally {
            if (request === lastRequest.current) setLoading(false);
        }
    }, [list, updateList]);

    useEffect(() => {
        fetchConfig();
    }, [fetchConfig]);

    useEffect(() => {
        if (serviceDeskEnabled) fetchData();
        else setLoading(false);
    }, [fetchData, serviceDeskEnabled]);

    const statusById = useMemo(() => new Map(statuses.map((s) => [s.id, s])), [statuses]);
    const priorityById = useMemo(() => new Map(priorities.map((p) => [p.id, p])), [priorities]);
    const queueById = useMemo(() => new Map(queues.map((q) => [q.id, q])), [queues]);
    const userById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

    const columns = useMemo<ColumnDef<any, any>[]>(() => [
        {
            accessorKey: "caseNumber",
            header: "Case",
            size: 260,
            enableSorting: true,
            cell: ({ row }) => (
                <Link href={`/dashboard/cases/${row.original.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                    #{row.original.caseNumber} · {row.original.subject}
                </Link>
            ),
        },
        {
            accessorKey: "statusId",
            header: "Status",
            size: 130,
            enableSorting: true,
            cell: ({ row }) => <Badge tone={caseStatusTone(statusById.get(row.original.statusId))}>{statusById.get(row.original.statusId)?.name ?? "—"}</Badge>,
        },
        {
            accessorKey: "priorityId",
            header: "Priority",
            size: 120,
            enableSorting: true,
            cell: ({ row }) => {
                const name = priorityById.get(row.original.priorityId)?.name ?? "—";
                return <Badge tone={casePriorityTone(name)}>{name}</Badge>;
            },
        },
        {
            accessorKey: "queueId",
            header: "Queue",
            size: 150,
            enableSorting: true,
            cell: ({ row }) => <span className="text-sm text-muted-foreground">{queueById.get(row.original.queueId)?.name ?? "No queue"}</span>,
        },
        {
            accessorKey: "ownerId",
            header: "Owner",
            size: 160,
            enableSorting: true,
            cell: ({ row }) => <span className="text-sm">{personName(userById.get(row.original.ownerId), "Unassigned")}</span>,
        },
        {
            accessorKey: "resolutionDueAt",
            header: "Resolve by",
            size: 200,
            enableSorting: true,
            cell: ({ row }) => <SlaBadge due={row.original.resolutionDueAt} resolvedAt={row.original.resolvedAt} />,
        },
    ], [statusById, priorityById, queueById, userById]);

    const handleCreate = async () => {
        if (!form.subject.trim()) {
            setSubjectError("Enter a subject.");
            document.getElementById("case-subject")?.focus();
            return;
        }
        setCreateSubmitting(true);
        try {
            const created = await apiFetch<any>("/cases", {
                method: "POST",
                body: JSON.stringify({
                    subject: form.subject.trim(),
                    description: form.description || null,
                    typeId: form.typeId || undefined,
                    priorityId: form.priorityId || undefined,
                    queueId: form.queueId || undefined,
                    requesterName: form.requesterName || null,
                    requesterEmail: form.requesterEmail || null,
                }),
            });
            const queueName = queueById.get(form.queueId)?.name;
            toast.success(`Case #${created.caseNumber} created`, created.viewerCanOpen === false
                ? { description: queueName ? `It's with the ${queueName} queue now, so it isn't in your list.` : "It isn't in your list, because you're not its owner." }
                : undefined);
            setCreateOpen(false);
            setForm({ subject: "", description: "", typeId: "", priorityId: "", queueId: "", requesterName: "", requesterEmail: "" });
            if (created.viewerCanOpen === false) fetchData();
            else router.push(`/dashboard/cases/${created.id}`);
        } catch (error: any) {
            toast.error(error?.message || "The case couldn't be created");
        } finally {
            setCreateSubmitting(false);
        }
    };

    if (!serviceDeskEnabled) {
        return (
            <div className="min-w-0">
                <EmptyState
                    icon={<LifeBuoy className="size-10 text-muted-foreground opacity-50" />}
                    title="Service desk isn't turned on"
                    description="Ask an admin to turn on the Service desk module."
                />
            </div>
        );
    }

    if (accessDenied) {
        return <ErrorState kind="permission" title="You don't have access to cases" description="Ask an admin if you need them." />;
    }

    const filtered = caseListNarrowed(list);
    // Filters a link can carry that have no box of their own (case-list-url.ts).
    const chips: FilterChip[] = [];
    if (list.state) chips.push({ id: "state", label: list.state === "open" ? "Open cases" : "Closed cases", onRemove: () => updateList({ state: "" }) });
    if (list.owner) {
        const owner = userById.get(list.owner);
        chips.push({ id: "owner", label: list.owner === CASE_NONE ? "No owner" : `Owner: ${list.owner === "me" ? "me" : personName(owner, "a user")}`, onRemove: () => updateList({ owner: "" }) });
    }
    if (list.team && !teamFilterOn) chips.push({ id: "team", label: "One team's cases (your access doesn't include team filters)", onRemove: () => updateList({ team: "" }) });
    if (list.type) chips.push({ id: "type", label: `Type: ${types.find((type) => type.id === list.type)?.name ?? "a type"}`, onRemove: () => updateList({ type: "" }) });
    if (list.from || list.to) {
        const days = list.from && list.to ? `from ${formatReportDay(list.from)} to ${formatReportDay(list.to)}` : list.from ? `on or after ${formatReportDay(list.from)}` : `on or before ${formatReportDay(list.to)}`;
        chips.push({ id: "created", label: `Created ${days}`, onRemove: () => updateList({ from: "", to: "" }) });
    }
    const openCreate = () => { setSubjectError(null); setCreateOpen(true); };
    const isAdmin = !!(user?.isTenantAdmin || user?.isPlatformAdmin);
    const queueWarning = newCaseQueueWarning(queueById.get(form.queueId), isAdmin);

    return (
        <div className="min-w-0">
            <PageHeader title="Cases" description="Track and resolve support cases." actions={<>
                <QueueExportButton moduleName="REPORTS" filters={tableExportRequest("CASES", new URLSearchParams(request))} />
                <Button onClick={openCreate}><Plus className="size-4" />Create case</Button>
            </>} />
            {configError ? <ErrorState variant="inline" description="Statuses, priorities and queues couldn't be loaded, so filtering and new cases are limited." onRetry={fetchConfig} className="mb-3" /> : null}
            <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label="Case filters">
                    <ListToolbar
                        className="min-w-0 flex-1 basis-64"
                        search={{ value: list.q, onChange: setSearch, placeholder: "Search subject, requester or #number", label: "Search cases", inputId: "cases-search" }}
                        chips={chips}
                        onClearAll={() => updateList({ state: "", owner: "", type: "", from: "", to: "", ...(teamFilterOn ? {} : { team: "" }) })}
                    />
                    <Select value={list.status || ALL} onValueChange={(value) => updateList({ status: value === ALL ? "" : value })}>
                        <SelectTrigger aria-label="Status filter" className="w-[calc(50%-0.25rem)] sm:w-40"><SelectValue placeholder="Status" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>All statuses</SelectItem>
                            {statuses.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <Select value={list.priority || ALL} onValueChange={(value) => updateList({ priority: value === ALL ? "" : value })}>
                        <SelectTrigger aria-label="Priority filter" className="w-[calc(50%-0.25rem)] sm:w-40"><SelectValue placeholder="Priority" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>All priorities</SelectItem>
                            {priorities.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <Select value={list.queue || ALL} onValueChange={(value) => updateList({ queue: value === ALL ? "" : value })}>
                        <SelectTrigger aria-label="Queue filter" className="w-[calc(50%-0.25rem)] sm:w-40"><SelectValue placeholder="Queue" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL}>All queues</SelectItem>
                            <SelectItem value={CASE_NONE}>No queue</SelectItem>
                            {queues.map((q) => <SelectItem key={q.id} value={q.id}>{q.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    {teamFilterOn && (teams.length || list.team) ? (
                        <Select value={list.team || ALL} onValueChange={(value) => updateList({ team: value === ALL ? "" : value })}>
                            <SelectTrigger aria-label="Owner's team filter" className="w-[calc(50%-0.25rem)] sm:w-40"><SelectValue placeholder="Team" /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value={ALL}>All teams</SelectItem>
                                {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    ) : null}
            </div>

            <Card className="overflow-hidden rounded-xl">
                <DataTable
                    storageKey="cases-table"
                    data={data}
                    columns={columns}
                    loading={loading}
                    error={fetchError}
                    onRetry={fetchData}
                    getRowId={(row) => row.id}
                    {...ticks.table}
                    onRowClick={(row) => router.push(`/dashboard/cases/${row.id}`)}
                    totalItems={totalItems}
                    pageIndex={list.page}
                    pageSize={list.size}
                    pageSizeOptions={[...CASE_PAGE_SIZES]}
                    onPaginationChange={({ pageIndex, pageSize }) => updateList({ page: pageSize === list.size ? pageIndex : 0, size: pageSize })}
                    sort={list.sort}
                    onSortChange={(sort) => updateList({ sort })}
                    mobileCard={(row) => {
                        const priority = priorityById.get(row.priorityId)?.name;
                        const owner = userById.get(row.ownerId);
                        return (
                            <div className="space-y-1">
                                <div className="flex items-start justify-between gap-2">
                                    <span className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">#{row.caseNumber} · {row.subject}</span>
                                    <Badge tone={caseStatusTone(statusById.get(row.statusId))}>{statusById.get(row.statusId)?.name ?? "—"}</Badge>
                                </div>
                                {row.requesterName ? <div className="truncate text-sm text-muted-foreground">{row.requesterName}</div> : null}
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                    {priority ? <Badge tone={casePriorityTone(priority)}>{priority}</Badge> : null}
                                    <span>{personName(owner, "Unassigned")}</span>
                                    {row.resolutionDueAt ? <SlaBadge due={row.resolutionDueAt} resolvedAt={row.resolvedAt} /> : null}
                                </div>
                            </div>
                        );
                    }}
                    emptyState={filtered ? {
                        kind: "no-match",
                        title: "No cases match",
                        description: "Try another search or filter.",
                        action: <Button variant="outline" onClick={() => updateList({ ...NO_CASE_FILTERS })}>Clear search and filters</Button>,
                    } : {
                        icon: <LifeBuoy />,
                        title: "No cases yet",
                        description: isAdmin ? "Create a case to start tracking a support request." : "You see the cases you own, your queues' cases and the ones for leads you can open.",
                        action: <Button onClick={openCreate}><Plus className="size-4" />Create case</Button>,
                    }}
                />
            </Card>
            <SelectionBar
                className="max-md:in-data-[chat-button=on]:bottom-36 md:in-data-[chat-button=on]:max-w-[calc(100vw-176px)]"
                {...ticks.bar}
                actions={[
                    { label: "Assign", icon: <UserCog className="size-4" />, onClick: () => setBulk("assign") },
                    { label: "Take", icon: <Hand className="size-4" />, onClick: () => setBulk("take") },
                    { label: "Status", icon: <ListChecks className="size-4" />, onClick: () => setBulk("status") },
                    { label: "Priority", icon: <Flag className="size-4" />, onClick: () => setBulk("priority") },
                ]}
                more={[
                    { label: "Change queue", icon: <Inbox className="size-4" />, onClick: () => setBulk("queue") },
                    { label: "Change type", icon: <Tag className="size-4" />, onClick: () => setBulk("type") },
                    { label: "Add internal note", icon: <StickyNote className="size-4" />, onClick: () => setBulk("note") },
                    { label: "Pause deadline", icon: <CirclePause className="size-4" />, onClick: () => setBulk("pause") },
                    { label: "Resume deadline", icon: <CirclePlay className="size-4" />, onClick: () => setBulk("resume") },
                ]}
                extra={<QueueExportButton moduleName="REPORTS" size="sm" variant="ghost" filters={tableExportRequest("CASES", new URLSearchParams(request))} selectedIds={ticks.exportIds} totalItems={totalItems} />}
            />
            {bulk ? <BulkCaseWindow kind={bulk} selected={ticks.count} resolveIds={ticks.resolveIds} choices={{ statuses, priorities, queues, types }} seesAll={isAdmin} onClose={() => setBulk(null)} onDone={() => { ticks.clear(); void fetchData(); }} /> : null}

            <StandardDialog
                open={createOpen}
                onClose={() => setCreateOpen(false)}
                title="Create case"
                icon={<LifeBuoy className="size-5" />}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
                        <Button onClick={handleCreate} isLoading={createSubmitting}>Create case</Button>
                    </>
                }
            >
                <div className="space-y-3">
                    <div className="space-y-1.5">
                        <Label htmlFor="case-subject">Subject</Label>
                        <Input
                            id="case-subject"
                            value={form.subject}
                            aria-invalid={!!subjectError}
                            aria-describedby={subjectError ? "case-subject-error" : undefined}
                            onChange={(e) => { setForm({ ...form, subject: e.target.value }); if (subjectError) setSubjectError(null); }}
                            placeholder="Brief summary of the issue"
                        />
                        {subjectError ? <p id="case-subject-error" className="text-xs text-destructive">{subjectError}</p> : null}
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="case-description">Description</Label>
                        <Textarea id="case-description" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="More detail about the request" />
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="case-type">Type</Label>
                            <Select value={form.typeId} onValueChange={(value) => setForm({ ...form, typeId: value })}>
                                <SelectTrigger id="case-type" className="w-full"><SelectValue placeholder="Default" /></SelectTrigger>
                                <SelectContent>
                                    {types.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="case-priority">Priority</Label>
                            <Select value={form.priorityId} onValueChange={(value) => setForm({ ...form, priorityId: value })}>
                                <SelectTrigger id="case-priority" className="w-full"><SelectValue placeholder="Default" /></SelectTrigger>
                                <SelectContent>
                                    {priorities.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="case-queue">Queue</Label>
                        <Select value={form.queueId} onValueChange={(value) => setForm({ ...form, queueId: value })}>
                            <SelectTrigger id="case-queue" className="w-full"><SelectValue placeholder="No queue" /></SelectTrigger>
                            <SelectContent>
                                {queues.map((q) => <SelectItem key={q.id} value={q.id}>{q.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        {queueWarning ? (
                            <div role="status" className="flex flex-wrap items-center gap-2 rounded-md bg-status-warning px-3 py-2 text-xs text-status-warning-foreground">
                                <span className="min-w-0 flex-1">{queueWarning}</span>
                                <Button type="button" size="xs" variant="outline" onClick={() => setForm({ ...form, queueId: "" })}>Clear queue</Button>
                            </div>
                        ) : null}
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="case-requesterName">Requester name</Label>
                            <Input id="case-requesterName" value={form.requesterName} onChange={(e) => setForm({ ...form, requesterName: e.target.value })} />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="case-requesterEmail">Requester email</Label>
                            <Input type="email" id="case-requesterEmail" value={form.requesterEmail} onChange={(e) => setForm({ ...form, requesterEmail: e.target.value })} />
                        </div>
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}
