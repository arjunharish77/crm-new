"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { MessageCircleReply } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, pageRange } from "@/components/common/list-pager";
import { ListToolbar } from "@/components/common/list-toolbar";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useAbortableRequest, isAbortError } from "@/hooks/use-abortable-request";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { RECIPIENT_FILTER_LABELS, recordWord, type CampaignRecords, type CampaignResults, type RecipientFilter } from "@/lib/whatsapp/campaigns";

// The results of a WhatsApp campaign sent through the workspace's own account (owner decision W11): the
// figures, read from the campaign's chat messages as Meta reports on them, the reasons grouped in plain
// words, and the recipients a page at a time with a link to each lead or opportunity.

type Recipient = {
    id: string; leadId: string | null; opportunityId?: string | null; name: string; /** The opportunity's title. */ title?: string | null; phone: string | null; phoneHidden: boolean; label: string; tone: "neutral" | "info" | "success" | "warning" | "danger"; note: string | null;
    replied: boolean; sentAt: string | null; deliveredAt: string | null; readAt: string | null;
};
type RecipientPage = { total: number; page: number; pageSize: number; recipients: Recipient[] };

const PAGE_SIZE = 25;

function Reasons({ title, reasons }: { title: string; reasons: Array<{ reason: string; count: number }> }) {
    if (!reasons.length) return null;
    return (
        <div className="min-w-0 space-y-1">
            <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
            <ul className="space-y-0.5 text-sm">
                {reasons.map((item) => <li key={item.reason} className="flex min-w-0 items-baseline gap-2"><span className="w-12 shrink-0 text-right font-medium tabular-nums">{formatCount(item.count)}</span><span className="min-w-0 break-words">{item.reason}</span></li>)}
            </ul>
        </div>
    );
}

