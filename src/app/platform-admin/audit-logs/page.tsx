'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { PageHeader } from "@/components/layout/page-header";
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiFetch } from '@/lib/api';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { formatWorkspaceDateTime, workspaceDateInputToIso, workspaceDateTimeInputToIso } from '@/lib/date-format';
import { channelLabel, countOf, PLATFORM_ACTION_LABELS, plainStatus, platformActionLabel } from '@/lib/display/labels';
import { auditTypeLabel, fieldLabel } from '@/lib/display/audit';
import { StatusBadge } from '@/components/common/status-badge';
import { ErrorState } from '@/components/common/error-state';

// B21: the platform-wide audit trail (platform admin actions, platform-account sign-ins and
// security events, global settings and platform membership). It used to read the workspace audit
// log with no workspace and was always empty. View and filter only; no export.
interface PlatformAuditRow {
    id: string;
    occurredAt: string;
    actorType: string;
    actorUserId: string | null;
    actorName: string | null;
    actorEmail: string | null;
    actorLabel: string | null;
    channel: string;
    action: string;
    outcome: string;
    targetType: string;
    targetId: string | null;
    targetTenantId: string | null;
    targetTenantName: string | null;
    reason: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    metadata: Record<string, unknown> | null;
    sourceIp: string | null;
}

const ACTOR_LABELS: Record<string, string> = {
    PLATFORM_ADMIN: 'Platform admin',
    USER: 'Platform account',
    ANONYMOUS: 'Not signed in',
    SYSTEM: 'System job',
    BOOTSTRAP: 'First-time setup',
    DATABASE: 'Direct database change',
};

const ACTION_OPTIONS = Object.entries(PLATFORM_ACTION_LABELS).sort((a, b) => a[1].localeCompare(b[1]));

function show(value: unknown) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

/** Field-by-field before/after, computed here from the redacted snapshots. */
function changedFields(before: Record<string, unknown> | null, after: Record<string, unknown> | null) {
    const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
    return keys
        .map((key) => ({ key, before: before?.[key], after: after?.[key] }))
        .filter((row) => JSON.stringify(row.before ?? null) !== JSON.stringify(row.after ?? null));
}

