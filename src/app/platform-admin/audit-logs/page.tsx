'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { apiFetch } from '@/lib/api';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { FileText, ChevronLeft, ChevronRight } from 'lucide-react';
import { formatWorkspaceDateTime } from '@/lib/date-format';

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
}

const ACTOR_LABELS: Record<string, string> = {
    PLATFORM_ADMIN: 'Platform admin',
    USER: 'Platform account',
    ANONYMOUS: 'Not signed in',
    SYSTEM: 'System job',
    BOOTSTRAP: 'First-time setup',
    DATABASE: 'Direct database change',
};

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
    const [actorUserId, setActorUserId] = useState('');
    const [outcome, setOutcome] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    const appliedAction = useDebouncedValue(action, 350);
    const appliedTenant = useDebouncedValue(tenantId, 350);
    const appliedActor = useDebouncedValue(actorUserId, 350);
    const cursor = cursors[cursors.length - 1];

    const load = useCallback(async () => {
        const version = ++requestVersion.current;
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams({ limit: '50' });
            if (appliedAction.trim()) params.set('action', appliedAction.trim().toUpperCase());
            if (appliedTenant.trim()) params.set('targetTenantId', appliedTenant.trim());
            if (appliedActor.trim()) params.set('actorUserId', appliedActor.trim());
            if (outcome) params.set('outcome', outcome);
            if (from) params.set('from', new Date(`${from}T00:00:00`).toISOString());
            if (to) params.set('to', new Date(`${to}T23:59:59.999`).toISOString());
            if (cursor) params.set('cursor', cursor);
            const response = await apiFetch(`/platform-admin/audit?${params.toString()}`);
            if (version !== requestVersion.current) return;
            setRows(response.data || []);
            setNextCursor(response.nextCursor ?? null);
        } catch (err: any) {
            if (version !== requestVersion.current) return;
            setError(err.message || 'Failed to load the platform audit trail');
        } finally {
            if (version === requestVersion.current) setLoading(false);
        }
    }, [appliedAction, appliedTenant, appliedActor, outcome, from, to, cursor]);

    // Any filter change starts again from the newest entry.
    useEffect(() => { setCursors([null]); }, [appliedAction, appliedTenant, appliedActor, outcome, from, to]);
    useEffect(() => { load(); }, [load]);

    return (
        <div className="@container/audit min-w-0 space-y-6">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div>
                    <h1 className="text-3xl font-bold">Platform audit trail</h1>
                    <p className="text-muted-foreground mt-1">
                        Platform admin actions, platform account sign-ins and security events, global settings and platform admin membership. Entries cannot be changed or removed. History starts when this trail was turned on; each workspace&apos;s own changes stay in that workspace&apos;s audit log.
                    </p>
                </div>
                <FileText className="h-8 w-8 text-muted-foreground" />
            </div>

            <Card>
                <CardHeader>
                    <CardTitle>Filters</CardTitle>
                </CardHeader>
                <CardContent>
                    <div className="grid grid-cols-1 gap-4 @min-[750px]/audit:grid-cols-3">
                        <div>
                            <label className="text-sm font-medium mb-2 block" htmlFor="audit-action">Action</label>
                            <Input id="audit-action" placeholder="e.g. TENANT_SUSPENDED" value={action} onChange={(e) => setAction(e.target.value)} />
                        </div>
                        <div>
                            <label className="text-sm font-medium mb-2 block" htmlFor="audit-tenant">Workspace ID</label>
                            <Input id="audit-tenant" placeholder="Workspace the action affected" value={tenantId} onChange={(e) => setTenantId(e.target.value)} />
                        </div>
                        <div>
                            <label className="text-sm font-medium mb-2 block" htmlFor="audit-actor">Done by (user ID)</label>
                            <Input id="audit-actor" placeholder="User ID" value={actorUserId} onChange={(e) => setActorUserId(e.target.value)} />
                        </div>
                        <div>
                            <label className="text-sm font-medium mb-2 block">Outcome</label>
                            <Select value={outcome || '__all__'} onValueChange={(value) => setOutcome(value === '__all__' ? '' : value)}>
                                <SelectTrigger aria-label="Outcome filter" className="w-full">
                                    <SelectValue placeholder="All outcomes" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__all__">All outcomes</SelectItem>
                                    <SelectItem value="SUCCEEDED">Succeeded</SelectItem>
                                    <SelectItem value="DENIED">Denied</SelectItem>
                                    <SelectItem value="FAILED">Failed</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div>
                            <label className="text-sm font-medium mb-2 block" htmlFor="audit-from">From</label>
                            <Input id="audit-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
                        </div>
                        <div>
                            <label className="text-sm font-medium mb-2 block" htmlFor="audit-to">To</label>
                            <Input id="audit-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
                        </div>
                    </div>
                </CardContent>
            </Card>

            <Card>
                <CardContent className="p-0">
                    {loading ? (
                        <div className="p-8 text-center text-muted-foreground">Loading the platform audit trail...</div>
                    ) : error ? (
                        <div className="p-8 text-center">
                            <p className="text-destructive mb-4">{error}</p>
                            <Button onClick={load}>Try again</Button>
                        </div>
                    ) : rows.length === 0 ? (
                        <div className="p-8 text-center text-muted-foreground">No entries match these filters.</div>
                    ) : (
                        <>
                            <div className="overflow-x-auto">
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Time</TableHead>
                                            <TableHead>Done by</TableHead>
                                            <TableHead>Action</TableHead>
                                            <TableHead>Workspace</TableHead>
                                            <TableHead>Target</TableHead>
                                            <TableHead>Reason</TableHead>
                                            <TableHead>Details</TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {rows.map((row) => {
                                            const changes = changedFields(row.before, row.after);
                                            return (
                                                <TableRow key={row.id}>
                                                    <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(row.occurredAt, { seconds: true })}</TableCell>
                                                    <TableCell>
                                                        <div className="font-medium">{row.actorName || row.actorLabel || ACTOR_LABELS[row.actorType] || row.actorType}</div>
                                                        <div className="text-xs text-muted-foreground">{row.actorEmail || ACTOR_LABELS[row.actorType] || '—'} · {row.channel}</div>
                                                    </TableCell>
                                                    <TableCell>
                                                        <div className="flex flex-wrap items-center gap-1">
                                                            <Badge variant="outline">{row.action}</Badge>
                                                            {row.outcome !== 'SUCCEEDED' && <Badge variant="destructive">{row.outcome}</Badge>}
                                                        </div>
                                                    </TableCell>
                                                    <TableCell>
                                                        {row.targetTenantId ? (
                                                            <span className="text-sm">{row.targetTenantName || row.targetTenantId}</span>
                                                        ) : (
                                                            <span className="text-xs text-muted-foreground">Platform</span>
                                                        )}
                                                    </TableCell>
                                                    <TableCell className="text-sm">{row.targetType}</TableCell>
                                                    <TableCell className="max-w-xs text-sm">{row.reason || '—'}</TableCell>
                                                    <TableCell>
                                                        {changes.length || row.metadata ? (
                                                            <details className="max-w-sm">
                                                                <summary className="cursor-pointer text-xs text-status-info-foreground hover:underline">View details</summary>
                                                                {changes.length > 0 && (
                                                                    <table className="mt-2 w-full text-xs">
                                                                        <thead><tr><th className="pr-2 text-left">Field</th><th className="pr-2 text-left">Before</th><th className="text-left">After</th></tr></thead>
                                                                        <tbody>
                                                                            {changes.map((change) => (
                                                                                <tr key={change.key}>
                                                                                    <td className="pr-2 align-top font-medium">{change.key}</td>
                                                                                    <td className="pr-2 align-top break-all">{show(change.before)}</td>
                                                                                    <td className="align-top break-all">{show(change.after)}</td>
                                                                                </tr>
                                                                            ))}
                                                                        </tbody>
                                                                    </table>
                                                                )}
                                                                {row.metadata && (
                                                                    <pre className="mt-2 text-xs bg-muted p-2 rounded overflow-x-auto">{JSON.stringify(row.metadata, null, 2)}</pre>
                                                                )}
                                                            </details>
                                                        ) : '—'}
                                                    </TableCell>
                                                </TableRow>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-6 py-4 border-t">
                                <div className="text-sm text-muted-foreground">Showing {rows.length} entries, newest first</div>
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
                </CardContent>
            </Card>
        </div>
    );
}
