"use client";

import { useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import type { ColumnDef } from "@tanstack/react-table";
import { Download, FileDown, ListFilter, Rows3, ShieldCheck } from "lucide-react";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { EXPORT_MODULE_OPTIONS, EXPORT_STATUS_WORDS, exportModuleLabel, type ExportFilterPart } from "@/lib/security-activity";
import { useUrlPaging } from "@/hooks/use-url-paging";
import { useUrlState } from "@/hooks/use-url-state";
import { PageHeader } from "@/components/layout/page-header";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ActivityTiles, PersonText, RangeNote, RangePicker, useActivityFetch, useActivityRange, usePeopleOptions } from "../activity-shared";

type Person = { id: string; name: string; email: string };
type ExportEvent = {
    id: string;
    source: "export" | "privacy" | "direct";
    at: string;
    user: Person;
    module: string;
    what: string;
    scheduled: boolean;
    support: boolean;
    format: string;
    status: string;
    rows: number | null;
    filters: ExportFilterPart[];
    approval: { needed: boolean; fields: string[]; bySchedule: boolean; decision: "approved" | "rejected" | null; by: string | null; at: string | null };
    downloads: number;
    linkDownloads: number;
    lastDownloadAt: string | null;
    fileRemovedAt: string | null;
};
type ExportPage = { data: ExportEvent[]; total: number; totalIsCapped: boolean };
type Line = { exports: number; rows: number; needingApproval: number; lastAt: string };
type Summary = {
    range: { from: string; before: string };
    totals: { exports: number; rows: number; people: number; needingApproval: number; waiting: number; downloads: number; linkDownloads: number };
    byPerson: Array<Person & Line>;
    morePeople: number;
    byModule: Array<{ module: string; what: string } & Line>;
};

const count = (value: number) => value.toLocaleString("en-IN");
const times = (value: number) => (value === 1 ? "once" : `${count(value)} times`);
// A name that filters the list below, drawn like the links in the audit log.
const LINK_BUTTON = "block max-w-full truncate rounded-sm text-left font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const filterText = (part: ExportFilterPart) => (part.date ? `${part.text} ${formatWorkspaceDate(part.date)}` : part.text);
function filtersText(event: ExportEvent) {
    return event.filters.map(filterText).join(" · ") || "No filters";
}

function approvalText(event: ExportEvent) {
    const { approval } = event;
    if (!approval.needed) return "Not needed";
    if (approval.decision === "approved") return approval.by ? `Approved by ${approval.by}` : "Approved";
    if (approval.decision === "rejected") return approval.by ? `Rejected by ${approval.by}` : "Rejected";
    if (approval.bySchedule) return "Approved with its schedule";
    return event.status === "PENDING_APPROVAL" ? "Waiting for an admin" : "Needed approval";
}

function downloadText(event: ExportEvent) {
    if (event.status === "DOWNLOADED") return "";
    if (event.downloads > 0) return `Downloaded ${times(event.downloads)}${event.linkDownloads > 0 ? ` (${count(event.linkDownloads)} by link)` : ""}`;
    return event.status === "COMPLETED" || event.status === "EXPIRED" ? "Not downloaded" : "";
}

const statusWords = (status: string) => EXPORT_STATUS_WORDS[status] ?? { label: "Unknown", tone: "neutral" as const };

