"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowDownLeft, ArrowUpRight, ListFilter, MessagesSquare } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow } from "@/components/common/lazy-window";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { useAbortableRequest, isAbortError } from "@/hooks/use-abortable-request";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatReportDay } from "@/lib/report-format";
import { tableExportRequest } from "@/lib/table-export-keys";
import { chatRecordHref } from "@/lib/whatsapp/chat-types";
import { DIRECTIONS, LOG_COUNT_LIMIT, LOG_PAGE_SIZES, SOURCE_KEYS, SOURCES, STATUS_GROUP_KEYS, STATUS_GROUPS, type LogOption, type LogOptions, type LogPage, type LogRow } from "@/lib/whatsapp/reports";

// Communications › WhatsApp log (owner decision W17, 25 Dec 2026): every WhatsApp message in and out,
// newest first, a page at a time from the server. The server decides which messages a person sees (the
// chats they may open) and never sends a hidden number. Opening a row shows each step's time.

const LogDetailDialog = lazyWindow(() => import("@/components/whatsapp/log/log-detail").then((loaded) => loaded.LogDetailDialog));

const TITLE = "WhatsApp log";
const DESCRIPTION = "Every WhatsApp message sent and received, with how far each one got.";
const FILTERS = ["from", "to", "number", "account", "direction", "status", "template", "source", "sender", "team", "lead"] as const;
type FilterName = (typeof FILTERS)[number];
const count = (value: number) => value.toLocaleString("en-IN");

export function WhatsAppLog() {
    const [options, setOptions] = useState<LogOptions | null>(null);
    const [failure, setFailure] = useState<{ message: string; refused: boolean } | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let stale = false;
        apiFetch<LogOptions>("/communications/whatsapp/log/options").then(
            (next) => { if (!stale) { setOptions(next); setFailure(null); } },
            (error) => { if (!stale) setFailure({ message: error?.message || "The log couldn't be loaded.", refused: error?.status === 403 }); });
        return () => { stale = true; };
    }, [attempt]);

    if (options) return <Log options={options} />;
    return (
        <div className="min-w-0">
            <PageHeader title={TITLE} description={DESCRIPTION} />
            {failure?.refused ? <ErrorState kind="permission" title="The WhatsApp log isn't available to you" description={failure.message} />
                : failure ? <ErrorState title="The log couldn't be loaded" description={failure.message} onRetry={() => { setFailure(null); setAttempt((current) => current + 1); }} />
                : <div role="status" className="space-y-3"><span className="sr-only">Loading the log</span><Skeleton className="h-8 w-full max-w-xl" /><Skeleton className="h-[420px] w-full rounded-xl" /></div>}
        </div>
    );
}

