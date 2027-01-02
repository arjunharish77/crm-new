"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter, useSearchParams } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { Flag, Hand, ListChecks, Lock, SlidersHorizontal, StickyNote, TicketCheck, UserCog, UserMinus, UserPlus } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { PageTabs } from "@/components/common/page-tabs";
import { SelectionBar } from "@/components/common/selection-bar";
import { PageSkeleton } from "@/components/common/skeletons";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { BulkTicketWindow, type BulkTicketKind } from "@/components/internal-tickets/bulk-ticket-window";
import { RaiseTicketButton } from "@/components/internal-tickets/raise-ticket-button";
import { ticketApi, type TicketFailure } from "@/components/internal-tickets/ticket-api";
import { DueLabel, PriorityBadge, StatusBadge } from "@/components/internal-tickets/ticket-badges";
import { useTicketAccess, useTicketSummary } from "@/components/internal-tickets/ticket-summary-provider";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DataTable } from "@/components/ui/data-table";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { useRowTicks } from "@/hooks/use-row-ticks";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { PRIORITY_LABELS, TICKET_PRIORITIES, type TicketPriority } from "@/lib/internal-tickets/category";
import { NO_TICKET_FILTERS, parseTicketListUrl, TICKET_PAGE_SIZES, ticketListNarrowed, ticketListRequest, ticketListSearch, type TicketListUrl } from "@/lib/internal-tickets/list-url";
import { LINK_TYPE_LABELS, STATUS_LABELS, TAB_LABELS, TICKET_STATUSES, TICKET_TABS, ticketPath, type TicketList, type TicketListItem, type TicketStatus, type TicketTab } from "@/lib/internal-tickets/types";
import type { TicketFilterChoices } from "@/lib/server/internal-tickets/list";
import { storageGet, storageSet } from "@/lib/storage";
import { tableExportRequest } from "@/lib/table-export-keys";
import { useAuth } from "@/providers/auth-provider";

const ALL = "__all__";
const NO_ROWS: TicketListItem[] = [];
const LAST_TAB = "internal-tickets-tab";

const EMPTY: Record<TicketTab, { title: string; description: string }> = {
    raised: { title: "You have no open tickets", description: "Raise one when you need something from a colleague or another team." },
    assigned: { title: "Nothing is assigned to you", description: "Tickets you handle show here." },
    approvals: { title: "Nothing to approve", description: "Tickets that wait for your yes show here." },
    team: { title: "Your team has no open tickets", description: "Tickets that you and your colleagues in a team share show here." },
    following: { title: "You don't follow any tickets", description: "Follow a ticket to get its alerts without handling it." },
    all: { title: "No open tickets", description: "Every ticket you can open shows here." },
};

// The address holds the tab, search, filters, order and page; useSearchParams needs a Suspense boundary.
export default function InternalTicketsPage() {
    return <Suspense fallback={<PageSkeleton />}><Tickets /></Suspense>;
}