// Settings > Security & compliance > Export activity. Read-only: who took data out, what, how much,
// whether it needed approval and whether the file was downloaded. Facts about exports, never the data.
export default function ExportActivityPage() {
    const range = useActivityRange();
    const [person, setPerson] = useUrlState<string>("person", "");
    const [what, setWhat] = useUrlState<string>("what", "");
    const { paging, ready, firstPage, changePaging } = useUrlPaging();
    const people = usePeopleOptions(person);
    const [selected, setSelected] = useState<ExportEvent | null>(null);

    const summary = useActivityFetch<Summary>(ready && range.query ? `/settings/security/export-activity/summary?${range.query}` : null);
    const listQuery = useMemo(() => {
        if (!ready || !range.query) return null;
        const params = new URLSearchParams(range.query);
        if (person) params.set("person", person);
        if (what) params.set("what", what);
        params.set("page", String(paging.page + 1));
        params.set("limit", String(paging.pageSize));
        return `/settings/security/export-activity?${params.toString()}`;
    }, [ready, range.query, person, what, paging.page, paging.pageSize]);
    const list = useActivityFetch<ExportPage>(listQuery);

    const change = (apply: () => void) => { apply(); firstPage(); };
    const clear = () => change(() => { setPerson(""); setWhat(""); });
    const chips: FilterChip[] = [
        ...(person ? [{ id: "person", label: `Person: ${people.find((option) => option.value === person)?.label ?? person}`, onRemove: () => change(() => setPerson("")) }] : []),
        ...(what ? [{ id: "what", label: `What: ${exportModuleLabel(what)}`, onRemove: () => change(() => setWhat("")) }] : []),
    ];
    const totals = summary.data?.totals;

    const columns = useMemo<ColumnDef<ExportEvent, any>[]>(() => [
        { id: "when", header: "When", size: 175, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(row.original.at)}</span> },
        { id: "who", header: "Who", size: 150, cell: ({ row }) => <PersonText name={row.original.user.name} /> },
        {
            id: "what", header: "What", size: 180, cell: ({ row }) => (
                <span className="flex min-w-0 items-center gap-1.5" title={row.original.what}>
                    <span className="min-w-0 truncate">{row.original.what}</span>
                    {row.original.scheduled ? <Badge tone="info">Scheduled</Badge> : null}
                </span>
            ),
        },
        { id: "filters", header: "Details", size: 190, cell: ({ row }) => { const text = filtersText(row.original); return <span className="block truncate text-muted-foreground" title={text}>{text}</span>; } },
        { id: "rows", header: "Rows", size: 70, cell: ({ row }) => <span className="tabular-nums">{row.original.rows === null ? "—" : count(row.original.rows)}</span> },
        { id: "approval", header: "Approval", size: 125, cell: ({ row }) => { const text = approvalText(row.original); return <span className="block truncate" title={text}>{text}</span>; } },
        {
            id: "file", header: "File", size: 200, cell: ({ row }) => {
                const words = statusWords(row.original.status);
                const downloaded = downloadText(row.original);
                return (
                    <span className="flex min-w-0 items-center gap-1.5" title={[words.label, downloaded].filter(Boolean).join(" · ")}>
                        <Badge tone={words.tone}>{words.label}</Badge>
                        {downloaded ? <span className="min-w-0 truncate text-muted-foreground">{downloaded}</span> : null}
                    </span>
                );
            },
        },
    ], []);

    return (
        <div className="min-w-0 space-y-4">
            <PageHeader
                title="Export activity"
                description="Who took data out of this workspace: every export, and every file downloaded."
                actions={<RangePicker range={range} />}
            />
            <RangeNote range={range} usedFrom={summary.data?.range.from} />
            {summary.failed ? <ErrorState variant="inline" description="The figures couldn't be loaded." onRetry={summary.retry} /> : null}

            <ActivityTiles loading={!summary.data} tiles={[
                { title: "Exports and downloads", value: totals?.exports ?? 0, icon: <FileDown /> },
                { title: "Rows exported", value: totals?.rows ?? 0, icon: <Rows3 /> },
                { title: "Needed approval", value: totals ? (totals.waiting ? `${count(totals.needingApproval)} (${count(totals.waiting)} waiting)` : totals.needingApproval) : 0, icon: <ShieldCheck /> },
                { title: "Export files downloaded", value: totals ? (totals.linkDownloads ? `${count(totals.downloads)} (${count(totals.linkDownloads)} by link)` : totals.downloads) : 0, icon: <Download /> },
            ]} />
            <p className="text-xs text-muted-foreground">
                An export waits for an admin when it holds a field listed in <HoverLink href="/dashboard/settings/security/export-rules" className="rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Export rules</HoverLink>.
            </p>

            <div className="grid min-w-0 gap-4 xl:grid-cols-2">
                <section aria-labelledby="exports-by-person" className="min-w-0 space-y-2">
                    <h2 id="exports-by-person" className="text-sm font-semibold">By person</h2>
                    {!summary.data ? <div role="status"><span className="sr-only">Loading</span><Skeleton className="h-[188px] w-full rounded-xl" /></div> : summary.data.byPerson.length ? (
                        <>
                            <div className="overflow-hidden rounded-xl border bg-card">
                                <Table exportName="Exports by person" data-phone-cards>
                                    <TableHeader>
                                        <TableRow><TableHead>Person</TableHead><TableHead className="text-right">Exports</TableHead><TableHead className="text-right">Rows</TableHead><TableHead className="text-right">Needed approval</TableHead><TableHead>Last export</TableHead></TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {summary.data.byPerson.map((entry) => (
                                            <TableRow key={entry.id || entry.name}>
                                                <TableCell className="max-w-56" data-export={entry.email ? `${entry.name} (${entry.email})` : entry.name}>
                                                    {entry.id ? <button type="button" className={LINK_BUTTON} title={`Show ${entry.name} in the list`} onClick={() => change(() => setPerson(entry.id))}>{entry.name}</button> : entry.name}
                                                </TableCell>
                                                <TableCell className="text-right tabular-nums">{count(entry.exports)}</TableCell>
                                                <TableCell className="text-right tabular-nums">{count(entry.rows)}</TableCell>
                                                <TableCell className="text-right tabular-nums">{count(entry.needingApproval)}</TableCell>
                                                <TableCell className="whitespace-nowrap text-muted-foreground" title={formatWorkspaceDateTime(entry.lastAt)}>{formatWorkspaceDate(entry.lastAt)}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                            {summary.data.morePeople > 0 ? <p className="text-xs text-muted-foreground">And {count(summary.data.morePeople)} more {summary.data.morePeople === 1 ? "person" : "people"} with fewer exports. Use the Person filter to see them.</p> : null}
                        </>
                    ) : <EmptyState variant="inline" title="No exports in these dates" />}
                </section>
                <section aria-labelledby="exports-by-what" className="min-w-0 space-y-2">
                    <h2 id="exports-by-what" className="text-sm font-semibold">By what was exported</h2>
                    {!summary.data ? <div role="status"><span className="sr-only">Loading</span><Skeleton className="h-[188px] w-full rounded-xl" /></div> : summary.data.byModule.length ? (
                        <div className="overflow-hidden rounded-xl border bg-card">
                            <Table exportName="Exports by what was exported" data-phone-cards>
                                <TableHeader>
                                    <TableRow><TableHead>What</TableHead><TableHead className="text-right">Exports</TableHead><TableHead className="text-right">Rows</TableHead><TableHead className="text-right">Needed approval</TableHead><TableHead>Last export</TableHead></TableRow>
                                </TableHeader>
                                <TableBody>
                                    {summary.data.byModule.map((entry) => (
                                        <TableRow key={entry.module}>
                                            <TableCell className="max-w-56" data-export={entry.what}>
                                                <button type="button" className={LINK_BUTTON} title={`Show ${entry.what} in the list`} onClick={() => change(() => setWhat(entry.module))}>{entry.what}</button>
                                            </TableCell>
                                            <TableCell className="text-right tabular-nums">{count(entry.exports)}</TableCell>
                                            <TableCell className="text-right tabular-nums">{count(entry.rows)}</TableCell>
                                            <TableCell className="text-right tabular-nums">{count(entry.needingApproval)}</TableCell>
                                            <TableCell className="whitespace-nowrap text-muted-foreground" title={formatWorkspaceDateTime(entry.lastAt)}>{formatWorkspaceDate(entry.lastAt)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    ) : <EmptyState variant="inline" title="No exports in these dates" />}
                </section>
            </div>

            <div className="space-y-2">
                <DataTable
                    columns={columns}
                    data={list.data?.data ?? []}
                    getRowId={(event) => event.id}
                    loading={list.loading}
                    error={list.failed ? "We couldn't load the list." : null}
                    onRetry={list.retry}
                    onRowClick={setSelected}
                    manualPagination
                    totalItems={list.data?.total ?? 0}
                    pageIndex={paging.page}
                    pageSize={paging.pageSize}
                    pageSizeOptions={[25, 50, 100]}
                    onPaginationChange={changePaging}
                    storageKey="export-activity"
                    fixedLayout
                    exportName="Export activity"
                    toolbarActions={
                        <ListToolbar
                            chips={chips}
                            onClearAll={clear}
                            actions={
                                <Popover>
                                    <PopoverTrigger asChild>
                                        <Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button>
                                    </PopoverTrigger>
                                    <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-3">
                                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                            <div className="space-y-1"><Label htmlFor="export-filter-person">Person</Label><OptionSelect id="export-filter-person" emptyLabel="Anyone" value={person} onValueChange={(next) => change(() => setPerson(next))} options={people} /></div>
                                            <div className="space-y-1"><Label htmlFor="export-filter-what">What</Label><OptionSelect id="export-filter-what" emptyLabel="Anything" value={what} onValueChange={(next) => change(() => setWhat(next))} options={EXPORT_MODULE_OPTIONS} /></div>
                                        </div>
                                    </PopoverContent>
                                </Popover>
                            }
                        />
                    }
                    mobileCard={(event) => (
                        <span className="block space-y-1 text-sm">
                            <span className="flex flex-wrap items-center gap-2"><span className="min-w-0 break-words font-medium">{event.user.name}</span><Badge tone={statusWords(event.status).tone}>{statusWords(event.status).label}</Badge></span>
                            <span className="block break-words">{event.what}{event.scheduled ? " (scheduled)" : ""}{event.rows === null ? "" : ` · ${count(event.rows)} ${event.rows === 1 ? "row" : "rows"}`}</span>
                            <span className="block break-words text-xs text-muted-foreground">{formatWorkspaceDateTime(event.at)} · Approval: {approvalText(event).toLowerCase()}{downloadText(event) ? ` · ${downloadText(event)}` : ""}</span>
                        </span>
                    )}
                    emptyState={chips.length ? {
                        title: "No exports match", description: "Try another person or kind of export, or other dates.", kind: "no-match",
                        action: <Button variant="outline" onClick={clear}>Clear filters</Button>,
                    } : { title: "No exports in these dates", description: "Every export and every file downloaded shows here.", icon: <FileDown /> }}
                />
                {list.data?.totalIsCapped && !list.loading ? <p className="text-sm text-muted-foreground">Showing the newest {count(list.data.total)} exports. Choose fewer days to see older ones.</p> : null}
            </div>
            {selected ? <ExportDetails event={selected} onClose={() => setSelected(null)} /> : null}
        </div>
    );
}

// Everything recorded about one export. Read-only.
function ExportDetails({ event, onClose }: { event: ExportEvent; onClose: () => void }) {
    const { approval } = event;
    const words = statusWords(event.status);
    return (
        <StandardDialog
            open
            onClose={onClose}
            title={`${event.what} export`}
            subtitle={`${event.user.name} · ${formatWorkspaceDateTime(event.at)}`}
            icon={<FileDown className="size-4" />}
            maxWidth="sm"
            actions={<Button variant="outline" onClick={onClose}>Close</Button>}
        >
            <DescriptionList items={[
                { label: "Who", value: <>{event.user.name}{event.user.email ? <span className="text-muted-foreground"> {event.user.email}</span> : null}{event.support ? <span className="block text-muted-foreground">Asked for by support staff signed in as this person</span> : null}</> },
                { label: "What", value: `${event.what}${event.scheduled ? " (the file of a scheduled report)" : ""}` },
                { label: "Details", value: event.filters.length ? <ul className="space-y-0.5">{event.filters.map((part, index) => <li key={index}>{filterText(part)}</li>)}</ul> : "No filters" },
                { label: "Rows", value: event.rows === null ? null : count(event.rows) },
                { label: "File type", value: event.format },
                { label: "Status", value: `${words.label}${event.fileRemovedAt ? ` on ${formatWorkspaceDate(event.fileRemovedAt)}` : ""}` },
                { label: "Approval", value: <>{approvalText(event)}{approval.at ? <span className="text-muted-foreground"> · {formatWorkspaceDateTime(approval.at)}</span> : null}{approval.fields.length ? <span className="block text-muted-foreground">Fields that need approval: {approval.fields.join(", ")}</span> : null}</> },
                { label: "Downloads", value: event.downloads > 0
                    ? <>{times(event.downloads).replace(/^o/, "O")}{event.lastDownloadAt ? <span className="text-muted-foreground"> · last {formatWorkspaceDateTime(event.lastDownloadAt)}</span> : null}{event.linkDownloads > 0 ? <span className="block text-muted-foreground">{count(event.linkDownloads)} through a link that needs no sign-in</span> : null}</>
                    : event.status === "COMPLETED" || event.status === "EXPIRED" ? "Not downloaded" : null },
            ]} />
        </StandardDialog>
    );
}