function Log({ options }: { options: LogOptions }) {
    // Every filter lives in the address, so a link opens the same list and Back returns to it.
    const from = useUrlState<string>("from", ""), to = useUrlState<string>("to", ""), number = useUrlState<string>("number", ""), account = useUrlState<string>("account", "");
    const direction = useUrlState<string>("direction", ""), status = useUrlState<string>("status", ""), template = useUrlState<string>("template", ""), source = useUrlState<string>("source", "");
    const sender = useUrlState<string>("sender", ""), team = useUrlState<string>("team", ""), lead = useUrlState<string>("lead", "");
    const [search, setSearch] = useUrlState<string>("q", "");
    const state: Record<FilterName, readonly [string, (value: string) => void]> = { from, to, number, account, direction, status, template, source, sender, team, lead };
    const values = FILTERS.map((name) => state[name][0]).join("\u0001");
    const [ready, setReady] = useState(false);
    useEffect(() => { setReady(true); }, []);

    // What the list is asked for, without the page: also what an export of "everything matching" gets.
    const filterParams = useMemo(() => {
        const params = new URLSearchParams();
        const given = values.split("\u0001");
        FILTERS.forEach((name, index) => { if (given[index]) params.set(name, given[index]); });
        if (search) params.set("search", search);
        return params;
    }, [values, search]);
    const question = filterParams.toString();

    // Pages are walked in order: each page says where the next one starts, so a message that arrives
    // meanwhile never repeats a row or hides one.
    const [pageSize, setPageSize] = useState<number>(LOG_PAGE_SIZES[0]);
    const [walk, setWalk] = useState<{ question: string; cursors: Array<string | null>; index: number }>({ question, cursors: [null], index: 0 });
    const current = walk.question === question ? walk : { question, cursors: [null], index: 0 };
    const cursor = current.cursors[current.index] ?? null;
    const [page, setPage] = useState<LogPage | null>(null);
    const [total, setTotal] = useState<{ question: string; count: number; capped: boolean } | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const nextSignal = useAbortableRequest();
    useEffect(() => {
        if (!ready) return;
        const signal = nextSignal();
        setLoading(true);
        setFailed(false);
        const params = new URLSearchParams(question);
        params.set("limit", String(pageSize));
        if (cursor) params.set("after", cursor);
        apiFetch<LogPage>(`/communications/whatsapp/log?${params}`, { signal })
            .then((answer) => {
                if (signal.aborted) return;
                setPage(answer);
                // Only the first page is counted.
                if (!cursor) setTotal({ question, count: answer.total, capped: answer.totalIsCapped });
                setLoading(false);
            })
            .catch((error) => { if (!signal.aborted && !isAbortError(error)) { setFailed(true); setLoading(false); } });
    }, [ready, question, pageSize, cursor, attempt, nextSignal]);

    const changePage = useCallback((next: { pageIndex: number; pageSize: number }) => {
        if (next.pageSize !== pageSize) { setPageSize(next.pageSize); setWalk({ question, cursors: [null], index: 0 }); return; }
        if (next.pageIndex === current.index + 1 && page?.next) setWalk({ question, cursors: [...current.cursors.slice(0, current.index + 1), page.next], index: current.index + 1 });
        else if (next.pageIndex < current.index) setWalk({ question, cursors: current.cursors, index: Math.max(0, next.pageIndex) });
    }, [current, page, pageSize, question]);

    const name = (list: LogOption[], id: string, fallback: string) => list.find((option) => option.id === id)?.name ?? fallback;
    const chip = (key: FilterName, label: string): FilterChip[] => (state[key][0] ? [{ id: key, label, onRemove: () => state[key][1]("") }] : []);
    const chips: FilterChip[] = [
        ...chip("from", `From ${formatReportDay(from[0])}`), ...chip("to", `To ${formatReportDay(to[0])}`),
        ...chip("direction", DIRECTIONS[direction[0] as keyof typeof DIRECTIONS] ?? "Direction"),
        ...chip("status", `Status: ${STATUS_GROUPS[status[0] as keyof typeof STATUS_GROUPS]?.label ?? "chosen"}`),
        ...chip("number", `Our number: ${name(options.numbers, number[0], "chosen")}`), ...chip("account", `Account: ${name(options.accounts, account[0], "chosen")}`),
        ...chip("template", `Template: ${name(options.templates, template[0], "chosen")}`), ...chip("source", `Source: ${SOURCES[source[0] as keyof typeof SOURCES] ?? "chosen"}`),
        ...chip("sender", `Sent by: ${name(options.people, sender[0], "the chosen person")}`), ...chip("team", `Team: ${name(options.teams, team[0], "chosen")}`),
        ...chip("lead", "One lead's messages"),
    ];
    const clear = () => { for (const key of FILTERS) if (state[key][0]) state[key][1](""); if (search) setSearch(""); };
    const narrowed = chips.length > 0 || !!search;
    const [opened, setOpened] = useState<string | null>(null);

    // How far a message got is what people open the log for: it stays in sight at laptop width, and our own number, the same on most rows, comes last.
    const columns = useMemo<ColumnDef<LogRow, any>[]>(() => [
        { id: "at", header: "Time", size: 175, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(row.original.at)}</span> },
        {
            id: "direction", header: "Direction", size: 105, cell: ({ row }) => (
                <span className="flex items-center gap-1.5 whitespace-nowrap">
                    {row.original.direction === "IN" ? <ArrowDownLeft aria-hidden className="size-4 text-muted-foreground" /> : <ArrowUpRight aria-hidden className="size-4 text-muted-foreground" />}
                    {DIRECTIONS[row.original.direction]}
                </span>
            ),
        },
        {
            id: "who", header: "Lead or number", size: 210, cell: ({ row }) => {
                const { who } = row.original;
                const record = chatRecordHref(who);
                const second = who.phone && who.phone !== who.name ? who.phone : who.phoneHidden ? "Number hidden" : "";
                return (
                    <span className="flex min-w-0 items-baseline gap-1.5" title={[who.name, second].filter(Boolean).join(" · ")}>
                        {record
                            ? <HoverLink href={record} onClick={(event) => event.stopPropagation()} className="min-w-0 truncate rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{who.name}</HoverLink>
                            : <span className="min-w-0 truncate font-medium">{who.name}</span>}
                        {second ? <span className="shrink-0 text-xs text-muted-foreground">{second}</span> : null}
                    </span>
                );
            },
        },
        { id: "line", header: "Message", size: 240, cell: ({ row }) => <span className="block truncate" title={row.original.line ?? undefined}>{row.original.line ?? "—"}</span> },
        { id: "status", header: "Status", size: 120, cell: ({ row }) => <Badge tone={STATUS_GROUPS[row.original.status].tone}>{row.original.statusText}</Badge> },
        { id: "source", header: "Source", size: 150, cell: ({ row }) => <span className="block truncate text-muted-foreground" title={row.original.sourceText}>{row.original.sourceText}</span> },
        { id: "sender", header: "Sent by", size: 125, cell: ({ row }) => <span className="block truncate" title={row.original.sender ?? undefined}>{row.original.sender ?? "—"}</span> },
        { id: "number", header: "Our number", size: 145, cell: ({ row }) => <span className="block truncate" title={[row.original.number.phone, row.original.number.name].filter(Boolean).join(" · ")}>{row.original.number.phone}</span> },
    ], []);

    const rows = page?.rows ?? [];
    const known = total?.question === question ? total : null;
    const filterBox = (id: FilterName, label: string, emptyLabel: string, list: Array<{ value: string; label: string }>) => (
        <div className="space-y-1"><Label htmlFor={`log-filter-${id}`}>{label}</Label><OptionSelect id={`log-filter-${id}`} emptyLabel={emptyLabel} value={state[id][0]} onValueChange={state[id][1]} options={list} /></div>
    );
    const asOptions = (list: LogOption[], chosen: string) => [...(chosen && !list.some((option) => option.id === chosen) ? [{ value: chosen, label: "No longer in the list" }] : []), ...list.map((option) => ({ value: option.id, label: option.name }))];

    return (
        <div className="min-w-0 space-y-3">
            <PageHeader
                title={TITLE}
                description={DESCRIPTION}
                primaryAction={options.canExport ? (
                    <QueueExportButton moduleName="REPORTS" filters={tableExportRequest("WHATSAPP_MESSAGES", filterParams)} currentPageIds={rows.map((row) => row.id)} totalItems={known && !known.capped ? known.count : undefined}
                        summary="The messages matching these filters, with each one's status and times." disabled={!rows.length} />
                ) : undefined}
            />
            <DataTable
                columns={columns}
                data={rows}
                getRowId={(row) => row.id}
                loading={loading}
                error={failed ? "We couldn't load the log." : null}
                onRetry={() => setAttempt((value) => value + 1)}
                onRowClick={(row) => setOpened(row.id)}
                manualPagination
                // The pager only needs to know whether there is a next page: the count is the first page's, capped.
                totalItems={known ? Math.max(known.count, current.index * pageSize + rows.length + (page?.next ? 1 : 0)) : rows.length}
                pageIndex={current.index}
                pageSize={pageSize}
                pageSizeOptions={[...LOG_PAGE_SIZES]}
                onPaginationChange={changePage}
                storageKey="whatsapp-log"
                fixedLayout
                toolbarActions={
                    <ListToolbar
                        search={{ value: search, onChange: setSearch, placeholder: "Search by lead name or number", label: "Search the log", wide: true }}
                        chips={chips}
                        onClearAll={clear}
                        actions={
                            <Popover>
                                <PopoverTrigger asChild>
                                    <Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button>
                                </PopoverTrigger>
                                <PopoverContent align="end" className="w-[min(34rem,calc(100vw-2rem))] p-3">
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        <div className="space-y-1"><Label htmlFor="log-filter-from">From</Label><Input id="log-filter-from" type="date" value={from[0]} max={to[0] || undefined} onChange={(event) => from[1](event.target.value)} /></div>
                                        <div className="space-y-1"><Label htmlFor="log-filter-to">To</Label><Input id="log-filter-to" type="date" value={to[0]} min={from[0] || undefined} onChange={(event) => to[1](event.target.value)} /></div>
                                        {filterBox("direction", "Direction", "Sent and received", Object.entries(DIRECTIONS).map(([value, label]) => ({ value, label })))}
                                        {filterBox("status", "Status", "Any status", STATUS_GROUP_KEYS.map((key) => ({ value: key, label: STATUS_GROUPS[key].label })))}
                                        {options.numbers.length > 1 || number[0] ? filterBox("number", "Our number", "All our numbers", asOptions(options.numbers, number[0])) : null}
                                        {options.accounts.length > 1 || account[0] ? filterBox("account", "Account", "All accounts", asOptions(options.accounts, account[0])) : null}
                                        {options.templates.length || template[0] ? filterBox("template", "Template", "Any message", asOptions(options.templates, template[0])) : null}
                                        {filterBox("source", "Source", "Any source", SOURCE_KEYS.map((key) => ({ value: key, label: SOURCES[key] })))}
                                        {options.people.length > 1 || sender[0] ? filterBox("sender", "Sent by", "Anyone", asOptions(options.people, sender[0])) : null}
                                        {options.teams.length || team[0] ? filterBox("team", "Team", "All teams", asOptions(options.teams, team[0])) : null}
                                    </div>
                                </PopoverContent>
                            </Popover>
                        }
                    />
                }
                mobileCard={(row) => (
                    <span className="block space-y-1 text-sm">
                        <span className="flex flex-wrap items-center gap-2"><span className="min-w-0 break-words font-medium">{row.who.name}</span><Badge tone={STATUS_GROUPS[row.status].tone}>{row.statusText}</Badge></span>
                        {row.line ? <span className="block break-words">{row.line}</span> : null}
                        <span className="block break-words text-xs text-muted-foreground">{DIRECTIONS[row.direction]} · {formatWorkspaceDateTime(row.at)} · {row.sender ?? row.sourceText}</span>
                    </span>
                )}
                emptyState={narrowed ? {
                    title: "No messages match", description: "Try other dates or fewer filters.", kind: "no-match",
                    action: <Button variant="outline" onClick={clear}>Clear filters</Button>,
                } : { title: "No WhatsApp messages yet", description: "Every message sent and received shows here.", icon: <MessagesSquare /> }}
            />
            {known?.capped && !loading ? <p className="text-sm text-muted-foreground">More than {count(LOG_COUNT_LIMIT)} messages match, so the count stops there. Choose dates or filters to narrow them.</p> : null}
            {opened ? <LogDetailDialog id={opened} onClose={() => setOpened(null)} onOnlyLead={(leadId) => { lead[1](leadId); setOpened(null); }} /> : null}
        </div>
    );
}
