"use client";

import { useEffect, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { EVENT_KINDS, EVENT_RESULTS, KIND_NOT_KEPT, type ConnectionLog as Log, type EventKindFilter, type EventResultFilter } from "@/lib/whatsapp/connection-log";

// Settings › WhatsApp › Connection log (owner decision W17, 25 Dec 2026), for workspace admins: what Meta
// sent to a connection and what became of each event, and the connection's health over time. Read-only.
// It never shows a message or a phone number: the server sends only the kind of each event.

const count = (value: number) => value.toLocaleString("en-IN");

function Pager({ page, pageSize, total, capped, shown, loading, onPage }: { page: number; pageSize: number; total: number; capped?: boolean; shown: number; loading: boolean; onPage: (page: number) => void }) {
    if (total <= pageSize && page <= 1) return null;
    const first = (page - 1) * pageSize + 1;
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>{count(first)} to {count(first + shown - 1)} of {capped ? `more than ${count(total)}` : count(total)}</span>
            <span className="flex gap-2">
                <Button size="sm" variant="outline" disabled={loading || page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
                <Button size="sm" variant="outline" disabled={loading || page * pageSize >= total} onClick={() => onPage(page + 1)}>Next</Button>
            </span>
        </div>
    );
}

export function WhatsAppConnectionLog() {
    const [connection, setConnection] = useState("");
    const [result, setResult] = useState<EventResultFilter>("ALL");
    const [kind, setKind] = useState<EventKindFilter>("ALL");
    const [eventPage, setEventPage] = useState(1);
    const [healthPage, setHealthPage] = useState(1);
    const [log, setLog] = useState<Log | null>(null);
    const [loading, setLoading] = useState(true);
    const [problem, setProblem] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        const params = new URLSearchParams({ events: String(eventPage), health: String(healthPage) });
        if (connection) params.set("connection", connection);
        if (result !== "ALL") params.set("result", result);
        if (kind !== "ALL") params.set("kind", kind);
        apiFetch<Log>(`/communications/whatsapp/connection-log?${params}`, { signal: controller.signal })
            .then((answer) => { if (!controller.signal.aborted) { setLog(answer); setProblem(null); } })
            .catch((error) => { if (!controller.signal.aborted) setProblem(error?.message || "Try again in a moment."); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
    }, [connection, result, kind, eventPage, healthPage, attempt]);

    if (!log) {
        return problem ? <ErrorState variant="inline" title="The connection log couldn't be loaded" description={problem} onRetry={() => setAttempt((value) => value + 1)} />
            : <div role="status" className="space-y-3"><span className="sr-only">Loading the connection log</span><Skeleton className="h-8 w-72" /><Skeleton className="h-64 w-full rounded-xl" /></div>;
    }
    if (!log.connectionId || !log.now) return <EmptyState variant="inline" title="No account connected yet" description="Once a WhatsApp Business account is connected, what Meta sends to it and its health show here." />;

    const { events, health, now } = log;
    const choose = (id: string) => { setConnection(id); setEventPage(1); setHealthPage(1); };
    const narrowed = result !== "ALL" || kind !== "ALL";
    // An event from before its kind was kept (26 Dec 2026) has none to find, and says so in its row.
    const older = events.rows.some((event) => event.kind === KIND_NOT_KEPT);
    return (
        <div aria-busy={loading} className="min-w-0 space-y-4">
            {problem ? <ErrorState variant="inline" title="The connection log couldn't be refreshed" description={problem} onRetry={() => setAttempt((value) => value + 1)} /> : null}
            <div className="flex min-w-0 flex-wrap items-end gap-x-4 gap-y-2">
                {log.connections.length > 1 ? (
                    <div className="grid gap-1">
                        <Label htmlFor="connection-log-account" className="text-xs text-muted-foreground">Account</Label>
                        <OptionSelect id="connection-log-account" className="w-64" value={log.connectionId} onValueChange={choose} options={log.connections.map((item) => ({ value: item.id, label: item.name }))} />
                    </div>
                ) : null}
                <p className="flex min-w-0 flex-wrap items-center gap-2 pb-1 text-sm">
                    <Badge tone={now.tone}>{now.label}</Badge>
                    <span className="text-muted-foreground">
                        {[now.checkedAt ? `Last checked ${formatWorkspaceDateTime(now.checkedAt)}` : null, now.lastEventAt ? `Last event from Meta ${formatWorkspaceDateTime(now.lastEventAt)}` : "No event from Meta yet"].filter(Boolean).join(" · ")}
                    </span>
                </p>
            </div>
            {now.message ? <p role="status" className="text-sm text-status-danger-foreground">{now.message}</p> : null}

            <section aria-labelledby="connection-log-events" className={cn("min-w-0 space-y-2 transition-opacity", loading && "opacity-60")}>
                <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
                    <div className="min-w-0">
                        <h2 id="connection-log-events" className="text-sm font-semibold">Events from Meta</h2>
                        <p className="text-xs text-muted-foreground">Every notice Meta sent in the last {log.eventDays} days: new messages, delivery updates and template reviews. An event keeps its kind and never its content.{older || kind !== "ALL" ? " Events received before the kind was kept don't have one, and choosing a kind leaves them out." : ""}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <OptionSelect aria-label="Kind of event" className="w-56" value={kind} onValueChange={(next) => { setKind((next || "ALL") as EventKindFilter); setEventPage(1); }} options={Object.entries(EVENT_KINDS).map(([value, item]) => ({ value, label: item.label }))} />
                        <OptionSelect aria-label="Show events" className="w-44" value={result} onValueChange={(next) => { setResult((next || "ALL") as EventResultFilter); setEventPage(1); }} options={Object.entries(EVENT_RESULTS).map(([value, label]) => ({ value, label }))} />
                    </div>
                </div>
                {events.rows.length ? (
                    <div className="overflow-hidden rounded-xl border bg-card">
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Received</TableHead><TableHead>Kind</TableHead><TableHead>Result</TableHead><TableHead>Details</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>
                                {events.rows.map((event) => (
                                    <TableRow key={event.id}>
                                        <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(event.at)}</TableCell>
                                        <TableCell className="max-w-72"><span className="block truncate" title={event.kind}>{event.kind}</span></TableCell>
                                        <TableCell><Badge tone={event.tone}>{event.result}</Badge></TableCell>
                                        <TableCell className="max-w-md text-muted-foreground">
                                            <span className="block truncate" title={[event.reason, event.code ? `Code for support: ${event.code}` : null, event.nextTryAt ? `Next try ${formatWorkspaceDateTime(event.nextTryAt)}` : null].filter(Boolean).join(" · ") || undefined}>
                                                {[event.reason, event.tries > 1 && event.result !== "Processed" ? `${count(event.tries)} tries` : null, event.nextTryAt ? `next try ${formatWorkspaceDateTime(event.nextTryAt)}` : null].filter(Boolean).join(" · ") || "—"}
                                                {event.code ? <span className="ml-1 text-xs">({event.code})</span> : null}
                                            </span>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : <EmptyState variant="inline" kind={narrowed ? "no-match" : "empty"} title={narrowed ? "No events like this" : "No events yet"} description={narrowed ? "Choose All kinds and All events to see everything Meta sent." : `Nothing arrived from Meta in the last ${log.eventDays} days.`} />}
                <Pager page={events.page} pageSize={events.pageSize} total={events.total} capped={events.totalIsCapped} shown={events.rows.length} loading={loading} onPage={setEventPage} />
            </section>

            <section aria-labelledby="connection-log-health" className={cn("min-w-0 space-y-2 transition-opacity", loading && "opacity-60")}>
                <div className="min-w-0">
                    <h2 id="connection-log-health" className="text-sm font-semibold">Health over time</h2>
                    <p className="text-xs text-muted-foreground">Each time the connection stopped working or started again, newest first.</p>
                </div>
                {health.rows.length ? (
                    <div className="overflow-hidden rounded-xl border bg-card">
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Health</TableHead><TableHead>What Meta said</TableHead><TableHead>Before</TableHead><TableHead>Found by</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>
                                {health.rows.map((change) => (
                                    <TableRow key={change.id}>
                                        <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(change.at)}</TableCell>
                                        <TableCell><Badge tone={change.tone}>{change.label}</Badge></TableCell>
                                        <TableCell className="max-w-md"><span className="block truncate" title={change.message ?? undefined}>{change.message ?? "—"}</span></TableCell>
                                        <TableCell className="text-muted-foreground">{change.before ?? "—"}</TableCell>
                                        <TableCell className="max-w-56"><span className="block truncate" title={change.by}>{change.by}</span></TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                ) : <EmptyState variant="inline" title="No changes recorded yet" description="Changes are recorded from now on. The line above says how the connection stands today." />}
                <Pager page={health.page} pageSize={health.pageSize} total={health.total} shown={health.rows.length} loading={loading} onPage={setHealthPage} />
            </section>
        </div>
    );
}
