"use client";

import { useState, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { CHARGE_STATE_LABELS, formatMoney, GATEWAY_LABELS, METHOD_LABELS, PAYMENT_STATUS_LABELS } from "@/lib/portals/payments";
import { tableExportRequest } from "@/lib/table-export-keys";
import { ChargeWindow } from "./charge-window";
import { PaymentWindow } from "./payment-window";
import { listPath, type ChargesAnswer, type PaymentsAnswer } from "./payments-api";
import { dayText, LoadFailed, ServerPager, useAnswer, WhoCell } from "./shared";

const CHARGE_FILTERS = [{ value: "ALL", label: "All" }, { value: "OPEN", label: "Open" }, { value: "LATE", label: "Late" }, { value: "PAID", label: "Paid" }, { value: "REVIEW", label: "Needs a look" }, { value: "WAIVED", label: "Not needed" }, { value: "REFUNDED", label: "Refunded" }] as const;
const PAYMENT_FILTERS = [{ value: "RECEIVED", label: "Received" }, { value: "PROBLEM", label: "Needs a look" }, { value: "CHECKING", label: "Being checked" }, { value: "FAILED", label: "Failed" }, { value: "ALL", label: "All tries" }] as const;

/** What everybody owes and has paid, or the payments one by one. A row opens its whole history. */
export function ChargesTab({ portalId, test }: { portalId: string | null; test: boolean }) {
    const [view, setView] = useState<"fees" | "payments">("fees");
    const beside = <Segmented label="What to list" value={view} onChange={setView} options={[{ value: "fees", label: "Fees" }, { value: "payments", label: "Payments" }]} />;
    return view === "fees" ? <Fees portalId={portalId} test={test} beside={beside} /> : <Payments portalId={portalId} test={test} beside={beside} />;
}

type PartProps = { portalId: string | null; test: boolean; beside: ReactNode };
function Fees({ portalId, test, beside }: PartProps) {
    const [filter, setFilter] = useState<(typeof CHARGE_FILTERS)[number]["value"]>("ALL"), [search, setSearch] = useState(""), [page, setPage] = useState(1), [open, setOpen] = useState<string | null>(null);
    const params = { portalId, test: test ? "1" : null, state: filter === "ALL" ? null : filter, q: search }, answer = useAnswer<ChargesAnswer>(listPath("charges", { ...params, page: page > 1 ? String(page) : null })), data = answer.data, narrowed = !!search || filter !== "ALL";
    return (
        <>
            <ListToolbar search={{ value: search, onChange: (value) => { setSearch(value); setPage(1); }, placeholder: "Name, number or fee", label: "Search fees" }} quickFilters={CHARGE_FILTERS} quickFilter={filter} onQuickFilterChange={(value) => { setFilter(value); setPage(1); }}
                actions={<>{beside}<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("PORTAL_CHARGES", params)} totalItems={data?.total} /></>} />
            {data?.sums.length ? (
                <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">{data.sums.map((sum) => <span key={sum.currency}>Open <b className="font-semibold">{formatMoney(sum.open, sum.currency)}</b><span className="text-muted-foreground">, paid {formatMoney(sum.paid, sum.currency)}{sum.refunded ? `, given back ${formatMoney(sum.refunded, sum.currency)}` : ""}</span></span>)}</p>
            ) : null}
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.charges.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>Fee</TableHead><TableHead>State</TableHead><TableHead>Due</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Open</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.charges.map((charge) => {
                                const state = CHARGE_STATE_LABELS[charge.state];
                                return (
                                    <TableRow key={charge.id}>
                                        <TableCell><WhoCell row={charge} withPortal={!portalId} /></TableCell>
                                        <TableCell><Button variant="link" className="h-auto min-w-0 max-w-64 p-0 text-left max-md:h-auto max-md:px-0" title={charge.name} onClick={() => setOpen(charge.id)}><span className="truncate">{charge.name}</span></Button></TableCell>
                                        <TableCell><span className="flex items-center gap-1.5"><StatusBadge tone={state.tone}>{state.label}</StatusBadge>{charge.problem ? <span title="A payment needs a look" className="text-destructive"><AlertTriangle className="size-4" aria-hidden /><span className="sr-only">A payment needs a look</span></span> : null}</span></TableCell>
                                        <TableCell className="whitespace-nowrap">{dayText(charge.dueOn)}</TableCell>
                                        <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(charge.payableMinor, charge.currency)}</TableCell>
                                        <TableCell className="whitespace-nowrap text-right tabular-nums">{charge.openMinor ? formatMoney(charge.openMinor, charge.currency) : "—"}</TableCell>
                                    </TableRow>
                                );
                            })}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={narrowed ? "no-match" : "empty"} title={narrowed ? "No fees match" : "Nobody owes anything yet"} description={narrowed ? undefined : "A fee shows up here as soon as somebody has to pay it."} />}
                    <ServerPager label="Fees" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open ? <ChargeWindow id={open} onClose={() => setOpen(null)} onChanged={answer.load} /> : null}
        </>
    );
}

