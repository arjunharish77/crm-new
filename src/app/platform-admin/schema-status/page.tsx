'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, RefreshCw, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Section } from '@/components/common/section';
import { StatusBadge } from '@/components/common/status-badge';
import { StatCard } from '@/components/dashboard/stat-card';
import type { StatusTone } from '@/lib/display/status';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { PageHeader } from '@/components/layout/page-header';
import { ErrorState } from '@/components/common/error-state';
import { apiFetch } from '@/lib/api';
import { formatWorkspaceDateTime } from '@/lib/date-format';
import { countOf, plainStatus } from '@/lib/display/labels';

interface MigrationStatusEntry {
    id: string;
    status: 'APPLIED' | 'FAILED' | 'PENDING';
    appliedAt: string | null;
    error: string | null;
}

interface MigrationStatusReport {
    entries: MigrationStatusEntry[];
    totals: { applied: number; pending: number; failed: number };
    schemaMigrationTableExists: boolean;
    schemaMdStale: boolean;
    newestMigrationFile: string | null;
}

const STATUS_TONE: Record<string, StatusTone> = { APPLIED: 'success', PENDING: 'warning', FAILED: 'danger' };

export default function SchemaStatusPage() {
    const [report, setReport] = useState<MigrationStatusReport | null>(null);
    const [loading, setLoading] = useState(true);

    const fetchStatus = async () => {
        setLoading(true);
        setReport(null);
        try {
            const data = await apiFetch<MigrationStatusReport>('/platform-admin/schema-status');
            setReport(data);
        } catch {
            // handled by empty state below
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchStatus();
    }, []);

    return (
        <div className="@container/schema min-w-0">
            <PageHeader title="Schema" description="Which database updates are applied, waiting or failed." secondaryActions={<Button variant="outline" onClick={fetchStatus} disabled={loading}><RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />Refresh</Button>} />
            {loading && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
            {!loading && !report && <ErrorState description="The database updates couldn't be loaded." onRetry={fetchStatus} />}

            {report && (
                <div className="space-y-3">
                    {!report.schemaMigrationTableExists && (
                        <Alert variant="destructive">
                            <XCircle />
                            <AlertDescription>
                                This database has no record of its updates yet. Run the database update script once.
                            </AlertDescription>
                        </Alert>
                    )}
                    {report.totals.failed > 0 && (
                        <Alert variant="destructive">
                            <XCircle />
                            <AlertDescription>{countOf(report.totals.failed, "database update")} failed. The list below shows why.</AlertDescription>
                        </Alert>
                    )}
                    {report.totals.pending > 0 && (
                        <Alert>
                            <AlertTriangle className="text-status-warning-foreground" />
                            <AlertDescription>{countOf(report.totals.pending, "database update")} still {report.totals.pending === 1 ? "has" : "have"} to be applied.</AlertDescription>
                        </Alert>
                    )}
                    {report.schemaMdStale && (
                        <Alert>
                            <AlertTriangle className="text-status-warning-foreground" />
                            <AlertDescription>
                                The developers&apos; description of the database is older than the newest update ({report.newestMigrationFile}). This doesn&apos;t affect the CRM; a developer can export it again.
                            </AlertDescription>
                        </Alert>
                    )}
                    {report.totals.failed === 0 && report.totals.pending === 0 && !report.schemaMdStale && report.schemaMigrationTableExists && (
                        <Alert variant="info">
                            <CheckCircle2 className="text-status-success-foreground" />
                            <AlertDescription>Every database update is applied.</AlertDescription>
                        </Alert>
                    )}

                    <div className="grid gap-3 @min-[550px]/schema:grid-cols-3">
                        <StatCard title="Applied" value={report.totals.applied} icon={<CheckCircle2 />} />
                        <StatCard title="Waiting to be applied" value={report.totals.pending} icon={<Clock />} />
                        <StatCard title="Failed" value={report.totals.failed} icon={<XCircle />} />
                    </div>

                    <Section title="Database updates" description={`${countOf(report.entries.length, "update")}, newest first.`}>
                        <div className="min-w-0 overflow-x-auto">
                            <Table exportName="Database changes" data-phone-cards>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Update file</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead>Applied on</TableHead>
                                        <TableHead>Why it failed</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {[...report.entries].reverse().map((entry) => (
                                        <TableRow key={entry.id}>
                                            <TableCell className="font-mono text-xs">{entry.id}</TableCell>
                                            <TableCell><StatusBadge tone={STATUS_TONE[entry.status] ?? 'neutral'} label={plainStatus(entry.status)} /></TableCell>
                                            <TableCell className="text-xs text-muted-foreground">
                                                {entry.appliedAt ? formatWorkspaceDateTime(entry.appliedAt, { seconds: true }) : '—'}
                                            </TableCell>
                                            <TableCell className={entry.error ? 'whitespace-normal text-xs text-destructive' : 'text-xs text-muted-foreground'}>{entry.error || '—'}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    </Section>
                </div>
            )}
        </div>
    );
}
