"use client";

import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateInput, workspaceDayStart } from "@/lib/date-format";
import { formatMoney, GATEWAY_LABELS, METHOD_LABELS } from "@/lib/portals/payments";
import { tableExportRequest } from "@/lib/table-export-keys";
import { listPath, type ReportAnswer, type ReportGroup } from "./payments-api";
import { dayText, LoadFailed, useAnswer } from "./shared";

const GROUPS: Array<{ value: ReportGroup; label: string; column: string }> = [{ value: "day", label: "By day", column: "Day" }, { value: "fee", label: "By fee", column: "Fee" }, { value: "portal", label: "By portal", column: "Portal" }, { value: "gateway", label: "By gateway", column: "Gateway" }, { value: "method", label: "By way of paying", column: "Way of paying" }];

/** What was collected and given back between two days, and what is owed today. */
export function ReportTab({ portalId, test }: { portalId: string | null; test: boolean }) {
    const [by, setBy] = useState<ReportGroup>("day"), [from, setFrom] = useState(() => formatWorkspaceDateInput(workspaceDayStart({ days: -29 }))), [to, setTo] = useState(() => formatWorkspaceDateInput(new Date()));
    const params = { by, portalId, test: test ? "1" : null, from, to }, answer = useAnswer<ReportAnswer>(listPath("report", params)), data = answer.data, shown = data?.by ?? by, owed = shown === "fee" || shown === "portal";
    const name = (label: string) => (shown === "day" ? dayText(label) : shown === "gateway" ? (GATEWAY_LABELS as Record<string, string>)[label] ?? "Other" : shown === "method" ? METHOD_LABELS[label] ?? "Not known" : label);
    return (
        <>
            <div className="flex flex-wrap items-center gap-2">
                <Select value={by} onValueChange={(value) => setBy(value as ReportGroup)}><SelectTrigger className="w-44" aria-label="Group by"><SelectValue /></SelectTrigger><SelectContent>{GROUPS.filter((entry) => !portalId || entry.value !== "portal").map((entry) => <SelectItem key={entry.value} value={entry.value}>{entry.label}</SelectItem>)}</SelectContent></Select>
                <Input type="date" aria-label="From" className="w-40" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /><span className="text-sm text-muted-foreground">to</span><Input type="date" aria-label="To" className="w-40" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
                <div className="ml-auto"><QueueExportButton moduleName="REPORTS" filters={tableExportRequest("PORTAL_COLLECTION", params)} /></div>
            </div>
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={4} hasToolbar={false} /> : (
                <>
                    {data.totals.map((total) => {
                        const tiles: Array<[string, number, string?]> = [["Collected", total.collectedMinor, `${total.payments} ${total.payments === 1 ? "payment" : "payments"}`], ["Given back", total.refundedMinor], ["Open today", total.openMinor], ["Late today", total.lateMinor]];
                        return (
                            <dl key={total.currency} className="grid grid-cols-2 gap-2 md:grid-cols-4">
                                {tiles.map(([label, minor, small]) => <div key={label} className="rounded-lg border bg-card px-3 py-2"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-base font-semibold tabular-nums">{formatMoney(minor, total.currency)}{small ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{small}</span> : null}</dd></div>)}
                            </dl>
                        );
                    })}
                    <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                        {data.rows.length ? (
                            <Table data-phone-cards>
                                <TableHeader><TableRow><TableHead>{GROUPS.find((entry) => entry.value === shown)!.column}</TableHead><TableHead className="text-right">Payments</TableHead><TableHead className="text-right">Collected</TableHead><TableHead className="text-right">Given back</TableHead>{owed ? <><TableHead className="text-right">Open today</TableHead><TableHead className="text-right">Late today</TableHead></> : null}</TableRow></TableHeader>
                                <TableBody>{data.rows.map((row) => (
                                    <TableRow key={`${row.key}|${row.currency}`}>
                                        <TableCell><span className="block max-w-72 truncate" title={name(row.label)}>{name(row.label)}</span></TableCell><TableCell className="text-right tabular-nums">{row.payments}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(row.collectedMinor, row.currency)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(row.refundedMinor, row.currency)}</TableCell>
                                        {owed ? <><TableCell className="text-right tabular-nums">{formatMoney(row.openMinor ?? 0, row.currency)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(row.lateMinor ?? 0, row.currency)}</TableCell></> : null}
                                    </TableRow>
                                ))}</TableBody>
                            </Table>
                        ) : <EmptyState variant="inline" kind="no-match" title="No money moved between these days" />}
                    </div>
                </>
            )}
        </>
    );
}
