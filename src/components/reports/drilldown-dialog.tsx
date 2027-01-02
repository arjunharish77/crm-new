"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { CallRecordsPanel } from "@/app/dashboard/reports/_components/call-records-panel";
import { reportFilterSupport } from "@/lib/report-filter-support";
import { reportFilterDates, reportFilterParams, reportFiltersFromAddress, DEFAULT_REPORT_FILTERS } from "@/app/dashboard/reports/_components/report-filter-bar";
import { ErrorState } from "@/components/common/error-state";
import { PhoneText } from "@/components/common/phone-text";
import { StandardDialog } from "@/components/common/standard-dialog";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { useRecordAccess } from "@/hooks/use-record-access";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount, formatMoney } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import type { DesignRecords } from "@/lib/designed-report";
import { designedExportRequest, reportExportRequest, type Drill } from "@/lib/drilldown";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { inbuiltReportOption } from "@/lib/report-catalog";
import { formatReportDay, presentReport, type ReportColumn } from "@/lib/report-presentation";
import { mayExportRecords } from "@/lib/template-actions";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import type { DrillView } from "./drilldown";
import { ReportTable } from "./report-table";
import { ReportView } from "./report-view";
import { personName } from "@/lib/person-name";

const PAGE_SIZE = 25;
const PAGE_NAMES = { leads: "Leads", opportunities: "Opportunities", activities: "Activities", tasks: "Tasks", cases: "Cases" } as const;

export function DrilldownDialog({ views, onBack, onClose }: { views: DrillView[]; onBack: () => void; onClose: () => void }) {
    const view = views[views.length - 1];
    const { drill } = view;
    // Each step starts at the top.
    const top = useRef<HTMLDivElement>(null);
    useEffect(() => { top.current?.parentElement?.scrollTo({ top: 0 }); }, [view.id]);
    const page = drill.kind === "designed" ? "the report" : drill.kind === "report" ? inbuiltReportOption(drill.key)?.label ?? "the report" : PAGE_NAMES[drill.list];
    return (
        <StandardDialog open onClose={onClose} title={view.title} subtitle={drill.kind === "report" ? reportSubtitle(drill) : drill.kind === "designed" ? periodText(drill.search) : page} maxWidth="lg" actions={<>
            {views.length > 1 ? <Button variant="ghost" className="sm:mr-auto" onClick={onBack}><ArrowLeft className="size-4" />Back</Button> : null}
            <Button variant="outline" asChild><HoverLink href={view.href} onClick={onClose}><ExternalLink className="size-4" />Open in {page}</HoverLink></Button>
            <Button variant="outline" onClick={onClose}>Close</Button>
        </>}>
            <div ref={top} className="min-w-0 py-1">
                {drill.kind === "report" ? <ReportDrill key={view.id} drill={drill} /> : drill.kind === "designed" ? <DesignedDrill key={view.id} drill={drill} title={view.title} /> : <ListDrill key={view.id} drill={drill} title={view.title} />}
            </div>
        </StandardDialog>
    );
}

const filtersOf = (search: string) => reportFiltersFromAddress(search) ?? DEFAULT_REPORT_FILTERS;

function periodText(search: string) {
    const { from, to } = reportFilterDates(filtersOf(search));
    return from && from === to ? formatReportDay(from) : from || to ? `${from ? formatReportDay(from) : "The start"} to ${to ? formatReportDay(to) : "today"}` : "All dates";
}
const reportSubtitle = (drill: Extract<Drill, { kind: "report" }>) => `${inbuiltReportOption(drill.key)?.label ?? "Report"} · ${periodText(drill.search)}`;

