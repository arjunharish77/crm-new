"use client";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { statusDisplay } from "@/lib/display/status";

type Priority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";
type PolicyRow = { firstActionMinutes: string; completionMinutes: string; isActive: boolean };
type Rows = Record<Priority, PolicyRow>;

const PRIORITIES: Priority[] = ["URGENT", "HIGH", "MEDIUM", "LOW"];

function toRow(policy?: any): PolicyRow {
    return {
        firstActionMinutes: policy?.firstActionMinutes != null ? String(policy.firstActionMinutes) : "",
        completionMinutes: policy?.completionMinutes != null ? String(policy.completionMinutes) : "",
        isActive: policy?.isActive ?? true,
    };
}

function toRows(policies: any[]): Rows {
    return Object.fromEntries(PRIORITIES.map((priority) => [priority, toRow(policies.find((policy) => policy.priority === priority))])) as Rows;
}

export default function TaskSlaPoliciesSettingsPage() {
    const [saved, setSaved] = useState<Rows>(() => toRows([]));
    const [draft, setDraft] = useState<Rows>(() => toRows([]));
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [loadError, setLoadError] = useState(false);
    const [retryKey, setRetryKey] = useState(0);

    useEffect(() => {
        setLoading(true);
        setLoadError(false);
        apiFetch("/settings/task-sla-policies")
            .then((data) => { const rows = toRows(Array.isArray(data) ? data : []); setSaved(rows); setDraft(rows); })
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    }, [retryKey]);

    const changed = useMemo(() => PRIORITIES.filter((priority) => JSON.stringify(saved[priority]) !== JSON.stringify(draft[priority])), [saved, draft]);
    const updateRow = (priority: Priority, patch: Partial<PolicyRow>) => setDraft((current) => ({ ...current, [priority]: { ...current[priority], ...patch } }));

    // One save for the page; only the priorities that changed are sent.
    const save = async () => {
        setSaving(true);
        const failed: string[] = [];
        for (const priority of changed) {
            const row = draft[priority];
            try {
                const result = await apiFetch("/settings/task-sla-policies", {
                    method: "POST",
                    body: JSON.stringify({
                        priority,
                        firstActionMinutes: row.firstActionMinutes ? Number(row.firstActionMinutes) : null,
                        completionMinutes: row.completionMinutes ? Number(row.completionMinutes) : null,
                        isActive: row.isActive,
                    }),
                });
                const next = toRow(result);
                setSaved((current) => ({ ...current, [priority]: next }));
                setDraft((current) => ({ ...current, [priority]: next }));
            } catch (error: any) {
                failed.push(`${statusDisplay("priority", priority).label}: ${error?.message || "couldn't be saved"}`);
            }
        }
        setSaving(false);
        if (failed.length) toast.error(failed.join(" "));
        else toast.success("Task deadlines saved");
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Task deadlines" description="How soon a task of each priority should be started and finished." />

            {loading ? (
                <Skeleton className="h-44 w-full max-w-2xl" />
            ) : loadError ? <ErrorState description="The service levels couldn't be loaded." onRetry={() => setRetryKey((current) => current + 1)} /> : (
                <>
                    <Card className="max-w-2xl gap-0 overflow-hidden py-0">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Priority</TableHead>
                                    <TableHead>Start within (minutes)</TableHead>
                                    <TableHead>Finish within (minutes)</TableHead>
                                    <TableHead>On</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {PRIORITIES.map((priority) => {
                                    const row = draft[priority];
                                    const shown = statusDisplay("priority", priority);
                                    return (
                                        <TableRow key={priority} aria-label={`${shown.label} priority`}>
                                            <TableCell><StatusBadge tone={shown.tone} label={shown.label} /></TableCell>
                                            <TableCell className="py-1">
                                                <Input type="number" min={0} className="w-24" placeholder="Not tracked" value={row.firstActionMinutes} aria-label={`${shown.label}: start within (minutes)`} onChange={(event) => updateRow(priority, { firstActionMinutes: event.target.value })} />
                                            </TableCell>
                                            <TableCell className="py-1">
                                                <Input type="number" min={0} className="w-24" placeholder="Due date" value={row.completionMinutes} aria-label={`${shown.label}: finish within (minutes)`} onChange={(event) => updateRow(priority, { completionMinutes: event.target.value })} />
                                            </TableCell>
                                            <TableCell>
                                                <Switch checked={row.isActive} onCheckedChange={(checked) => updateRow(priority, { isActive: checked })} aria-label={`Use the ${shown.label.toLowerCase()} priority deadlines`} />
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    </Card>
                    <p className="mt-2 text-xs text-muted-foreground">An empty start box means the start isn&apos;t tracked. An empty finish box means the task&apos;s own due date is used.</p>
                    <SaveBar dirty={changed.length > 0} saving={saving} onSave={save} onDiscard={() => setDraft(saved)} className="max-w-2xl" />
                </>
            )}
        </div>
    );
}
