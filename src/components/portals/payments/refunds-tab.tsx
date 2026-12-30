"use client";

import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDate } from "@/lib/date-format";
import { formatMoney, REFUND_STATUS_LABELS, type RefundStatus } from "@/lib/portals/payments";
import { PaymentWindow, useRefundDecision } from "./payment-window";
import { listPath, type RefundsAnswer } from "./payments-api";
import { LoadFailed, ServerPager, useAnswer, WhoCell } from "./shared";

type Filter = RefundStatus | "ALL";
const FILTERS: Array<{ value: Filter; label: string }> = [{ value: "ALL", label: "All" }, ...(["WAITING", "PROCESSING", "DONE", "FAILED", "DECLINED"] as const).map((value) => ({ value, label: REFUND_STATUS_LABELS[value].label }))];

/** Refunds, those that wait for somebody's yes first. Asking for one starts at the payment itself. */
export function RefundsTab({ portalId, test }: { portalId: string | null; test: boolean }) {
    const [filter, setFilter] = useState<Filter>("ALL"), [page, setPage] = useState(1), [open, setOpen] = useState<string | null>(null);
    const answer = useAnswer<RefundsAnswer>(listPath("refunds", { portalId, test: test ? "1" : null, status: filter === "ALL" ? null : filter, page: page > 1 ? String(page) : null })), decision = useRefundDecision(answer.load), data = answer.data;
    return (
        <>
            <ListToolbar quickFilters={FILTERS} quickFilter={filter} onQuickFilterChange={(value) => { setFilter(value); setPage(1); }} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={5} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.refunds.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>Fee</TableHead><TableHead>Why</TableHead><TableHead>Asked</TableHead><TableHead>State</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="w-0"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.refunds.map((refund) => {
                                const state = REFUND_STATUS_LABELS[refund.status], busy = decision.doing === refund.id;
                                return (
                                    <TableRow key={refund.id}>
                                        <TableCell><WhoCell row={refund} withPortal={!portalId} /></TableCell>
                                        <TableCell><Button variant="link" className="h-auto min-w-0 max-w-56 p-0 text-left max-md:h-auto max-md:px-0" title={refund.chargeName} onClick={() => setOpen(refund.paymentId)}><span className="truncate">{refund.chargeName}</span></Button></TableCell>
                                        <TableCell><span className="block max-w-56 truncate" title={refund.reason}>{refund.reason}</span></TableCell>
                                        <TableCell className="whitespace-nowrap"><span>{formatWorkspaceDate(refund.askedAt)}{refund.askedByName ? <span className="block text-xs text-muted-foreground">{refund.askedByName}</span> : null}</span></TableCell>
                                        <TableCell><StatusBadge tone={state.tone}>{state.label}</StatusBadge></TableCell>
                                        <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(refund.amountMinor, refund.currency)}</TableCell>
                                        <TableCell>{refund.mayDecide ? <div className="flex justify-end gap-1"><Button size="xs" variant="outline" isLoading={busy} onClick={() => void decision.approve(refund)}>Approve</Button><Button size="xs" variant="ghost" disabled={busy} onClick={() => void decision.decline(refund)}>Decline</Button></div>
                                            : refund.status === "WAITING" ? <span className="whitespace-nowrap text-xs text-muted-foreground">{refund.own ? "Another admin decides" : "An admin decides"}</span> : null}</TableCell>
                                    </TableRow>
                                );
                            })}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={filter === "ALL" ? "empty" : "no-match"} title={filter === "ALL" ? "No refunds" : "No refunds match"} description={filter === "ALL" ? "Open a payment to give money back." : undefined} />}
                    <ServerPager label="Refunds" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open ? <PaymentWindow id={open} onClose={() => setOpen(null)} onChanged={answer.load} /> : null}
        </>
    );
}