// A call report narrowed to a person, team, day or outcome: its figures and tables, then the records.
// A figure's own link names its records, and those are all it shows.
function ReportDrill({ drill }: { drill: Extract<Drill, { kind: "report" }> }) {
    const { user } = useAuth();
    const account = user as any;
    const { can } = useRecordAccess();
    const [records, setRecords] = useState<{ list?: string; show?: string }>({ list: drill.list, show: drill.show });
    const params = useMemo(() => reportFilterParams(filtersOf(drill.search), reportFilterSupport(drill.key, account)), [drill, account]);
    const query = useMemo(() => new URLSearchParams(params).toString(), [params]);
    const [report, setReport] = useState<any>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const onlyRecords = !!drill.list;
    useEffect(() => {
        if (onlyRecords) return;
        let live = true;
        apiFetch<any>(`${inbuiltReportOption(drill.key)!.endpoint}?${query}`)
            .then((data) => { if (live) { setReport(data); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem(error?.message || "Try again in a moment."); });
        return () => { live = false; };
    }, [drill.key, onlyRecords, query, attempt]);
    const view = useMemo(() => (report ? presentReport(drill.key, report, {
        from: params.from, to: params.to, teamId: params.team, teamLists: canFilterByOwnerTeam(account), ownerId: params.owner === "me" ? account?.id : params.owner,
    }) : null), [drill.key, report, params, account]);
    const panel = <CallRecordsPanel reportKey={drill.key} query={query} refresh={attempt} list={records.list} show={records.show} onChange={setRecords} />;
    if (onlyRecords) return panel;
    if (problem) return <ErrorState variant="inline" title="This report couldn't be loaded" description={problem} onRetry={() => setAttempt((value) => value + 1)} />;
    if (!view) return <Loading />;
    // The two logs bring every call or disposition along, so their file needs the Export action too.
    const mayExport = !["call_log", "disposition_log"].includes(drill.key) || can("leads", "export");
    return (
        <div className="space-y-4">
            {mayExport ? <div className="flex justify-end"><QueueExportButton moduleName="REPORTS" filters={reportExportRequest(drill.key, query)} label="Export these figures" size="sm" /></div> : null}
            <ReportView view={view} emptyHint="There is nothing to count for this choice.">{panel}</ReportView>
        </div>
    );
}

const Loading = () => <div role="status" className="space-y-3"><span className="sr-only">Loading</span><Skeleton className="h-20 rounded-xl" /><Skeleton className="h-64 rounded-xl" /></div>;

const Pager = ({ page, shown, total, loading, onPage }: { page: number; shown: number; total: number; loading: boolean; onPage: (page: number) => void }) => (total > PAGE_SIZE ? (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>{formatCount((shown - 1) * PAGE_SIZE + 1)} to {formatCount(Math.min(shown * PAGE_SIZE, total))} of {formatCount(total)}</span>
        <span className="flex gap-2">
            <Button size="sm" variant="outline" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
            <Button size="sm" variant="outline" disabled={loading || page >= Math.ceil(total / PAGE_SIZE)} onClick={() => onPage(page + 1)}>Next</Button>
        </span>
    </div>
) : null);

type DesignedRecords = { title: string; records: DesignRecords; columns: ReportColumn[]; rows: Array<{ id: string; cells: Record<string, unknown>; href?: string; name?: string }>; total: number; page: number; words: string };

// The records behind a figure, bar or row of a saved report an AI app designed. The server picks the columns:
// the usual ones, and whatever these records were chosen by.
function DesignedDrill({ drill, title }: { drill: Extract<Drill, { kind: "designed" }>; title: string }) {
    const { user } = useAuth();
    const [page, setPage] = useState(1);
    const [found, setFound] = useState<DesignedRecords | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let live = true;
        setLoading(true);
        apiFetch<DesignedRecords>(`/reports/custom/${encodeURIComponent(drill.id)}/records?${new URLSearchParams([...new URLSearchParams(drill.search), ["page", String(page)]])}`)
            .then((data) => { if (live) { setFound(data); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem((error?.status === 403 && error?.originalMessage) || error?.message || "Try again in a moment."); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [drill, page, attempt]);
    const table = useMemo(() => (found ? {
        key: "records", title, columns: found.columns,
        rows: found.rows.map(({ href, name, ...row }) => ({ ...row, ...(href ? { href, hrefLabel: `Open ${name ?? "the record"}` } : {}) })),
    } : null), [found, title]);
    return (
        <section aria-label={title} className="min-w-0 space-y-3">
            <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
                <p aria-live="polite" className="text-sm text-muted-foreground">{found ? `${formatCount(found.total)} ${found.total === 1 ? "record" : "records"}` : "…"}</p>
                {found?.total && mayExportRecords(user as any, ["lead", found.records]) ? <QueueExportButton moduleName="REPORTS" filters={designedExportRequest(drill.id, drill.search)} totalItems={found.total} size="sm" /> : null}
            </div>
            {problem ? <ErrorState variant="inline" title="These records couldn't be loaded" description={problem} onRetry={() => setAttempt((count) => count + 1)} /> : null}
            {table && found ? (
                <div aria-busy={loading} className={cn("space-y-2 transition-opacity", loading && "opacity-60")}>
                    {table.rows.length ? <ReportTable table={table} showTitle={false} paged /> : <p className="rounded-xl border bg-card p-4 text-center text-sm text-muted-foreground">No records you can see match this figure.</p>}
                    <Pager page={page} shown={found.page} total={found.total} loading={loading} onPage={setPage} />
                    <p className="text-xs text-muted-foreground">{found.words}</p>
                </div>
            ) : problem ? null : <Loading />}
        </section>
    );
}

type Column = { label: string; cell: (row: any) => ReactNode; number?: boolean };
const NONE = <span className="text-muted-foreground">—</span>;
/** A value, a dash when there is none, or "Hidden" when this person may not see it. */
const value = (row: any, field: string, shown: ReactNode = row?.[field]) =>
    row?.[`${field}Hidden`] ? <span className="text-muted-foreground">Hidden</span> : row?.[field] === null || row?.[field] === undefined || row?.[field] === "" ? NONE : shown;
const record = (href: string, name: ReactNode) => <HoverLink href={href} target="_blank" rel="noopener" title="Opens in a new tab" className="font-medium text-primary underline-offset-4 hover:underline focus-visible:underline">{name}</HoverLink>;
const leadOf = (row: any) => (row.lead?.id ? record(`/dashboard/leads/${row.lead.id}`, row.lead.name || "Open the lead") : NONE);
const relatedTo = (row: any) => (row.opportunity?.id ? record(`/dashboard/opportunities/${row.opportunity.id}`, row.opportunity.title || "Open the opportunity") : leadOf(row));

type CaseNames = Record<"statuses" | "priorities" | "queues", Map<string, string>> & { people: Map<string, string> };

function columnsFor(list: Extract<Drill, { kind: "list" }>["list"], status: (key: unknown) => string, names: CaseNames | null): Column[] {
    const created: Column = { label: "Created", cell: (row) => formatWorkspaceDateTime(row.createdAt) };
    if (list === "leads") return [
        { label: "Name", cell: (row) => record(`/dashboard/leads/${row.id}`, row.nameHidden ? "Hidden" : row.name || "Unnamed lead") },
        { label: "Phone", cell: (row) => value(row, "phone", <PhoneText value={row.phone} />) },
        { label: "Email", cell: (row) => value(row, "email") },
        { label: "Status", cell: (row) => value(row, "status", status(row.status)) },
        { label: "Source", cell: (row) => value(row, "source") },
        { label: "Owner", cell: (row) => value(row, "ownerId", row.ownerName ?? NONE) },
        created,
    ];
    if (list === "opportunities") return [
        { label: "Opportunity", cell: (row) => record(`/dashboard/opportunities/${row.id}`, row.titleHidden ? "Hidden" : row.title || "Untitled") },
        { label: "Lead", cell: leadOf },
        { label: "Type", cell: (row) => row.opportunityType?.name ?? NONE },
        { label: "Stage", cell: (row) => value(row, "stageId", row.stage?.name ?? row.opportunityType?.stages?.find((stage: any) => stage.id === row.stageId)?.name ?? NONE) },
        { label: "Amount", number: true, cell: (row) => value(row, "amount", formatMoney(row.amount)) },
        { label: "Owner", cell: (row) => value(row, "ownerId", row.ownerName ?? NONE) },
        { label: "Expected close", cell: (row) => value(row, "expectedCloseDate", formatWorkspaceDate(row.expectedCloseDate)) },
        created,
    ];
    if (list === "activities") return [
        { label: "Type", cell: (row) => row.type?.name ?? NONE },
        { label: "Related to", cell: relatedTo },
        { label: "Outcome", cell: (row) => (row.outcomeHidden ? value(row, "outcome") : row.outcomeLabel || (row.outcome ? humanizeEnum(row.outcome) : NONE)) },
        { label: "Notes", cell: (row) => value(row, "notes", <span className="line-clamp-2 min-w-48 whitespace-normal break-words">{row.notes}</span>) },
        { label: "By", cell: (row) => value(row, "createdBy", personName(row.user, NONE)) },
        { label: "When", cell: created.cell },
    ];
    if (list === "tasks") return [
        { label: "Task", cell: (row) => record(`/dashboard/tasks?taskId=${encodeURIComponent(row.id)}`, <span className="whitespace-normal break-words">{row.title}</span>) },
        { label: "Related to", cell: relatedTo },
        { label: "Owner", cell: (row) => personName(row.owner, NONE) },
        { label: "Priority", cell: (row) => humanizeEnum(row.priority) },
        { label: "Status", cell: (row) => humanizeEnum(row.status) },
        { label: "Due", cell: (row) => (row.dueAt ? formatWorkspaceDateTime(row.dueAt) : NONE) },
    ];
    const named = (map: Map<string, string> | undefined, id: string | null) => (id ? map?.get(id) ?? (names ? "—" : "…") : NONE);
    return [
        { label: "Case", cell: (row) => record(`/dashboard/cases/${row.id}`, `#${row.caseNumber}`) },
        { label: "Subject", cell: (row) => <span className="line-clamp-2 min-w-48 whitespace-normal break-words">{row.subject}</span> },
        { label: "Status", cell: (row) => named(names?.statuses, row.statusId) },
        { label: "Priority", cell: (row) => named(names?.priorities, row.priorityId) },
        { label: "Queue", cell: (row) => named(names?.queues, row.queueId) },
        { label: "Owner", cell: (row) => named(names?.people, row.ownerId) },
        created,
    ];
}

// The records behind a figure or row, a page at a time from the same address the list page uses, so
// record access and hidden fields are the server's.
function ListDrill({ drill, title }: { drill: Extract<Drill, { kind: "list" }>; title: string }) {
    const { display } = useLeadStatuses();
    const { can } = useRecordAccess();
    const [page, setPage] = useState(1);
    const [result, setResult] = useState<{ rows: any[]; total: number; page: number } | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    const [names, setNames] = useState<CaseNames | null>(null);
    useEffect(() => {
        let live = true;
        setLoading(true);
        apiFetch<{ data: any[]; meta: { total: number } }>(`${drill.path}?${new URLSearchParams({ ...drill.params, page: String(page), limit: String(PAGE_SIZE) })}`)
            .then((data) => { if (live) { setResult({ rows: data.data ?? [], total: Number(data.meta?.total ?? 0), page }); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem(error?.message || "Try again in a moment."); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [drill, page, attempt]);
    useEffect(() => {
        if (drill.list !== "cases") return;
        let live = true;
        const map = (rows: any) => new Map<string, string>((Array.isArray(rows) ? rows : []).map((row: any) => [String(row.id), String(row.name || "Unnamed")]));
        void Promise.all([apiFetch<any>("/cases/options").catch(() => null), apiFetch<any[]>("/users").catch(() => [])]).then(([options, people]) => {
            if (live) setNames({ statuses: map(options?.statuses), priorities: map(options?.priorities), queues: map(options?.queues), people: new Map((Array.isArray(people) ? people : []).map((person: any) => [String(person.id), personName(person, "")])) });
        });
        return () => { live = false; };
    }, [drill.list]);
    const columns = useMemo(() => columnsFor(drill.list, (key) => display(key as string).label, names), [drill.list, display, names]);
    const mayExport = drill.list === "leads" || drill.list === "opportunities" || drill.list === "activities" ? can(drill.list, "export") : true;
    return (
        <section aria-label={title} className="min-w-0 space-y-3">
            <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
                <p aria-live="polite" className="text-sm text-muted-foreground">{result ? `${formatCount(result.total)} ${result.total === 1 ? "record" : "records"}` : "…"}</p>
                {mayExport && result?.total ? <QueueExportButton moduleName={drill.exportModule} filters={drill.exportFilters} totalItems={result.total} size="sm" /> : null}
            </div>
            {problem ? <ErrorState variant="inline" title="These records couldn't be loaded" description={problem} onRetry={() => setAttempt((count) => count + 1)} /> : null}
            {result ? (
                <div aria-busy={loading} className={cn("space-y-2 transition-opacity", loading && "opacity-60")}>
                    {result.rows.length ? (
                        <div className="overflow-hidden rounded-xl border bg-card">
                            <Table aria-label={title}>
                                <TableHeader><TableRow className="hover:bg-transparent">{columns.map((column) => <TableHead key={column.label} className={cn(column.number && "text-right")}>{column.label}</TableHead>)}</TableRow></TableHeader>
                                <TableBody>
                                    {result.rows.map((row) => <TableRow key={row.id}>{columns.map((column) => <TableCell key={column.label} className={cn("max-w-72 truncate align-top", column.number && "text-right tabular-nums")}>{column.cell(row)}</TableCell>)}</TableRow>)}
                                </TableBody>
                            </Table>
                        </div>
                    ) : <p className="rounded-xl border bg-card p-4 text-center text-sm text-muted-foreground">No records you can see match this figure.</p>}
                    <Pager page={page} shown={result.page} total={result.total} loading={loading} onPage={setPage} />
                </div>
            ) : problem ? null : <Loading />}
        </section>
    );
}

