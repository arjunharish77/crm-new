'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { StandardDialog } from '@/components/common/standard-dialog';
import { FlaskConical, Play, CheckCircle2, MinusCircle, XCircle, Loader2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { automationStepName, describeAutomationStep } from '@/lib/automation-run-errors';
import { RecordPicker } from '@/components/common/record-picker';

interface TestDialogProps {
    open: boolean;
    onClose: () => void;
    automationId: string;
    automationName: string;
    /** What starts this automation: the kind of record the window offers first. */
    startsFrom?: TestEntity;
}

type TestEntity = 'LEAD' | 'OPPORTUNITY' | 'APPLICATION';
const ENTITIES = { LEAD: { label: 'Lead', picker: 'lead' }, OPPORTUNITY: { label: 'Opportunity', picker: 'opportunity' }, APPLICATION: { label: 'Application', picker: 'application' } } as const;

export function TestWorkflowDialog({ open, onClose, automationId, automationName, startsFrom = 'LEAD' }: TestDialogProps) {
    const [entityType, setEntityType] = useState<TestEntity>(startsFrom);
    useEffect(() => { setEntityType(startsFrom); setEntityId(''); }, [startsFrom]);
    const [entityId, setEntityId] = useState('');
    const [testing, setTesting] = useState(false);
    const [testResults, setTestResults] = useState<any>(null);

    const runTest = async () => {
        if (!entityId) return;

        setTesting(true);
        setTestResults(null);

        try {
            const data = await apiFetch(`/automation-v2/${automationId}/test`, {
                method: 'POST',
                body: JSON.stringify({
                    entityType,
                    entityId,
                }),
            });
            setTestResults(data);
        } catch (error: any) {
            setTestResults({
                success: false,
                error: error.message || 'Failed to run test',
                log: [],
            });
        } finally {
            setTesting(false);
        }
    };

    const handleClose = () => {
        onClose();
        setTestResults(null);
        setEntityId('');
    };

    return (
        <StandardDialog
            open={open}
            onClose={handleClose}
            title="Test workflow"
            subtitle={automationName}
            icon={<FlaskConical className="size-5" />}
            maxWidth="md"
        >
            <p className="mb-3 text-sm text-muted-foreground">
                See which steps this automation would take for one record. Nothing is changed or sent.
            </p>

            <div className="mb-3 space-y-3 rounded-lg border bg-muted/30 p-4">
                <div className="space-y-2">
                    <Label>Kind of record</Label>
                    <Select
                        value={entityType}
                        onValueChange={(value) => {
                            setEntityType(value as any);
                            setEntityId('');
                            setTestResults(null);
                        }}
                    >
                        <SelectTrigger aria-label="Kind of record" className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="LEAD">Lead</SelectItem>
                            <SelectItem value="OPPORTUNITY">Opportunity</SelectItem>
                            {startsFrom === 'APPLICATION' ? <SelectItem value="APPLICATION">Application</SelectItem> : null}
                        </SelectContent>
                    </Select>
                </div>
                <div className="space-y-2">
                    <Label htmlFor="test-workflow-record">{ENTITIES[entityType].label}</Label>
                    <RecordPicker key={entityType} id="test-workflow-record" entity={ENTITIES[entityType].picker} value={entityId || null} onChange={(id) => { setEntityId(id ?? ''); setTestResults(null); }} placeholder="Search for a record" />
                </div>
                <Button onClick={runTest} disabled={testing || !entityId} className="w-full">
                    {testing ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                    {testing ? 'Testing…' : 'Run test'}
                </Button>
            </div>

            {testResults && (
                <div>
                    <div className="mb-3 flex items-center gap-3">
                        <div className="h-px flex-1 bg-border" />
                        <span className="text-xs font-semibold text-muted-foreground">Test results</span>
                        <div className="h-px flex-1 bg-border" />
                    </div>

                    <Alert variant={testResults.success ? 'default' : 'destructive'} className="mb-3">
                        {testResults.success ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
                        <AlertTitle>{testResults.success ? 'Test finished' : 'Test failed'}</AlertTitle>
                        <AlertDescription>
                            {testResults.error || 'These are the steps it would take for this record.'}
                        </AlertDescription>
                    </Alert>

                    {testResults.log && testResults.log.length > 0 && (
                        <div className="overflow-hidden rounded-lg border">
                            <div className="border-b bg-muted/50 px-3 py-2">
                                <span className="text-sm font-semibold">Steps</span>
                            </div>
                            <div className="max-h-[300px] overflow-y-auto">
                                {testResults.log.map((entry: any, idx: number) => (
                                    <div
                                        key={idx}
                                        className={`flex gap-3 p-3 ${idx < testResults.log.length - 1 ? 'border-b' : ''}`}
                                    >
                                        <div className="mt-0.5">
                                            {entry.status === 'FAILED' ? <XCircle className="size-4 text-destructive" />
                                                : entry.status === 'COMPLETED' ? <CheckCircle2 className="size-4 text-primary" />
                                                    : <MinusCircle className="size-4 text-muted-foreground" />}
                                        </div>
                                        <div className="min-w-0">
                                            <div className="text-sm font-medium">{automationStepName(entry)}</div>
                                            {describeAutomationStep(entry) ? <div className="mt-0.5 break-words text-xs text-muted-foreground">{describeAutomationStep(entry)}</div> : null}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            )}
        </StandardDialog>
    );
}