function Tickets() {
    const router = useRouter();
    const { open } = useTicketAccess();
    const { summary, refresh } = useTicketSummary();
    const query = useSearchParams().toString();
    const state = useMemo(() => parseTicketListUrl(query), [query]);
    const change = useCallback((patch: Partial<TicketListUrl>) => window.history.replaceState(null, "", `${window.location.pathname}${ticketListSearch(window.location.search, patch)}`), []);
    // Without a tab in the address: the one this person used last. The first time, what they have to work on, if anything.
    const [lastTab, setLastTab] = useState<TicketTab | null>(null);
    useEffect(() => { const saved = storageGet(LAST_TAB) as TicketTab | null; if (saved && TICKET_TABS.includes(saved)) setLastTab(saved); }, []);
    const assigned = summary?.tabs.assigned;
    useEffect(() => {
        if (lastTab) return;
        // The numbers are on their way; without them it opens all the same.
        const wait = setTimeout(() => setLastTab(assigned ? "assigned" : "raised"), assigned === undefined ? 1500 : 0);
        return () => clearTimeout(wait);
    }, [lastTab, assigned]);
    const tab = state.tab ?? lastTab;
    const chooseTab = (next: TicketTab) => { storageSet(LAST_TAB, next); setLastTab(next); change({ tab: next }); };

    const [list, setList] = useState<TicketList | null>(null);
    const [loading, setLoading] = useState(true);
    const [failure, setFailure] = useState<{ message: string; refused: boolean } | null>(null);
    const [choices, setChoices] = useState<TicketFilterChoices | null>(null);
    const request = useRef(0);
    const load = useCallback(async (quiet = false) => {
        if (!tab) return;
        const mine = ++request.current;
        if (!quiet) setLoading(true);
        try {
            const next = await ticketApi.list(ticketListRequest(state, tab));
            if (mine !== request.current) return;
            // A page past the end (tickets moved on, or an old link): show the last one there is.
            if (!next.items.length && next.total > 0 && state.page > 0) { change({ page: Math.max(0, Math.ceil(next.total / state.size) - 1) }); return; }
            setList(next);
            setFailure(null);
        } catch (error) {
            if (mine === request.current && !quiet) setFailure({ message: "The tickets couldn't be loaded.", refused: (error as TicketFailure).status === 403 });
        } finally {
            if (mine === request.current) setLoading(false);
        }
    }, [state, tab, change]);
    useEffect(() => { if (open) void load(); }, [open, load]);
    useChatSignal(summary?.refs.list ?? null, () => { void load(true); refresh(); });
    const loadChoices = useCallback(() => { apiFetch<TicketFilterChoices>("/internal-tickets/choices").then(setChoices, () => undefined); }, []);
    useEffect(() => { if (open) loadChoices(); }, [open, loadChoices]);

    const { user } = useAuth();
    const rows = list?.items ?? NO_ROWS;
    const listRequest = useMemo(() => ticketListRequest(state, tab ?? "all"), [state, tab]);
    const ticks = useRowTicks({ rows, total: list?.total ?? 0, listPath: "/internal-tickets", request: listRequest });
    const [bulk, setBulk] = useState<BulkTicketKind | null>(null);
    // The side this person is on in each ticket they have seen here: a ticked one may be on another page by now.
    const [sides, setSides] = useState<Record<string, { team: boolean; raiser: boolean }>>({});
    useEffect(() => setSides((seen) => ({ ...seen, ...Object.fromEntries(rows.map((ticket) => [ticket.id, { team: ticket.handling, raiser: !!user && (ticket.raiser?.id === user.id || ticket.raisedFor?.id === user.id) }])) })), [rows, user]);

    const columns = useMemo<ColumnDef<TicketListItem, unknown>[]>(() => [
        {
            id: "number", header: "Ticket", size: 330, enableSorting: true,
            cell: ({ row: { original: ticket } }) => (
                <span className="flex min-w-0 items-center gap-1.5">
                    {ticket.unread ? <span className="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="Something new" title="Something new" /> : null}
                    <HoverLink href={ticketPath(ticket.id)} onClick={(event) => event.stopPropagation()} className={ticket.unread ? "min-w-0 truncate font-semibold hover:underline" : "min-w-0 truncate font-medium hover:underline"}><span className="text-muted-foreground">{ticket.code}</span> {ticket.subject}</HoverLink>
                    {ticket.visibility === "PRIVATE" ? <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private" /> : null}
                </span>
            ),
        },
        { id: "status", header: "Status", size: 170, enableSorting: true, cell: ({ row }) => <StatusBadge status={row.original.status} /> },
        { id: "priority", header: "Priority", size: 90, enableSorting: true, cell: ({ row }) => <PriorityBadge priority={row.original.priority} /> },
        { id: "handler", header: "Handled by", size: 150, cell: ({ row }) => <span className="block truncate text-sm">{row.original.handler?.name ?? <span className="text-muted-foreground">{row.original.team ?? "Nobody yet"}</span>}</span> },
        { id: "solveDueAt", header: "Solve by", size: 215, enableSorting: true, cell: ({ row }) => <DueLabel dueAt={row.original.solveDueAt} late={row.original.late} /> },
        { id: "category", header: "Category", size: 150, cell: ({ row }) => <span className="block truncate text-sm text-muted-foreground">{row.original.category.name}</span> },
        { id: "raiser", header: "Raised by", size: 150, cell: ({ row: { original: ticket } }) => <span className="block truncate text-sm">{ticket.raiser?.name ?? "Someone who left"}{ticket.raisedFor ? <span className="text-muted-foreground"> for {ticket.raisedFor.name}</span> : null}</span> },
        { id: "link", header: "About", size: 170, cell: ({ row: { original: { link } } }) => (link ? <span className="block truncate text-sm text-muted-foreground">{LINK_TYPE_LABELS[link.type]}{link.label ? `: ${link.label}` : ""}</span> : null) },
        { id: "lastActivityAt", header: "Last change", size: 130, enableSorting: true, cell: ({ row }) => <span className="text-sm text-muted-foreground" title={formatWorkspaceDateTime(row.original.lastActivityAt)}>{formatWorkspaceRelativeTime(row.original.lastActivityAt)}</span> },
        { id: "createdAt", header: "Raised on", size: 175, enableSorting: true, cell: ({ row }) => <span className="text-sm text-muted-foreground">{formatWorkspaceDateTime(row.original.createdAt)}</span> },
    ], []);

    if (!open) return <EmptyState icon={<TicketCheck className="size-10 text-muted-foreground opacity-50" />} title="Internal tickets isn't open to you" description="It's switched off for this workspace, or your role doesn't include it. Ask an admin." />;
    if (failure?.refused) return <ErrorState kind="permission" title="You don't have access to internal tickets" description="Ask an admin if you need them." />;
    if (!tab) return <PageSkeleton />;

    const category = choices?.categories.find((item) => item.id === state.categoryId);
    const nameOf = (people: Array<{ id: string; name: string }> | undefined, id: string) => (id === "me" ? "me" : id === "none" ? "nobody yet" : people?.find((person) => person.id === id)?.name ?? "someone");
    const chips: FilterChip[] = [];
    if (state.show.includes(",")) chips.push({ id: "show", label: state.show.split(",").map((status) => STATUS_LABELS[status as TicketStatus]).join(" or "), onRemove: () => change({ show: "open" }) });
    if (state.raiserId) chips.push({ id: "raiser", label: `Raised by ${nameOf(choices?.raisers, state.raiserId)}`, onRemove: () => change({ raiserId: "" }) });
    if (state.priority) chips.push({ id: "priority", label: `Priority: ${PRIORITY_LABELS[state.priority as TicketPriority]}`, onRemove: () => change({ priority: "" }) });
    if (state.late) chips.push({ id: "late", label: "Late", onRemove: () => change({ late: false }) });
    if (state.unread) chips.push({ id: "unread", label: "Something new", onRemove: () => change({ unread: false }) });
    if (state.from || state.to) chips.push({ id: "raisedOn", label: `Raised ${state.from && state.to ? `${formatWorkspaceDate(state.from)} to ${formatWorkspaceDate(state.to)}` : state.from ? `from ${formatWorkspaceDate(state.from)}` : `until ${formatWorkspaceDate(state.to)}`}`, onRemove: () => change({ from: "", to: "" }) });
    if (state.categoryId) for (const [id, value] of Object.entries(state.answers)) {
        const question = category?.questions.find((item) => item.id === id);
        chips.push({ id: `answer-${id}`, label: `${question?.label ?? "Answer"}: ${question?.type === "YES_NO" ? (value === "true" ? "Yes" : "No") : question?.type === "DATE" ? formatWorkspaceDate(value) : value}`, onRemove: () => change({ answers: Object.fromEntries(Object.entries(state.answers).filter(([key]) => key !== id)) }) });
    }
    const narrowed = ticketListNarrowed(state);
    const tabs = TICKET_TABS.filter((value) => value !== "approvals" || value === tab || (summary?.tabs.approvals ?? 0) > 0)
        .map((value) => ({ value, label: TAB_LABELS[value], ...(value !== "all" && summary?.tabs[value] ? { count: summary.tabs[value] } : {}) }));
    // What somebody could never do with the tickets of this list isn't offered; the server checks each ticket.
    const picked = ticks.all ? Object.values(sides) : ticks.ids.map((id) => sides[id]);
    const team = tab === "assigned" || tab === "team" || picked.some((side) => side?.team);
    const raiser = tab === "raised" || picked.some((side) => side?.raiser);
    const icon = "size-4";
    const size = "w-[calc(50%-0.25rem)] sm:w-40";
    return (
        <div className="min-w-0">
            <PageHeader
                title="Internal tickets" description="Ask colleagues and other teams for help, and follow it until it's solved."
                primaryAction={<RaiseTicketButton onRaised={() => { refresh(); void load(true); loadChoices(); }} />}
                secondaryActions={<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("INTERNAL_TICKETS", listRequest)} />}
            />
            <PageTabs tabs={tabs} value={tab} onChange={chooseTab} label="Which tickets" idPrefix="internal-tickets" />
            <div role="tabpanel" aria-labelledby={`internal-tickets-${tab}`}>
                <div className="flex flex-wrap items-center gap-2 py-3" role="group" aria-label="Ticket filters">
                    <ListToolbar className="min-w-0 flex-1 basis-64" search={{ value: state.q, onChange: (q) => change({ q }), placeholder: "Search subject or number", label: "Search tickets" }} chips={chips} onClearAll={() => change({ ...NO_TICKET_FILTERS, q: state.q, categoryId: state.categoryId, handlerId: state.handlerId, show: state.show.includes(",") ? "open" : state.show })} />
                    <Select value={state.show.includes(",") ? "" : state.show} onValueChange={(show) => change({ show })}>
                        <SelectTrigger aria-label="Status" className={size}><SelectValue placeholder="Several statuses" /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="open">Open tickets</SelectItem><SelectItem value="closed">Closed tickets</SelectItem><SelectItem value="all">All statuses</SelectItem>
                            <SelectSeparator />
                            {TICKET_STATUSES.map((status) => <SelectItem key={status} value={status}>{STATUS_LABELS[status]}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <Select value={state.categoryId || ALL} onValueChange={(value) => change({ categoryId: value === ALL ? "" : value })}>
                        <SelectTrigger aria-label="Category" className={size}><SelectValue placeholder="Category" /></SelectTrigger>
                        <SelectContent><SelectItem value={ALL}>All categories</SelectItem>{choices?.categories.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
                    </Select>
                    {tab !== "assigned" ? (
                        <Select value={state.handlerId || ALL} onValueChange={(value) => change({ handlerId: value === ALL ? "" : value })}>
                            <SelectTrigger aria-label="Handled by" className={size}><SelectValue placeholder="Handled by" /></SelectTrigger>
                            <SelectContent><SelectItem value={ALL}>Any handler</SelectItem><SelectItem value="none">Nobody yet</SelectItem><SelectItem value="me">Me</SelectItem>{choices?.handlers.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}</SelectContent>
                        </Select>
                    ) : null}
                    <MoreFilters state={state} change={change} choices={choices} category={category} raisedTab={tab === "raised"} />
                </div>
                <Card className="overflow-hidden rounded-xl">
                    <DataTable
                        storageKey="internal-tickets-table" fixedLayout data={rows} columns={columns} loading={loading && !list} error={failure?.message ?? null} onRetry={() => void load()}
                        getRowId={(row) => row.id} {...ticks.table} onRowClick={(row) => router.push(ticketPath(row.id))} defaultColumnVisibility={{ createdAt: false }}
                        totalItems={list?.total ?? 0} pageIndex={state.page} pageSize={state.size} pageSizeOptions={[...TICKET_PAGE_SIZES]}
                        onPaginationChange={({ pageIndex, pageSize }) => change({ page: pageSize === state.size ? pageIndex : 0, size: pageSize })}
                        sort={state.sort} onSortChange={(sort) => change({ sort })}
                        mobileCard={(ticket) => (
                            <div className="space-y-1">
                                <div className="flex items-start gap-2">
                                    {ticket.unread ? <span className="mt-1.5 size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="Something new" /> : null}
                                    <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]"><span className="text-muted-foreground">{ticket.code}</span> {ticket.subject}</span>
                                    <StatusBadge status={ticket.status} />
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                                    {ticket.visibility === "PRIVATE" ? <Lock className="size-3.5" aria-label="Private" /> : null}
                                    {ticket.priority === "HIGH" || ticket.priority === "URGENT" ? <PriorityBadge priority={ticket.priority} /> : null}
                                    <span>{ticket.handler?.name ?? ticket.team ?? "Nobody yet"}</span><span>{ticket.category.name}</span><DueLabel dueAt={ticket.solveDueAt} late={ticket.late} />
                                </div>
                            </div>
                        )}
                        emptyState={narrowed
                            ? { kind: "no-match", title: "No tickets match", description: "Try another search or filter.", action: <Button variant="outline" onClick={() => change({ ...NO_TICKET_FILTERS })}>Clear search and filters</Button> }
                            : { icon: <TicketCheck />, ...EMPTY[tab], action: tab === "raised" ? <RaiseTicketButton onRaised={() => { refresh(); void load(true); }} /> : undefined }}
                    />
                </Card>
            </div>
            <SelectionBar
                className="max-md:in-data-[chat-button=on]:bottom-36 md:in-data-[chat-button=on]:max-w-[calc(100vw-176px)]" {...ticks.bar}
                actions={[
                    ...(team && summary?.canReassign ? [{ label: "Assign", icon: <UserCog className={icon} />, onClick: () => setBulk("assign") }] : []),
                    ...(team && tab !== "assigned" ? [{ label: "Take", icon: <Hand className={icon} />, onClick: () => setBulk("take") }] : []),
                    ...(team || raiser ? [{ label: "Status", icon: <ListChecks className={icon} />, onClick: () => setBulk("status") }] : []),
                    ...(team ? [{ label: "Priority", icon: <Flag className={icon} />, onClick: () => setBulk("priority") }] : []),
                ]}
                more={[
                    ...(team ? [{ label: "Add team note", icon: <StickyNote className={icon} />, onClick: () => setBulk("note") }] : []),
                    ...(team || raiser ? [{ label: "Add a follower", icon: <UserPlus className={icon} />, onClick: () => setBulk("addFollower") }, { label: "Remove a follower", icon: <UserMinus className={icon} />, onClick: () => setBulk("removeFollower") }] : []),
                ]}
                extra={<QueueExportButton moduleName="REPORTS" size="sm" variant="ghost" filters={tableExportRequest("INTERNAL_TICKETS", listRequest)} selectedIds={ticks.exportIds} totalItems={list?.total ?? 0} />}
            />
            {bulk ? <BulkTicketWindow kind={bulk} selected={ticks.count} resolveIds={ticks.resolveIds} team={team} raiser={raiser} onClose={() => setBulk(null)} onDone={() => { ticks.clear(); void load(true); refresh(); }} /> : null}
        </div>
    );
}

/** The filters used less often, and the chosen category's own questions. */
function MoreFilters({ state, change, choices, category, raisedTab }: { state: TicketListUrl; change: (patch: Partial<TicketListUrl>) => void; choices: TicketFilterChoices | null; category: TicketFilterChoices["categories"][number] | undefined; raisedTab: boolean }) {
    const answer = (id: string, value: string) => change({ answers: Object.fromEntries(Object.entries({ ...state.answers, [id]: value }).filter(([, entry]) => entry)) });
    return (
        <Popover>
            <PopoverTrigger asChild><Button variant="outline"><SlidersHorizontal aria-hidden />More filters</Button></PopoverTrigger>
            <PopoverContent align="end" className="max-h-[min(32rem,var(--radix-popover-content-available-height))] w-80 max-w-[calc(100dvw-1rem)] space-y-3 overflow-y-auto">
                <div className="flex flex-wrap gap-x-4 gap-y-2">
                    <Label className="flex items-center gap-2 font-normal"><Checkbox checked={state.late} onCheckedChange={(on) => change({ late: on === true })} />Late</Label>
                    <Label className="flex items-center gap-2 font-normal"><Checkbox checked={state.unread} onCheckedChange={(on) => change({ unread: on === true })} />Something new</Label>
                </div>
                <SelectField id="ticket-filter-priority" label="Priority" value={state.priority || ALL} onValueChange={(value) => change({ priority: value === ALL ? "" : value })}>
                    <SelectItem value={ALL}>All priorities</SelectItem>{TICKET_PRIORITIES.map((priority) => <SelectItem key={priority} value={priority}>{PRIORITY_LABELS[priority]}</SelectItem>)}
                </SelectField>
                {raisedTab ? null : (
                    <SelectField id="ticket-filter-raiser" label="Raised by" value={state.raiserId || ALL} onValueChange={(value) => change({ raiserId: value === ALL ? "" : value })}>
                        <SelectItem value={ALL}>Anyone</SelectItem><SelectItem value="me">Me</SelectItem>{choices?.raisers.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}
                    </SelectField>
                )}
                <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1"><Label htmlFor="ticket-filter-from">Raised from</Label><Input id="ticket-filter-from" type="date" max={state.to || undefined} value={state.from} onChange={(event) => change({ from: event.target.value })} /></div>
                    <div className="space-y-1"><Label htmlFor="ticket-filter-to">Raised until</Label><Input id="ticket-filter-to" type="date" min={state.from || undefined} value={state.to} onChange={(event) => change({ to: event.target.value })} /></div>
                </div>
                {category?.questions.length ? (
                    <div className="space-y-3 border-t pt-3">
                        <p className="text-sm font-semibold">Answers in {category.name}</p>
                        {category.questions.map((question) => {
                            const id = `ticket-filter-answer-${question.id}`, value = state.answers[question.id] ?? "";
                            if (question.type === "CHOICE" || question.type === "YES_NO") {
                                const options = question.type === "YES_NO" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : question.options.map((option) => ({ value: option, label: option }));
                                return <SelectField key={question.id} id={id} label={question.label} value={value || ALL} onValueChange={(next) => answer(question.id, next === ALL ? "" : next)}><SelectItem value={ALL}>Any answer</SelectItem>{options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectField>;
                            }
                            return <div key={question.id} className="space-y-1"><Label htmlFor={id}>{question.label}</Label><LateInput key={value} id={id} type={question.type === "DATE" ? "date" : "text"} inputMode={question.type === "NUMBER" ? "decimal" : undefined} value={value} onDone={(next) => answer(question.id, next)} /></div>;
                        })}
                    </div>
                ) : <p className="border-t pt-3 text-xs text-muted-foreground">Choose a category to filter by the answers to its questions.</p>}
            </PopoverContent>
        </Popover>
    );
}

/** Filters when the person leaves the box or presses Enter, not at every letter. */
function LateInput({ value, onDone, ...props }: { value: string; onDone: (value: string) => void } & Omit<React.ComponentProps<typeof Input>, "value" | "onChange">) {
    const [text, setText] = useState(value);
    const done = () => { if (text.trim() !== value) onDone(text.trim()); };
    return <Input {...props} value={text} onChange={(event) => setText(event.target.value)} onBlur={done} onKeyDown={(event) => { if (event.key === "Enter") done(); }} />;
}
