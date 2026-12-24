"use client";

import { useCallback, useEffect, useState } from "react";
import { Play } from "lucide-react";
import { apiFetch } from "@/lib/api";
import type { CallListName, CallReportKey } from "@/lib/call-report-keys";
import { callReportLists } from "@/lib/call-report-presentation";
import { reportExportRequest } from "@/lib/drilldown";
import type { ReportColumn, ReportTableRow } from "@/lib/report-presentation";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { ReportTable } from "@/components/reports/report-table";
import { useRecordAccess } from "@/hooks/use-record-access";
import { cn } from "@/lib/utils";

// The last step of the drill-down: the calls, dispositions, follow-ups or leads behind the figures,
// a page at a time from the server, each linked to its lead. It uses the same filters and the same
// conditions as the figures, so its total is the figure that opened it.

type Records = { list: CallListName; show: string; page: number; pageSize: number; total: number; columns: ReportColumn[]; rows: Array<ReportTableRow & { recording?: string }> };

/** The list and condition shown, falling back to the report's first list and all of its records. */
export function chosenRecords(reportKey: CallReportKey, list?: string, show?: string) {
    const lists = callReportLists(reportKey);
    const chosen = lists.find((item) => item.list === list) ?? lists[0];
    return { lists, chosen, show: chosen.shows.some(([value]) => value === show) ? show! : "all" };
}

export function CallRecordsPanel({ reportKey, query, refresh, list, show, onChange }: {
    reportKey: CallReportKey; query: string; refresh: number; list?: string; show?: string; onChange: (view: { list: string; show: string }) => void;
}) {
    const { lists, chosen, show: shown } = chosenRecords(reportKey, list, show);
    const question = `${query}&list=${chosen.list}&show=${shown}`;
    const [page, setPage] = useState({ question, number: 1 });
    const number = page.question === question ? page.number : 1;
    const [records, setRecords] = useState<Records | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let live = true;
        setLoading(true);
        apiFetch<Records>(`/reports/inbuilt/calls/${reportKey}/records?${question}&page=${number}`)
            .then((data) => { if (live) { setRecords(data); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem(error?.message || "Try again in a moment."); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [reportKey, question, number, attempt, refresh]);

    const { can } = useRecordAccess();
    const { play, busy, notice } = useRecording();
    const current = records?.list === chosen.list ? records : null;
    const pages = current ? Math.max(1, Math.ceil(current.total / current.pageSize)) : 1;
    const first = current && current.total ? (current.page - 1) * current.pageSize + 1 : 0;
    return (
        <section id="records" aria-labelledby="records-heading" className="min-w-0 space-y-3">
            <div className="flex min-w-0 flex-wrap items-end justify-between gap-3">
                <div className="min-w-0">
                    <h2 id="records-heading" className="text-sm font-semibold">{lists.length > 1 ? "Records" : chosen.label}</h2>
                    <p aria-live="polite" className="text-sm text-muted-foreground">{current ? current.total.toLocaleString("en-IN") : "…"} {shown === "all" ? "in total" : `of: ${chosen.shows.find(([value]) => value === shown)?.[1]}`}</p>
                </div>
                <div className="flex min-w-0 flex-wrap items-end gap-3">
                    {lists.length > 1 ? (
                        <Segmented label="Kind of record" value={chosen.list} onChange={(next) => onChange({ list: next, show: "all" })} options={lists.map((item) => ({ value: item.list, label: item.label }))} />
                    ) : null}
                    <div className="grid gap-1">
                        <Label htmlFor="records-show" className="text-xs text-muted-foreground">Show</Label>
                        <Select value={shown} onValueChange={(value) => onChange({ list: chosen.list, show: value })}>
                            <SelectTrigger id="records-show" className="h-8 w-[220px] max-w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>{chosen.shows.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
                        </Select>
                    </div>
                    {can("leads", "export") && current?.total ? <QueueExportButton moduleName="REPORTS" filters={reportExportRequest(reportKey, `${question}&records=1`)} totalItems={current.total} size="sm" /> : null}
                </div>
            </div>
            {notice}
            {problem ? <ErrorState variant="inline" title="These records couldn't be loaded" description={problem} onRetry={() => setAttempt((value) => value + 1)} /> : null}
            {current ? (
                <div aria-busy={loading} className={cn("space-y-2 transition-opacity", loading && "opacity-60")}>
                    {current.rows.length ? (
                        <ReportTable
                            table={{ key: "records", title: chosen.label, columns: current.columns, rows: current.rows.map((row) => ({ ...row, ...(row.href ? { hrefLabel: "Open the lead" } : {}) })) }}
                            showTitle={false}
                            paged
                            pageSize={current.pageSize}
                            linkColumn="lead"
                            action={current.rows.some((row) => row.recording) ? { label: "Recording", render: (row) => { const id = (row as Records["rows"][number]).recording; return id ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void play(id)}><Play className="size-4" />Play</Button> : null; } } : undefined}
                        />
                    ) : <p className="rounded-xl border bg-card p-4 text-center text-sm text-muted-foreground">Nothing here for these choices.</p>}
                    {current.total > current.pageSize || current.page > 1 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                            <span>{first.toLocaleString("en-IN")} to {Math.min(current.page * current.pageSize, current.total).toLocaleString("en-IN")} of {current.total.toLocaleString("en-IN")}</span>
                            <span className="flex gap-2">
                                <Button size="sm" variant="outline" disabled={loading || current.page <= 1} onClick={() => setPage({ question, number: current.page - 1 })}>Previous</Button>
                                <Button size="sm" variant="outline" disabled={loading || current.page >= pages} onClick={() => setPage({ question, number: current.page + 1 })}>Next</Button>
                            </span>
                        </div>
                    ) : null}
                </div>
            ) : problem ? null : <Skeleton className="h-64 rounded-xl" />}
        </section>
    );
}

// Recordings open only through the recording route, which checks access and logs each play.
function useRecording() {
    const confirm = useConfirm();
    const [busy, setBusy] = useState(false);
    const [link, setLink] = useState<string | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const play = useCallback(async (id: string) => {
        if (!(await confirm({ title: "Play recording?", description: "This call may have been recorded with the caller's consent under your organization's calling policy.", confirmLabel: "Play" }))) return;
        setBusy(true);
        setLink(null);
        setProblem(null);
        try {
            const result = await apiFetch<{ recordingUrl: string }>(`/telephony/call-recordings/${encodeURIComponent(id)}?action=PLAY`);
            const url = new URL(result.recordingUrl, window.location.origin);
            if (!["https:", "http:"].includes(url.protocol)) throw new Error("The recording link isn't valid. Try again.");
            setLink(url.href);
        } catch (error: any) {
            setProblem(error?.message || "The recording couldn't be opened. Try again.");
        } finally {
            setBusy(false);
        }
    }, [confirm]);
    const notice = problem ? <p role="alert" className="break-words text-sm text-destructive">{problem}</p>
        : link ? <div role="status" className="flex flex-wrap items-center gap-2 text-sm">The recording is ready.<Button asChild variant="outline" size="sm"><a href={link} target="_blank" rel="noopener noreferrer">Open recording</a></Button></div> : null;
    return { play, busy, notice };
}