export function WhatsAppCampaignResults({ campaignId, records, results, refreshKey }: { campaignId: string; /** What the campaign goes to. */ records: CampaignRecords; results: CampaignResults; /** Changes when the campaign was read again: the list follows. */ refreshKey: unknown }) {
    const [filter, setFilter] = useState<RecipientFilter>("ALL");
    const [page, setPage] = useState(1);
    const [data, setData] = useState<RecipientPage | null>(null);
    const [failed, setFailed] = useState(false);
    const nextSignal = useAbortableRequest();

    const load = useCallback(async () => {
        setFailed(false);
        try {
            // A late answer never replaces a newer one.
            const next = await apiFetch<RecipientPage>(`/marketing/campaigns/${encodeURIComponent(campaignId)}/recipients?status=${filter}&page=${page}&pageSize=${PAGE_SIZE}`, { signal: nextSignal() });
            setData(next);
            // The page being looked at no longer exists (statuses moved on): back to the first.
            if (!next.recipients.length && next.total > 0 && page > 1) setPage(1);
        } catch (error) {
            if (!isAbortError(error)) setFailed(true);
        }
    }, [campaignId, filter, page, nextSignal]);
    useEffect(() => { void load(); }, [load, refreshKey]);

    const figures: Array<[string, number]> = [
        ["Waiting to send", results.queued], ["Sent", results.sent], ["Delivered", results.delivered], ["Read", results.read], ["Replied", results.replied],
        ["Not delivered", results.notDelivered], ...(results.notConfirmed ? [["Not confirmed", results.notConfirmed] as [string, number]] : []), ["Left out", results.leftOut],
    ];
    const counts: Record<RecipientFilter, number> = {
        ALL: results.recipients, WAITING: results.queued, SENT: results.sent, DELIVERED: results.delivered, READ: results.read, REPLIED: results.replied,
        NOT_DELIVERED: results.notDelivered + results.notConfirmed, LEFT_OUT: results.leftOut,
    };
    const quickFilters = (Object.keys(RECIPIENT_FILTER_LABELS) as RecipientFilter[]).filter((value) => value === "ALL" || value === filter || counts[value] > 0).map((value) => ({ value, label: RECIPIENT_FILTER_LABELS[value], count: counts[value] }));
    const recordName = records === "OPPORTUNITIES" ? "Opportunity" : "Lead";
    const hrefOf = (recipient: Recipient) => (recipient.opportunityId ? `/dashboard/opportunities/${encodeURIComponent(recipient.opportunityId)}` : recipient.leadId ? `/dashboard/leads/${encodeURIComponent(recipient.leadId)}` : null);
    const total = data?.total ?? 0;
    const range = pageRange(total, PAGE_SIZE, page - 1);
    const paging = { ...range, previous: () => setPage((current) => Math.max(1, current - 1)), next: () => setPage((current) => current + 1) };

    return (
        <div className="min-w-0 space-y-4">
            <dl className="flex flex-wrap gap-x-5 gap-y-3 rounded-xl border bg-card p-4" aria-label="Results">
                {figures.map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-xl font-semibold tabular-nums">{formatCount(value)}</dd></div>)}
            </dl>
            {results.notDeliveredReasons.length || results.leftOutReasons.length ? (
                <div className="grid gap-4 rounded-xl border bg-card p-4 md:grid-cols-2">
                    <Reasons title="Why some were not delivered" reasons={results.notDeliveredReasons} />
                    <Reasons title={`Why some ${recordWord(records, false)} were left out`} reasons={results.leftOutReasons} />
                </div>
            ) : null}
            <Section title="Recipients" description="Sent, delivered and read follow what WhatsApp reports. Replied means the person wrote back in the week after.">
                <ListToolbar quickFilters={quickFilters} quickFilter={filter} onQuickFilterChange={(value) => { setFilter(value); setPage(1); }} />
                {failed ? <ErrorState title="Can't load the recipients" description="Check your connection and try again." onRetry={load} />
                    : !data ? <Skeleton className="h-64 rounded-xl" />
                        : !data.recipients.length ? <EmptyState variant="inline" kind={filter === "ALL" ? "empty" : "no-match"} title={filter === "ALL" ? "Nobody yet. Recipients appear here as the campaign sends." : "No recipients with this status."} />
                            : (
                                <div className="overflow-hidden rounded-xl border bg-card">
                                    <Table data-phone-cards>
                                        <TableHeader>
                                            <TableRow><TableHead>{recordName}</TableHead><TableHead>Phone</TableHead><TableHead>Status</TableHead><TableHead>Sent</TableHead><TableHead>Delivered</TableHead><TableHead>Read</TableHead></TableRow>
                                        </TableHeader>
                                        <TableBody autoPage={false}>
                                            {data.recipients.map((recipient) => { const href = hrefOf(recipient); return (
                                                <TableRow key={recipient.id}>
                                                    <TableCell data-label={recordName} className="md:max-w-64">
                                                        <div className="min-w-0 max-md:text-right">
                                                            <span className="flex min-w-0 items-center gap-1.5 max-md:justify-end">
                                                                {href ? <HoverLink href={href} className="min-w-0 truncate rounded-sm font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={recipient.name}>{recipient.name}</HoverLink>
                                                                    : <span className="min-w-0 truncate text-muted-foreground" title={recipient.name}>{recipient.name}</span>}
                                                                {recipient.replied ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><MessageCircleReply className="size-3.5" aria-hidden />Replied</span> : null}
                                                            </span>
                                                            {recipient.title ? <span className="block min-w-0 truncate text-xs text-muted-foreground" title={recipient.title}>{recipient.title}</span> : null}
                                                        </div>
                                                    </TableCell>
                                                    <TableCell data-label="Phone" className="whitespace-nowrap tabular-nums">{recipient.phone ?? (recipient.phoneHidden ? <span className="text-muted-foreground">Hidden</span> : "—")}</TableCell>
                                                    <TableCell data-label="Status" className="md:max-w-80">
                                                        <span className="flex min-w-0 items-center gap-2">
                                                            <StatusBadge tone={recipient.tone} label={recipient.label} className="shrink-0" />
                                                            {recipient.note ? <span className="min-w-0 truncate text-xs text-muted-foreground" title={recipient.note}>{recipient.note}</span> : null}
                                                        </span>
                                                    </TableCell>
                                                    <TableCell data-label="Sent" className="whitespace-nowrap">{recipient.sentAt ? formatWorkspaceDateTime(recipient.sentAt) : "—"}</TableCell>
                                                    <TableCell data-label="Delivered" className="whitespace-nowrap">{recipient.deliveredAt ? formatWorkspaceDateTime(recipient.deliveredAt) : "—"}</TableCell>
                                                    <TableCell data-label="Read" className="whitespace-nowrap">{recipient.readAt ? formatWorkspaceDateTime(recipient.readAt) : "—"}</TableCell>
                                                </TableRow>
                                            ); })}
                                        </TableBody>
                                    </Table>
                                </div>
                            )}
                <ListPager paging={paging} label="Recipients" />
            </Section>
        </div>
    );
}