export default function PlatformAuditPage() {
    const requestVersion = useRef(0);
    const [rows, setRows] = useState<PlatformAuditRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    // Keyset pages: the cursor for each page visited, so "Newer" goes back exactly.
    const [cursors, setCursors] = useState<(string | null)[]>([null]);
    const [nextCursor, setNextCursor] = useState<string | null>(null);

    const [action, setAction] = useState('');
    const [tenantId, setTenantId] = useState('');
    const [actor, setActor] = useState<{ id: string; name: string } | null>(null);
    const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
    const [outcome, setOutcome] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const cursor = cursors[cursors.length - 1];

    const load = useCallback(async () => {
        const version = ++requestVersion.current;
        setLoading(true);
        setError(null);
        try {
            // 25 a page, like every other list (the server pages; the table doesn't page a second time).
            const params = new URLSearchParams({ limit: '25' });
            if (action) params.set('action', action);
            if (tenantId) params.set('targetTenantId', tenantId);
            if (actor) params.set('actorUserId', actor.id);
            if (outcome) params.set('outcome', outcome);
            if (from) params.set('from', workspaceDateInputToIso(from) ?? '');
            // Through the last moment of the chosen day.
            if (to) params.set('to', workspaceDateTimeInputToIso(`${to}T23:59`)!.replace(/:00\.000Z$/, ':59.999Z'));
            if (cursor) params.set('cursor', cursor);
            const response = await apiFetch(`/platform-admin/audit?${params.toString()}`);
            if (version !== requestVersion.current) return;
            setRows(response.data || []);
            setNextCursor(response.nextCursor ?? null);
        } catch (err: any) {
            if (version !== requestVersion.current) return;
            setError(err.message || "The audit log couldn't be loaded");
        } finally {
            if (version === requestVersion.current) setLoading(false);
        }
    }, [action, tenantId, actor, outcome, from, to, cursor]);

    // Any filter change starts again from the newest entry.
    useEffect(() => { setCursors([null]); }, [action, tenantId, actor, outcome, from, to]);
    useEffect(() => { load(); }, [load]);
    useEffect(() => {
        apiFetch<Array<{ id: string; name: string }>>('/platform-admin/tenants').then((list) => setWorkspaces(Array.isArray(list) ? list : [])).catch(() => setWorkspaces([]));
    }, []);

    const actorName = (row: PlatformAuditRow) => row.actorName || row.actorLabel || ACTOR_LABELS[row.actorType] || 'Someone';
    const filtered = !!(action || tenantId || actor || outcome || from || to);
    const clearFilters = () => { setAction(''); setTenantId(''); setActor(null); setOutcome(''); setFrom(''); setTo(''); };
    const details = (row: PlatformAuditRow) => {
        const changes = changedFields(row.before, row.after);
        if (!changes.length && !row.metadata && !row.sourceIp) return null;
        return (
            <details className="max-w-sm">
                <summary className="cursor-pointer text-xs text-status-info-foreground hover:underline">View details</summary>
                {changes.length > 0 && (
                    <table className="mt-2 w-full text-xs">
                        <thead><tr><th className="pr-2 text-left">Field</th><th className="pr-2 text-left">Before</th><th className="text-left">After</th></tr></thead>
                        <tbody>
                            {changes.map((change) => (
                                <tr key={change.key}>
                                    <td className="pr-2 align-top font-medium">{fieldLabel(change.key)}</td>
                                    <td className="pr-2 align-top break-all">{show(change.before)}</td>
                                    <td className="align-top break-all">{show(change.after)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
                {(row.metadata || row.sourceIp) && (
                    <dl className="mt-2 space-y-0.5 text-xs">
                        {Object.entries(row.metadata ?? {}).map(([key, value]) => <div key={key} className="flex gap-2"><dt className="shrink-0 text-muted-foreground">{fieldLabel(key)}</dt><dd className="min-w-0 break-all">{show(value)}</dd></div>)}
                        {row.sourceIp ? <div className="flex gap-2"><dt className="shrink-0 text-muted-foreground">Network address</dt><dd className="min-w-0 break-all">{row.sourceIp}</dd></div> : null}
                    </dl>
                )}
            </details>
        );
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Audit log" description="Super Admin actions, platform sign-ins, security events and global settings. Entries can't be changed or removed. Each workspace's own changes are in that workspace's audit log." />

            <div role="group" aria-label="Filters" className="mb-3 flex min-w-0 flex-wrap items-center gap-2">
                <Select value={action || '__all__'} onValueChange={(value) => setAction(value === '__all__' ? '' : value)}>
                    <SelectTrigger id="audit-action" aria-label="What happened" className="w-full sm:w-60"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="__all__">Anything that happened</SelectItem>
                        {ACTION_OPTIONS.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                    </SelectContent>
                </Select>
                <Select value={tenantId || '__all__'} onValueChange={(value) => setTenantId(value === '__all__' ? '' : value)}>
                    <SelectTrigger id="audit-tenant" aria-label="Workspace" className="w-full sm:w-52"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="__all__">All workspaces</SelectItem>
                        {workspaces.map((workspace) => <SelectItem key={workspace.id} value={workspace.id}>{workspace.name}</SelectItem>)}
                    </SelectContent>
                </Select>
                <Select value={outcome || '__all__'} onValueChange={(value) => setOutcome(value === '__all__' ? '' : value)}>
                    <SelectTrigger aria-label="Outcome" className="w-full sm:w-40"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="__all__">All outcomes</SelectItem>
                        <SelectItem value="SUCCEEDED">{plainStatus("SUCCEEDED")}</SelectItem>
                        <SelectItem value="DENIED">{plainStatus("DENIED")}</SelectItem>
                        <SelectItem value="FAILED">{plainStatus("FAILED")}</SelectItem>
                    </SelectContent>
                </Select>
                <div className="flex min-w-0 items-center gap-1.5 max-sm:w-full">
                    <label className="shrink-0 text-sm text-muted-foreground max-sm:w-10" htmlFor="audit-from">From</label>
                    <Input id="audit-from" type="date" className="sm:w-36" value={from} onChange={(e) => setFrom(e.target.value)} />
                </div>
                <div className="flex min-w-0 items-center gap-1.5 max-sm:w-full">
                    <label className="shrink-0 text-sm text-muted-foreground max-sm:w-10" htmlFor="audit-to">To</label>
                    <Input id="audit-to" type="date" className="sm:w-36" value={to} onChange={(e) => setTo(e.target.value)} />
                </div>
                {actor ? <span className="text-sm text-muted-foreground">Done by {actor.name}</span> : null}
                {filtered ? <Button variant="ghost" size="sm" onClick={clearFilters}>Clear filters</Button> : null}
            </div>

            <Card className="gap-0 overflow-hidden py-0">
                    {loading ? (
                        <p role="status" className="p-4 text-sm text-muted-foreground">Loading…</p>
                    ) : error ? (
                        <ErrorState description={error} onRetry={load} />
                    ) : rows.length === 0 ? (
                        <p className="p-4 text-sm text-muted-foreground">{filtered ? "No entries match these filters." : "Nothing has been recorded yet."}</p>
                    ) : (
                        <>
                            <ul className="divide-y md:hidden">
                                {rows.map((row) => (
                                    <li key={row.id} className="space-y-1 px-4 py-3 text-sm [overflow-wrap:anywhere]">
                                        <p className="flex flex-wrap items-center gap-2 font-medium">{platformActionLabel(row.action)}{row.outcome !== 'SUCCEEDED' ? <StatusBadge tone="danger" label={plainStatus(row.outcome)} /> : null}</p>
                                        <p className="text-xs text-muted-foreground">{[actorName(row), row.targetTenantName || (row.targetTenantId ? 'A deleted workspace' : 'Platform'), formatWorkspaceDateTime(row.occurredAt)].join(' · ')}</p>
                                        {row.reason ? <p className="text-xs">Reason: {row.reason}</p> : null}
                                        {details(row)}
                                    </li>
                                ))}
                            </ul>
                            <div className="hidden overflow-x-auto md:block">
                                <Table exportName="Platform audit log">
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Time</TableHead>
                                            <TableHead>Done by</TableHead>
                                            <TableHead>What happened</TableHead>
                                            <TableHead>Workspace</TableHead>
                                            <TableHead>About</TableHead>
                                            <TableHead>Reason</TableHead>
                                            <TableHead>Details</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody autoPage={false}>
                                        {rows.map((row) => (
                                            <TableRow key={row.id}>
                                                <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(row.occurredAt, { seconds: true })}</TableCell>
                                                <TableCell className="max-w-56 whitespace-normal break-words">
                                                    {row.actorUserId ? (
                                                        <button type="button" className="rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title="Show only what this person did" onClick={() => setActor({ id: row.actorUserId!, name: actorName(row) })}>{actorName(row)}</button>
                                                    ) : <span className="font-medium">{actorName(row)}</span>}
                                                    <div className="text-xs text-muted-foreground">{[row.actorEmail, channelLabel(row.channel)].filter(Boolean).join(' · ')}</div>
                                                </TableCell>
                                                <TableCell className="min-w-48 whitespace-normal">
                                                    <span className="flex flex-wrap items-center gap-1">{platformActionLabel(row.action)}{row.outcome !== 'SUCCEEDED' && <StatusBadge tone="danger" label={plainStatus(row.outcome)} />}</span>
                                                </TableCell>
                                                <TableCell className="text-sm">{row.targetTenantId ? (row.targetTenantName || 'A deleted workspace') : <span className="text-muted-foreground">Platform</span>}</TableCell>
                                                <TableCell className="text-sm">{auditTypeLabel(row.targetType)}</TableCell>
                                                <TableCell className="max-w-xs whitespace-normal text-sm">{row.reason || '—'}</TableCell>
                                                <TableCell>{details(row) ?? '—'}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-2">
                                <div className="text-sm text-muted-foreground">{countOf(rows.length, "entry", "entries")}, newest first</div>
                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Button variant="outline" size="sm" onClick={() => setCursors((list) => list.slice(0, -1))} disabled={cursors.length === 1}>
                                        <ChevronLeft className="h-4 w-4" />
                                        Newer
                                    </Button>
                                    <Button variant="outline" size="sm" onClick={() => nextCursor && setCursors((list) => [...list, nextCursor])} disabled={!nextCursor}>
                                        Older
                                        <ChevronRight className="h-4 w-4" />
                                    </Button>
                                </div>
                            </div>
                        </>
                    )}
            </Card>
        </div>
    );
}
