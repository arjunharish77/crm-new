"use client";

import { Table } from "@/components/ui/table";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ColumnDef } from "@tanstack/react-table";
import { CircleCheck, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataTable } from "@/components/ui/data-table";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import { StatusBadge } from "@/components/common/status-badge";
import { HEALTH_QUEUES, healthPart, overallHealth, type SystemHealth } from "@/lib/display/system-health";
import { errorWords, jobLabel } from "./words";

// GET /api/platform-admin/jobs/dead-letter: background jobs that failed on their last retry
// (see job-dead-letter.ts). The endpoint is read-only, so there is no retry or discard here --
// this is for spotting and diagnosing failures.
type DeadLetterRow = {
    id: string;
    queueName: string;
    jobName: string;
    jobId: string;
    tenantId: string | null;
    payload: unknown;
    errorMessage: string | null;
    attemptsMade: number;
    failedAt: string;
};

type TenantSummary = { id: string; name: string };

// Round-2 plan O5: database, Redis, worker heartbeats and queue backlog at a glance.
// Without `health` the same card is drawn, so the table under it doesn't jump when the answer comes
// (UI review 23 Dec 2026, S2): with placeholders of the same size while the first answer is on its
// way, and with "Not known" in every place when it couldn't be read (`failed`).
function SystemHealthPanel({ health, failed = false }: { health?: SystemHealth; failed?: boolean }) {
    const overall = health ? overallHealth(health) : null;
    const loading = !health && !failed;
    // As tall and about as wide as a status pill.
    const pill = failed ? <StatusBadge tone="neutral">Not known</StatusBadge> : <Skeleton className="h-[22px] w-16 rounded-full" />;
    const part = (value: string | undefined) => { if (value === undefined) return pill; const shown = healthPart(value); return <StatusBadge tone={shown.tone}>{shown.label}</StatusBadge>; };
    const age = (iso: string | null | undefined) => {
        if (!iso) return "Never";
        const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
        return seconds < 90 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
    };
    return (
        <Card role="region" aria-labelledby="system-health-title" aria-busy={loading || undefined} className="mb-3 gap-0">
            <CardContent className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                    <h2 id="system-health-title" className="text-sm font-semibold">System health</h2>
                    {overall ? <StatusBadge tone={overall.tone}>{overall.label}</StatusBadge> : failed ? pill : <>{pill}<span className="sr-only" role="status">Checking system health</span></>}
                    {health?.version ? <span className="text-xs text-muted-foreground">Version {health.version}</span> : null}
                </div>
                {failed ? <p role="alert" className="text-sm">System health couldn&apos;t be read. Use Refresh to try again.</p> : null}
                {overall && overall.reasons.length > 0 ? (
                    <ul className="space-y-0.5 text-sm">{overall.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
                ) : null}
                <dl className="flex flex-wrap gap-x-6 gap-y-1.5 text-sm">
                    <div className="flex items-center gap-2"><dt className="text-muted-foreground">Database</dt><dd>{part(health?.database)}</dd></div>
                    <div className="flex items-center gap-2"><dt className="text-muted-foreground">Redis</dt><dd>{part(health?.redis)}</dd></div>
                    <div className="flex items-center gap-2"><dt className="text-muted-foreground">Background worker</dt><dd>{part(health?.worker)}</dd></div>
                    <div className="flex items-center gap-2"><dt className="text-muted-foreground">Failed in the last 24 hours</dt><dd className="font-medium tabular-nums">{health ? health.failedLastDay ?? "Not known" : failed ? "Not known" : <Skeleton className="h-4 w-6" />}</dd></div>
                </dl>
                <div className="min-w-0 overflow-x-auto">
                    <Table exportName="Queues" data-phone-cards>
                        <thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1 font-normal">Queue</th><th className="py-1 font-normal">Worker last seen</th><th className="py-1 text-right font-normal">Waiting</th><th className="py-1 text-right font-normal">Running</th><th className="py-1 text-right font-normal">Scheduled</th><th className="py-1 text-right font-normal">Failed (kept)</th></tr></thead>
                        <tbody>
                            {HEALTH_QUEUES.map((name) => {
                                const counts = health?.queues?.[name];
                                return (
                                    <tr key={name} className="border-t">
                                        <td className="py-1">{queueLabel(`crm-jobs-${name}`)}</td>
                                        <td className="py-1 text-muted-foreground">{health ? age(health.heartbeats?.[name]) : failed ? "—" : <Skeleton className="h-4 w-16" />}</td>
                                        <td className="py-1 text-right tabular-nums">{counts?.waiting ?? "—"}</td>
                                        <td className="py-1 text-right tabular-nums">{counts?.active ?? "—"}</td>
                                        <td className="py-1 text-right tabular-nums">{counts?.delayed ?? "—"}</td>
                                        <td className="py-1 text-right tabular-nums">{counts?.failed ?? "—"}</td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </Table>
                </div>
            </CardContent>
        </Card>
    );
}

const ALL = "all";
const LIMIT = 200;

// Mirrors QUEUE_NAME_BY_CLASS in src/lib/server/job-registry.ts (server-only module).
const QUEUES: Array<{ value: string; label: string }> = [
    { value: "crm-jobs-realtime", label: "Realtime" },
    { value: "crm-jobs-operational", label: "Operational" },
    { value: "crm-jobs-heavy", label: "Heavy (exports, imports, reports)" },
    { value: "crm-jobs-ml", label: "Machine learning" },
];

function queueLabel(name: string) {
    return QUEUES.find((queue) => queue.value === name)?.label ?? humanizeEnum(name.replace(/^crm-jobs-/, ""));
}

function formatPayload(value: unknown) {
    if (value === null || value === undefined) return "";
    try {
        return typeof value === "string" ? value : JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

export default function FailedJobsPage() {
    const [rows, setRows] = useState<DeadLetterRow[]>([]);
    const [tenants, setTenants] = useState<TenantSummary[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [queueName, setQueueName] = useState<string>(ALL);
    const [tenantId, setTenantId] = useState<string>(ALL);
    const [selected, setSelected] = useState<DeadLetterRow | null>(null);
    // undefined: the first answer hasn't arrived (a placeholder card holds its place); null: it couldn't be read (the card says so).
    const [health, setHealth] = useState<SystemHealth | null | undefined>(undefined);

    const load = useCallback(() => {
        setLoading(true);
        setLoadError(null);
        apiFetch<SystemHealth>("/platform-admin/health").then(setHealth).catch(() => setHealth(null));
        const params = new URLSearchParams({ limit: String(LIMIT) });
        if (queueName !== ALL) params.set("queueName", queueName);
        if (tenantId !== ALL) params.set("tenantId", tenantId);
        apiFetch<{ rows: DeadLetterRow[]; total: number }>(`/platform-admin/jobs/dead-letter?${params.toString()}`)
            .then((data) => setRows(Array.isArray(data?.rows) ? data.rows : []))
            .catch((error: { message?: string }) => setLoadError(error?.message || "The failed jobs couldn't be loaded."))
            .finally(() => setLoading(false));
    }, [queueName, tenantId]);

    useEffect(() => { load(); }, [load]);

    useEffect(() => {
        // Only used to show workspace names; ids are shown when this fails.
        apiFetch<TenantSummary[]>("/platform-admin/tenants")
            .then((data) => setTenants(Array.isArray(data) ? data : []))
            .catch(() => setTenants([]));
    }, []);

    const tenantName = useCallback((id: string | null) => {
        if (!id) return "No workspace";
        return tenants.find((tenant) => tenant.id === id)?.name ?? id;
    }, [tenants]);

    // The picker for which columns to show reads a column's id when its heading isn't plain text,
    // so the right-aligned "Attempts" column carries a readable id (it used to say "attemptsMade").
    const columns = useMemo<ColumnDef<DeadLetterRow, any>[]>(() => [
        {
            accessorKey: "jobName", header: "Job", size: 260,
            cell: ({ row }) => (
                <div className="min-w-0">
                    <span className="block truncate font-medium">{jobLabel(row.original.jobName)}</span>
                    <span className="block truncate font-mono text-xs text-muted-foreground" title={`Job id ${row.original.jobId}`}>{row.original.jobName}</span>
                </div>
            ),
        },
        { accessorKey: "queueName", header: "Queue", size: 160, cell: ({ row }) => <span className="text-muted-foreground">{queueLabel(row.original.queueName)}</span> },
        { accessorKey: "tenantId", header: "Workspace", size: 180, cell: ({ row }) => <span className="block truncate">{tenantName(row.original.tenantId)}</span> },
        {
            accessorKey: "errorMessage", header: "What went wrong", size: 320,
            cell: ({ row }) => {
                const error = errorWords(row.original.errorMessage);
                return (
                    <div className="min-w-0" title={row.original.errorMessage ?? undefined}>
                        <span className={error.code || row.original.errorMessage ? "block truncate" : "block truncate text-muted-foreground"}>{error.text}</span>
                        {error.code ? <span className="block truncate font-mono text-xs text-muted-foreground">{error.code}</span> : null}
                    </div>
                );
            },
        },
        { id: "Attempts", accessorFn: (row) => row.attemptsMade, header: () => <span className="block text-right">Attempts</span>, size: 90, cell: ({ row }) => <span className="block text-right tabular-nums">{row.original.attemptsMade}</span> },
        { accessorKey: "failedAt", header: "Failed", size: 170, cell: ({ row }) => <span className="text-muted-foreground">{formatWorkspaceDateTime(row.original.failedAt)}</span> },
    ], [tenantName]);

    const filtered = queueName !== ALL || tenantId !== ALL;
    const payload = selected ? formatPayload(selected.payload) : "";

    return (
        <div className="min-w-0">
            <PageHeader
                title="Failed jobs"
                description="Background jobs that failed on every retry. Use this to find what broke; jobs can't be retried from here."
                meta={loading || loadError ? undefined : <span className="tabular-nums">{rows.length >= LIMIT ? `Latest ${formatCount(LIMIT)}` : `${formatCount(rows.length)} failed`}</span>}
                secondaryActions={<Button variant="outline" onClick={load} disabled={loading}><RefreshCw className="size-4" />Refresh</Button>}
            />
            <SystemHealthPanel health={health ?? undefined} failed={health === null} />
            {loadError ? <ErrorState description={loadError} onRetry={load} /> : (
                <DataTable
                    storageKey="platform-admin-failed-jobs-table"
                    data={rows}
                    columns={columns}
                    loading={loading}
                    getRowId={(row) => row.id}
                    onRowClick={setSelected}
                    clientSort
                    toolbarActions={
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <Select value={queueName} onValueChange={setQueueName}>
                                <SelectTrigger className="w-full sm:w-56" aria-label="Queue"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={ALL}>All queues</SelectItem>
                                    {QUEUES.map((queue) => <SelectItem key={queue.value} value={queue.value}>{queue.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            <Select value={tenantId} onValueChange={setTenantId}>
                                <SelectTrigger className="w-full sm:w-56" aria-label="Workspace"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value={ALL}>All workspaces</SelectItem>
                                    {tenants.map((tenant) => <SelectItem key={tenant.id} value={tenant.id}>{tenant.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            {filtered && <Button variant="ghost" size="sm" onClick={() => { setQueueName(ALL); setTenantId(ALL); }}>Clear filters</Button>}
                        </div>
                    }
                    mobileCard={(row) => (
                        <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2"><span className="truncate font-medium">{jobLabel(row.jobName)}</span><span className="shrink-0 text-xs text-muted-foreground">{formatWorkspaceDateTime(row.failedAt)}</span></div>
                            <div className="truncate text-xs">{errorWords(row.errorMessage).text}</div>
                            <div className="text-xs text-muted-foreground">{queueLabel(row.queueName)} · {tenantName(row.tenantId)}</div>
                        </div>
                    )}
                    emptyState={filtered
                        ? { title: "No failed jobs match", description: "Try another queue or workspace.", kind: "no-match" }
                        : { icon: <CircleCheck />, title: "No failed jobs", description: "Jobs that fail on every retry show up here." }}
                />
            )}

            <StandardDialog
                open={!!selected}
                onClose={() => setSelected(null)}
                title={selected ? jobLabel(selected.jobName) : "Failed job"}
                subtitle={selected ? `Failed ${formatWorkspaceDateTime(selected.failedAt)}` : undefined}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setSelected(null)}>Close</Button>}
            >
                {selected && (
                    <div className="space-y-3 py-2">
                        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-2">
                            <div><dt className="text-xs text-muted-foreground">Queue</dt><dd>{queueLabel(selected.queueName)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Workspace</dt><dd className="break-words">{tenantName(selected.tenantId)}{selected.tenantId ? <span className="block break-all font-mono text-xs text-muted-foreground">{selected.tenantId}</span> : null}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Attempts</dt><dd className="tabular-nums">{selected.attemptsMade}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Job name (for support)</dt><dd className="break-all font-mono text-xs">{selected.jobName}</dd></div>
                            <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">Job id (for support)</dt><dd className="break-all font-mono text-xs">{selected.jobId}</dd></div>
                        </dl>
                        <div className="space-y-1">
                            <p className="text-xs text-muted-foreground">What went wrong</p>
                            <p className="text-sm">{errorWords(selected.errorMessage).text}</p>
                            {selected.errorMessage ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted p-2 text-xs">{selected.errorMessage}</pre> : null}
                        </div>
                        {payload && (
                            <div className="space-y-1">
                                <p className="text-xs text-muted-foreground">Data the job was given</p>
                                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted p-2 text-xs">{payload}</pre>
                            </div>
                        )}
                    </div>
                )}
            </StandardDialog>
        </div>
    );
}