function Payments({ portalId, test, beside }: PartProps) {
    const [filter, setFilter] = useState<(typeof PAYMENT_FILTERS)[number]["value"]>("RECEIVED"), [search, setSearch] = useState(""), [page, setPage] = useState(1), [open, setOpen] = useState<string | null>(null);
    const params = { portalId, test: test ? "1" : null, status: filter === "RECEIVED" ? null : filter, q: search }, answer = useAnswer<PaymentsAnswer>(listPath("received", { ...params, page: page > 1 ? String(page) : null })), data = answer.data, narrowed = !!search || filter !== "RECEIVED";
    return (
        <>
            <ListToolbar search={{ value: search, onChange: (value) => { setSearch(value); setPage(1); }, placeholder: "Name or payment number", label: "Search payments" }} quickFilters={PAYMENT_FILTERS} quickFilter={filter} onQuickFilterChange={(value) => { setFilter(value); setPage(1); }}
                actions={<>{beside}<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("PORTAL_PAYMENTS", params)} totalItems={data?.total} /></>} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.payments.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>Payment for</TableHead><TableHead>State</TableHead><TableHead>How</TableHead><TableHead>When</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.payments.map((payment) => {
                                const state = payment.problem ? { label: "Needs a look", tone: "danger" as const } : PAYMENT_STATUS_LABELS[payment.status], currency = payment.receivedCurrency ?? payment.currency;
                                return (
                                    <TableRow key={payment.id}>
                                        <TableCell><WhoCell row={payment} withPortal={!portalId} /></TableCell>
                                        <TableCell><Button variant="link" className="h-auto min-w-0 max-w-64 p-0 text-left max-md:h-auto max-md:px-0" title={payment.chargeName} onClick={() => setOpen(payment.id)}><span className="truncate">{payment.chargeName}</span></Button></TableCell>
                                        <TableCell><StatusBadge tone={state.tone}>{state.label}</StatusBadge></TableCell>
                                        <TableCell className="whitespace-nowrap">{[GATEWAY_LABELS[payment.provider], METHOD_LABELS[payment.method ?? ""]].filter(Boolean).join(", ")}</TableCell>
                                        <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(payment.paidAt ?? payment.createdAt)}</TableCell>
                                        <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(payment.receivedMinor ?? payment.amountMinor, currency)}{payment.refundedMinor ? <span className="block text-xs text-muted-foreground">{formatMoney(payment.refundedMinor, currency)} given back</span> : null}</TableCell>
                                    </TableRow>
                                );
                            })}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={narrowed ? "no-match" : "empty"} title={narrowed ? "No payments match" : "No payments yet"} />}
                    <ServerPager label="Payments" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open ? <PaymentWindow id={open} onClose={() => setOpen(null)} onChanged={answer.load} /> : null}
        </>
    );
}
