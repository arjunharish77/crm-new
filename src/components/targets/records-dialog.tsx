"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import type { ResultRow } from "@/lib/server/targets/progress";
import type { TargetRecords } from "@/lib/server/targets/records";
import { formatTargetValue } from "@/lib/target-words";

/** The records behind one person's or team's number. */
export function TargetRecordsDialog({ row, onClose }: { row: ResultRow; onClose: () => void }) {
    const [data, setData] = useState<TargetRecords | null>(null);
    const [failed, setFailed] = useState<string | null>(null);
    const load = useCallback(() => {
        setFailed(null);
        const query = new URLSearchParams({ period: row.periodType, start: row.periodStart, [row.kind === "TEAM" ? "team" : "person"]: row.id });
        apiFetch<TargetRecords>(`/targets/${row.targetId}/records?${query}`).then(setData, (error) => setFailed(error?.message || "The records couldn't be loaded."));
    }, [row]);
    useEffect(() => { load(); }, [load]);
    const money = data ? data.unit !== "count" : false;
    return (
        <StandardDialog open onClose={onClose} title={row.name} subtitle={`${row.target}, ${row.label}: ${formatTargetValue(row.value, row.unit)}`} maxWidth="md" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            {failed ? <ErrorState variant="inline" description={failed} onRetry={load} /> : !data ? <TableSkeleton rows={5} columns={3} hasToolbar={false} /> : !data.total ? <EmptyState variant="inline" title="Nothing counted yet" /> : (
                <div className="space-y-2 text-sm">
                    {data.records.length ? (
                        <div className="max-h-[26rem] overflow-auto rounded-lg border">
                            <Table>
                                <TableHeader><TableRow><TableHead>Record</TableHead><TableHead>When</TableHead>{money ? <TableHead className="text-right">{data.unit === "minutes" ? "Minutes" : "Counts for"}</TableHead> : null}</TableRow></TableHeader>
                                <TableBody>
                                    {data.records.map((record, index) => (
                                        <TableRow key={`${record.type}:${record.id}:${index}`}>
                                            <TableCell className="whitespace-normal">
                                                {record.href ? <HoverLink href={record.href} className="font-medium hover:underline">{record.name}</HoverLink> : <span className="font-medium">{record.name}</span>}
                                                {record.detail ? <span className="block text-xs text-muted-foreground">{record.detail}</span> : null}
                                            </TableCell>
                                            <TableCell className="text-muted-foreground">{formatWorkspaceDateTime(record.at)}</TableCell>
                                            {money ? <TableCell className="text-right tabular-nums">{record.value === null ? "Hidden" : formatTargetValue(record.value, data.unit)}</TableCell> : null}
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    ) : null}
                    {data.notShown ? <p className="text-muted-foreground">{formatCount(data.notShown)} {data.notShown === 1 ? "record counts" : "records count"} too, but you can&apos;t open {data.notShown === 1 ? "it" : "them"}.</p> : null}
                    {data.cut ? <p className="text-muted-foreground">The newest 200 of {formatCount(data.total)} are listed.</p> : null}
                    {row.closed && Math.abs(data.value - row.value) > 0.004 ? <p className="text-muted-foreground">Records have changed since this {row.periodType === "WEEK" ? "week" : "month"} closed: they add up to {formatTargetValue(data.value, data.unit)} today. The result stays as it was.</p> : null}
                </div>
            )}
        </StandardDialog>
    );
}
