"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TicketCheck } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { DetailBlock } from "@/components/conversation/record-frame";
import { tabCountLabel } from "@/components/detail-shell/linked-records";
import { RaiseTicketWindow } from "@/components/internal-tickets/raise-ticket-button";
import type { RaiseTicketLink } from "@/components/internal-tickets/raise-ticket-dialog";
import { ticketApi } from "@/components/internal-tickets/ticket-api";
import { DueLabel, StatusBadge } from "@/components/internal-tickets/ticket-badges";
import { useTicketAccess, useTicketSummary } from "@/components/internal-tickets/ticket-summary-provider";
import { useTicketWindow } from "@/components/internal-tickets/use-ticket-window";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { formatWorkspaceDate, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { ENDED_STATUSES, LINK_TYPE_LABELS, type TicketLinkType, type TicketListItem } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";

// The internal tickets of a record: a tab on a lead and an opportunity, a small section on an application
// and a case. Which tickets, and how many, comes only from the server: it leaves out what this person can't open.

const TicketWindow = lazyWindow(() => import("@/components/internal-tickets/ticket-window").then((loaded) => loaded.TicketWindow));

const FILTERS: Record<TicketLinkType, string> = { LEAD: "leadId", OPPORTUNITY: "opportunityId", APPLICATION: "applicationId", CASE: "caseId" };
type State = { key: string; items: TicketListItem[]; total: number; failed: boolean; denied: boolean };

/** Open ones first, then the newest activity. */
export const openFirst = (items: readonly TicketListItem[]) =>
    [...items].sort((a, b) => Number(ENDED_STATUSES.includes(a.status)) - Number(ENDED_STATUSES.includes(b.status)) || b.lastActivityAt.localeCompare(a.lastActivityAt));

/** On a lead: which opportunity, application or case of it the ticket is about. Null when it is about the record itself. */
export function aboutLabel(ticket: Pick<TicketListItem, "link">, recordType: TicketLinkType): string | null {
    const link = ticket.link;
    if (!link || link.type === recordType) return null;
    const noun = LINK_TYPE_LABELS[link.type];
    if (link.label) return `${noun}: ${link.label}`;
    return `About ${/^[AO]/.test(noun) ? "an" : "a"} ${noun.toLowerCase()}${link.canOpen ? "" : " you can't open"}`;
}

export type RecordTickets = {
    /** The tab or section is there for this person. */
    shown: boolean;
    canRaise: boolean;
    raise: () => void;
    tabLabel: string;
    items: TicketListItem[];
    total: number;
    loading: boolean;
    failed: boolean;
    reload: () => void;
    openTicket: (id: string) => void;
    recordType: TicketLinkType;
    /** The two windows. Put it on the page once. */
    element: ReactNode;
};

/** `ready`: the record itself has loaded, so this person can open it. */
export function useRecordTickets(record: RaiseTicketLink, ready: boolean): RecordTickets {
    const access = useTicketAccess();
    const { summary } = useTicketSummary();
    const { ticketId, open: openTicket, close } = useTicketWindow();
    const [raising, setRaising] = useState(false);
    const raiseOpened = useOpenedOnce(raising);
    const windowOpened = useOpenedOnce(!!ticketId);
    const active = access.open && ready;
    const key = `${record.type}:${record.id}`;
    const [state, setState] = useState<State | null>(null);
    const latest = useRef(0);

    const reload = useCallback(() => {
        if (!active) return;
        const turn = ++latest.current;
        const params = new URLSearchParams({ [FILTERS[record.type]]: record.id, sort: "status", dir: "asc", limit: "200" });
        ticketApi.list(params).then(
            (list) => { if (turn === latest.current) setState({ key, items: openFirst(list.items), total: list.total, failed: false, denied: false }); },
            (error: { status?: number }) => {
                if (turn !== latest.current) return;
                const denied = error?.status === 403;
                // A refresh that fails keeps the list that is there.
                setState((current) => (!denied && current?.key === key && !current.failed ? current : { key, items: [], total: 0, failed: true, denied }));
            },
        );
    }, [active, key, record.type, record.id]);
    useEffect(() => { reload(); return () => { latest.current++; }; }, [reload]);
    useChatSignal(active ? summary?.refs.list ?? null : null, reload);

    const current = active && state?.key === key ? state : null;
    return {
        shown: access.open && !current?.denied,
        canRaise: access.canRaise,
        raise: useCallback(() => setRaising(true), []),
        tabLabel: tabCountLabel("Internal tickets", current?.total ?? 0),
        items: current?.items ?? NONE,
        total: current?.total ?? 0,
        loading: !current,
        failed: !!current?.failed,
        reload,
        openTicket,
        recordType: record.type,
        element: active ? (
            <>
                {access.canRaise && raiseOpened ? <RaiseTicketWindow open={raising} onOpenChange={setRaising} link={record} onRaised={reload} /> : null}
                {windowOpened ? <TicketWindow ticketId={ticketId} onClose={close} onChanged={reload} onOpenTicket={openTicket} /> : null}
            </>
        ) : null,
    };
}
const NONE: TicketListItem[] = [];

export function RecordTicketRow({ ticket, recordType, onOpen }: { ticket: TicketListItem; recordType: TicketLinkType; onOpen: () => void }) {
    const ended = ENDED_STATUSES.includes(ticket.status);
    const about = aboutLabel(ticket, recordType);
    return (
        <button type="button" onClick={onOpen} className="flex w-full min-w-0 flex-col gap-0.5 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <span className="flex w-full min-w-0 items-center gap-2">
                {ticket.unread ? <span className="size-2 shrink-0 rounded-full bg-primary"><span className="sr-only">Unread</span></span> : null}
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{ticket.code}</span>
                <span className={cn("min-w-0 flex-1 truncate text-sm", ticket.unread ? "font-semibold" : "font-medium")} title={ticket.subject}>{ticket.subject}</span>
                <span className="shrink-0"><StatusBadge status={ticket.status} /></span>
            </span>
            <span className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                <span className="min-w-0 break-words">
                    {[ticket.category.name, ticket.handler?.name ?? (ended ? null : "Nobody yet"), about].filter(Boolean).join(" · ")}
                </span>
                {ticket.solveDueAt && !ended ? <DueLabel dueAt={ticket.solveDueAt} late={ticket.late} /> : <span title={formatWorkspaceDate(ticket.lastActivityAt)}>{formatWorkspaceRelativeTime(ticket.lastActivityAt)}</span>}
            </span>
        </button>
    );
}

function TicketRows({ tickets, pageSize }: { tickets: RecordTickets; pageSize: number }) {
    const pages = usePagedList(tickets.items, pageSize);
    if (tickets.failed) return <ErrorState variant="inline" description="The tickets couldn't be loaded." onRetry={tickets.reload} />;
    if (tickets.loading) return <div className="space-y-2" role="status" aria-label="Loading"><Skeleton className="h-12" /><Skeleton className="h-12" /></div>;
    if (!tickets.items.length) return <p className={cn("text-sm text-muted-foreground", pageSize > 5 && "py-4 text-center")}>No internal tickets yet.</p>;
    return (
        <>
            <ul className="divide-y rounded-lg border">
                {pages.items.map((ticket) => <li key={ticket.id}><RecordTicketRow ticket={ticket} recordType={tickets.recordType} onOpen={() => tickets.openTicket(ticket.id)} /></li>)}
            </ul>
            <ListPager paging={pages} label="Internal tickets" />
            {tickets.total > tickets.items.length ? <p className="text-xs text-muted-foreground">Only {tickets.items.length} of {tickets.total} tickets are shown. Search the Internal tickets page for the rest.</p> : null}
        </>
    );
}

/** The tab on a lead or an opportunity. */
export function RecordTicketsPanel({ tickets }: { tickets: RecordTickets }) {
    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Internal tickets</h3>
                {tickets.canRaise ? <Button variant="outline" size="sm" onClick={tickets.raise}><TicketCheck className="size-4" />Raise ticket</Button> : null}
            </div>
            <TicketRows tickets={tickets} pageSize={10} />
        </div>
    );
}

/** The part of a case's details. */
export function RecordTicketsBlock({ tickets }: { tickets: RecordTickets }) {
    if (!tickets.shown) return null;
    return (
        <DetailBlock title={tickets.tabLabel} action={tickets.canRaise ? <Button variant="ghost" size="xs" onClick={tickets.raise}>Raise ticket</Button> : null}>
            <TicketRows tickets={tickets} pageSize={5} />
        </DetailBlock>
    );
}

/** The section beside an application. */
export function RecordTicketsCard({ tickets }: { tickets: RecordTickets }) {
    if (!tickets.shown) return null;
    return (
        <Card className="min-w-0 gap-2 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-sm font-semibold"><TicketCheck className="size-4 text-muted-foreground" aria-hidden />{tickets.tabLabel}</h2>
                {tickets.canRaise ? <Button variant="outline" size="xs" onClick={tickets.raise}>Raise ticket</Button> : null}
            </div>
            <TicketRows tickets={tickets} pageSize={5} />
        </Card>
    );
}
