"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { RotateCw } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar, type QuickFilter } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { LogFilter, LogRow } from "@/lib/server/capture/sources";
import { API, send, words, type SourceShown } from "./shared";

const FILTERS: LogFilter[] = ["ALL", "MADE", "AGAIN", "REFUSED", "WAITING", "TEST"];
const OPPORTUNITY: Record<string, string> = { CREATED: "New", UPDATED: "Updated", REOPENED: "Opened again", UNCHANGED: "No change" };
function result(row: LogRow): { tone: "success" | "info" | "neutral" | "danger" | "warning"; label: string } {
    if (row.status === "TEST") return { tone: "neutral", label: "Test" };
    if (row.status === "WAITING") return row.attempts ? { tone: "warning", label: "Tried again soon" } : { tone: "neutral", label: "Waiting" };
    if (row.status !== "DONE") return { tone: "danger", label: row.status === "FAILED" ? "Failed" : "Refused" };
    return row.leadResult === "CREATED" ? { tone: "success", label: "New lead" } : row.leadResult === "UPDATED" ? { tone: "info", label: "Lead updated" } : { tone: "neutral", label: "No change" };
}

/** What a source sent and what became of it. What was refused can be looked at and tried again. */
export function SourceLog({ source, upload, onClearUpload, onChanged }: { source: SourceShown; upload?: { id: string; fileName: string } | null; onClearUpload?: () => void; onChanged: () => void }) {
    const [filter, setFilter] = useUrlState<LogFilter>("filter", "ALL", { allowed: FILTERS });
    const [log, setLog] = useState<{ rows: LogRow[]; next: string | null } | null>(null), [failed, setFailed] = useState(false), [busy, setBusy] = useState<string | null>(null), [looking, setLooking] = useState<LogRow | null>(null);
    const uploadId = upload?.id, path = useCallback((before?: string) => `${API}/${source.id}/log?${new URLSearchParams({ filter, ...(uploadId ? { uploadId } : {}), ...(before ? { before } : {}) })}`, [source.id, filter, uploadId]);
    // The answer to an earlier filter can come after the one that is wanted now.
    const wanted = useRef("");
    const load = useCallback(async () => {
        const mine = wanted.current = path();
        setFailed(false);
        try { const next = await apiFetch<{ rows: LogRow[]; next: string | null }>(mine); if (wanted.current === mine) setLog(next); } catch { if (wanted.current === mine) setFailed(true); }
    }, [path]);
    useEffect(() => { void load(); }, [load]);

    const more = async () => {
        if (!log?.next) return;
        setBusy("more");
        const mine = wanted.current;
        try { const next = await apiFetch<{ rows: LogRow[]; next: string | null }>(path(log.next)); if (wanted.current === mine) setLog({ rows: [...log.rows, ...next.rows], next: next.next }); } catch (error) { toast.error(words(error, "The rest couldn't be loaded.")); } finally { setBusy(null); }
    };
    const retry = async (row: LogRow | null) => {
        setBusy(row?.id ?? "all");
        try {
            const answer = await apiFetch<{ count: number; state?: string; reason?: string | null }>(`${API}/${source.id}/retry`, send("POST", { eventId: row?.id ?? null }));
            if (row && answer.state === "REFUSED") toast.error(answer.reason ?? "Refused again"); else if (row && answer.state !== "DONE") toast.info("Not yet: it is tried again soon"); else toast.success(row ? "Lead taken in" : `${answer.count.toLocaleString("en-IN")} tried again in the next minutes`);
            setLooking(null); onChanged(); await load();
        } catch (error) { toast.error(words(error, "That didn't work. Try again.")); } finally { setBusy(null); }
    };
    const fetchWeek = async () => {
        setBusy("fetch");
        try { const { found } = await apiFetch<{ found: number }>(`${API}/${source.id}/fetch`, send("POST")); toast.success(found ? `${found.toLocaleString("en-IN")} ${found === 1 ? "lead" : "leads"} found, taken in shortly` : "Nothing is missing"); onChanged(); await load(); } catch (error) { toast.error(words(error, "Meta couldn't be asked.")); } finally { setBusy(null); }
    };
    const { counts } = source, quick: QuickFilter<LogFilter>[] = [{ value: "ALL", label: "All" }, { value: "MADE", label: "New leads", count: counts.made }, { value: "AGAIN", label: "Came again", count: counts.again }, { value: "REFUSED", label: "Refused", count: counts.refused }, { value: "WAITING", label: "Waiting", count: counts.waiting }, { value: "TEST", label: "Tests" }];
    return (
        <div className="space-y-3">
            <ListToolbar<LogFilter> quickFilters={quick} quickFilter={filter} onQuickFilterChange={setFilter} chips={upload ? [{ id: "file", label: `File: ${upload.fileName}`, onRemove: () => onClearUpload?.() }] : undefined}
                actions={<>
                    {source.kind === "META" ? <Button variant="outline" isLoading={busy === "fetch"} onClick={() => void fetchWeek()}>Look for missed leads</Button> : null}
                    {counts.refused ? <Button variant="outline" isLoading={busy === "all"} onClick={() => void retry(null)}>Try refused again</Button> : null}
                </>} />
            {failed ? <ErrorState description="The leads couldn't be loaded." onRetry={load} /> : !log ? <TableSkeleton rows={8} columns={5} hasToolbar={false} /> : !log.rows.length ? (
                <EmptyState kind={filter === "ALL" && !upload ? "empty" : "no-match"} title={filter === "ALL" && !upload ? "Nothing has come yet" : "Nothing here"} description={filter === "ALL" && !upload ? "Every lead this source sends is listed here, with what became of it." : undefined} />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <Table data-phone-cards>
                        <TableHeader><TableRow><TableHead>Received</TableHead><TableHead>Lead</TableHead><TableHead>Result</TableHead>{source.settings.makes === "BOTH" ? <TableHead>Opportunity</TableHead> : null}<TableHead>Campaign or file</TableHead><TableHead className="w-24"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                        <TableBody autoPage={false}>
                            {log.rows.map((row) => {
                                const now = result(row), refused = row.status === "REFUSED" || row.status === "FAILED", from = row.fileName ? `${row.fileName}, row ${row.rowNumber}` : [row.campaign?.campaign ?? row.campaign?.campaignId, row.campaign?.form].filter(Boolean).join(", ") || (row.reference ? `Number ${row.reference}` : "—");
                                return (
                                    <TableRow key={row.id}>
                                        <TableCell data-label="Received" className="whitespace-nowrap">{formatWorkspaceDateTime(row.createdAt)}</TableCell>
                                        <TableCell data-label="Lead" className="max-w-56 max-md:max-w-none truncate">{row.leadId ? <HoverLink href={`/dashboard/leads/${row.leadId}`} className="font-medium hover:underline">{row.leadName ?? "Lead"}</HoverLink> : row.sent ? <button type="button" className="max-w-full truncate text-primary hover:underline" onClick={() => setLooking(row)}>See what was sent</button> : "—"}</TableCell>
                                        <TableCell data-label="Result" className="whitespace-normal"><div className="min-w-0 max-w-64 max-md:text-right"><StatusBadge tone={now.tone}>{now.label}</StatusBadge>{row.reason ? <span className="mt-0.5 block text-xs text-muted-foreground">{row.reason}</span> : null}</div></TableCell>
                                        {source.settings.makes === "BOTH" ? <TableCell data-label="Opportunity">{row.opportunityResult ? OPPORTUNITY[row.opportunityResult] ?? "—" : "—"}</TableCell> : null}
                                        <TableCell data-label="Campaign or file" className="max-w-64 max-md:max-w-none truncate text-muted-foreground" title={from}>{from}</TableCell>
                                        <TableCell className="text-right">{refused && row.sent ? <Button size="sm" variant="ghost" className="h-7 max-md:h-10" isLoading={busy === row.id} onClick={() => void retry(row)}><RotateCw className="size-3.5" aria-hidden />Try again</Button> : null}</TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                    {log.next ? <div className="border-t p-2 text-center"><Button variant="ghost" isLoading={busy === "more"} onClick={() => void more()}>Load more</Button></div> : null}
                </Card>
            )}
            {looking ? (
                <StandardDialog open onClose={() => setLooking(null)} title="What was sent" subtitle={looking.reason ?? undefined} actions={<><Button variant="outline" onClick={() => setLooking(null)}>Close</Button>{looking.status === "REFUSED" || looking.status === "FAILED" ? <Button isLoading={busy === looking.id} onClick={() => void retry(looking)}>Try again</Button> : null}</>}>
                    <dl className="divide-y rounded-lg border text-sm">{Object.entries(looking.sent ?? {}).map(([name, value]) => <div key={name} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3 px-3 py-1.5"><dt className="truncate text-muted-foreground" title={name}>{name}</dt><dd className="break-words">{value}</dd></div>)}</dl>
                </StandardDialog>
            ) : null}
        </div>
    );
}
