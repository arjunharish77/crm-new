'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { StandardDialog } from '@/components/common/standard-dialog';
import { UserPlus, Play, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { RecordMultiPicker } from '@/components/common/record-picker';
import { pickerEntity } from '@/lib/pick-record';

interface EnrollDialogProps {
    open: boolean;
    onClose: () => void;
    automationId: string;
    automationName: string;
    defaultEntityType?: 'LEAD' | 'OPPORTUNITY';
}

// Runs this Automation's own workflow steps directly for a hand-picked batch of existing
// records, bypassing normal trigger matching -- enrollment IS the trigger. Synchronous, same
// as the Test dialog, so the result comes back in the same request/response cycle.
export function EnrollRecordsDialog({ open, onClose, automationId, automationName, defaultEntityType }: EnrollDialogProps) {
    const [entityType, setEntityType] = useState<'LEAD' | 'OPPORTUNITY'>(defaultEntityType ?? 'LEAD');
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [enrolling, setEnrolling] = useState(false);
    const [result, setResult] = useState<any>(null);
    const [jobs, setJobs] = useState<any[]>([]);

    useEffect(() => {
        if (!open) return;
        apiFetch<any[]>(`/automation-v2/${automationId}/enrollment-jobs`).then((data) => setJobs(Array.isArray(data) ? data : [])).catch(() => setJobs([]));
    }, [open, automationId]);

    useEffect(() => {
        if (defaultEntityType) setEntityType(defaultEntityType);
    }, [defaultEntityType]);

    const enroll = async () => {
        if (!selectedIds.length) return;
        setEnrolling(true);
        setResult(null);
        try {
            const data = await apiFetch(`/automation-v2/${automationId}/enroll`, {
                method: 'POST',
                body: JSON.stringify({ entityType, recordIds: selectedIds }),
            });
            setResult(data);
            setSelectedIds([]);
            apiFetch<any[]>(`/automation-v2/${automationId}/enrollment-jobs`).then((jobsData) => setJobs(Array.isArray(jobsData) ? jobsData : [])).catch(() => undefined);
        } catch (error: any) {
            setResult({ status: 'FAILED', error: error.message || 'Failed to enroll records' });
        } finally {
            setEnrolling(false);
        }
    };

    const handleClose = () => {
        onClose();
        setResult(null);
        setSelectedIds([]);
    };

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title="Enroll records"
            subtitle={automationName}
            icon={<UserPlus className="size-5" />}
            maxWidth="md"
        >
            <p className="mb-3 text-sm text-muted-foreground">
                Runs this automation&apos;s workflow directly for the records you pick, whether or not they&apos;d normally match its trigger.
            </p>

            <div className="mb-3 space-y-3 rounded-lg border bg-muted/30 p-4">
                <div className="space-y-2">
                    <Label>Entity type</Label>
                    <Select value={entityType} onValueChange={(value) => { setEntityType(value as any); setSelectedIds([]); setResult(null); }}>
                        <SelectTrigger aria-label="Entity type" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="LEAD">Lead</SelectItem>
                            <SelectItem value="OPPORTUNITY">Opportunity</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
                <div className="space-y-2">
                    <Label htmlFor="enroll-records-picker">{entityType === 'LEAD' ? 'Leads' : 'Opportunities'} ({selectedIds.length} selected)</Label>
                    <RecordMultiPicker key={entityType} id="enroll-records-picker" entity={pickerEntity(entityType)} value={selectedIds} onChange={setSelectedIds} max={500} />
                </div>
                <Button onClick={enroll} disabled={enrolling || selectedIds.length === 0} className="w-full">
                    {enrolling ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                    {enrolling ? 'Enrolling…' : `Enroll ${selectedIds.length || ''} Record${selectedIds.length === 1 ? '' : 's'}`}
                </Button>
            </div>

            {result && (
                <Alert variant={result.status === 'COMPLETED' ? 'default' : result.status === 'COMPLETED_WITH_ERRORS' ? 'destructive' : 'destructive'} className="mb-3">
                    {result.status === 'COMPLETED' ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
                    <AlertTitle>{result.error ? 'Enrollment Failed' : `Enrolled ${result.succeeded}/${result.totalRecords}`}</AlertTitle>
                    <AlertDescription>
                        {result.error || (result.failed > 0 ? `${result.failed} record(s) failed -- see enrollment history below.` : 'All records processed successfully.')}
                    </AlertDescription>
                </Alert>
            )}

            {jobs.length > 0 && (
                <div>
                    <div className="mb-2 flex items-center gap-3">
                        <div className="h-px flex-1 bg-border" />
                        <span className="text-xs font-semibold text-muted-foreground">Enrollment history</span>
                        <div className="h-px flex-1 bg-border" />
                    </div>
                    <div className="max-h-40 space-y-1 overflow-y-auto">
                        {jobs.map((job) => (
                            <div key={job.id} className="flex items-center justify-between rounded-md border px-3 py-1.5 text-xs">
                                <span>{job.entityType} &middot; {job.totalRecords} records</span>
                                <div className="flex items-center gap-2">
                                    <span className="text-muted-foreground">{job.succeeded} ok, {job.failed} failed</span>
                                    <Badge variant={job.status === 'COMPLETED' ? 'outline' : 'destructive'} className="rounded-md">{job.status}</Badge>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </StandardDialog>
    );
}
