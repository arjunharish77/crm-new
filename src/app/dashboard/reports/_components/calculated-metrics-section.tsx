"use client";

import { useEffect, useState } from "react";
import { Calculator, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { formatReportValue } from "@/lib/report-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { PlainSelect } from "./report-filter-rows";
import { PARTIAL_NOTE } from "./report-rows";

const SIGNS: Record<string, string> = { "+": "+", "-": "−", "*": "×", "/": "÷" };
const SIGN_LABELS = [{ value: "+", label: "plus" }, { value: "-", label: "minus" }, { value: "*", label: "times" }, { value: "/", label: "divided by" }];

type Step = { metricId: string; operator: string | null };
type Calculated = { id: string; name: string; steps: Step[]; isOwner?: boolean };

/** "Won value ÷ Leads" */
export function describeSteps(steps: Step[], metrics: Array<{ id: string; name: string }>): string {
    return steps.map((step, index) => `${index ? `${SIGNS[step.operator ?? "+"] ?? "+"} ` : ""}${metrics.find((metric) => metric.id === step.metricId)?.name ?? "a deleted metric"}`).join(" ");
}

// Reports › Metrics › Calculated metrics (R21): the list, with a dialog to create or edit one.
export function CalculatedMetricsSection() {
    const confirmDialog = useConfirm();
    const [metrics, setMetrics] = useState<Array<{ id: string; name: string }>>([]);
    const [calculated, setCalculated] = useState<Calculated[]>([]);
    const [state, setState] = useState<"loading" | "error" | "ready">("loading");
    const [values, setValues] = useState<Record<string, { value: number | null; partial?: boolean }>>({});
    const [busyId, setBusyId] = useState<string | null>(null);
    // The metric being edited, "new", or null when the dialog is closed.
    const [editing, setEditing] = useState<Calculated | "new" | null>(null);

    const load = () => Promise.all([apiFetch<Array<{ id: string; name: string }>>("/metrics"), apiFetch<Calculated[]>("/calculated-metrics")])
        .then(([base, rows]) => { setMetrics(Array.isArray(base) ? base : []); setCalculated(Array.isArray(rows) ? rows : []); setState("ready"); })
        .catch(() => setState("error"));
    useEffect(() => { void load(); }, []);

    const showValue = async (id: string) => {
        setBusyId(id);
        try {
            const result = await apiFetch<{ value: number | null; partial?: boolean }>(`/calculated-metrics/${id}/value`);
            setValues((current) => ({ ...current, [id]: result }));
        } catch (error: any) {
            toast.error(error.message || "The figure couldn't be worked out");
        } finally {
            setBusyId(null);
        }
    };
    const remove = async (metric: Calculated) => {
        if (!(await confirmDialog({ title: `Delete "${metric.name}"?`, description: "Widgets and reports that use it stop showing it. This can't be undone.", confirmLabel: "Delete metric", destructive: true }))) return;
        try {
            await apiFetch(`/calculated-metrics/${metric.id}`, { method: "DELETE" });
            toast.success("Calculated metric deleted");
            await load();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be deleted");
        }
    };

    if (state === "error") return <ErrorState description="Calculated metrics could not be loaded." onRetry={() => { setState("loading"); void load(); }} />;
    if (state === "loading") return <Skeleton className="h-40 rounded-xl" />;
    return (
        <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">{metrics.length < 2 ? "These combine two or more metrics. Create at least two metrics first." : "Combine metrics, for example won value divided by leads."}</p>
                <Button onClick={() => setEditing("new")} disabled={metrics.length < 2}><Plus className="size-4" />New calculated metric</Button>
            </div>
            {calculated.length === 0 ? <EmptyState icon={<Calculator />} title="No calculated metrics yet" /> : (
                <ul className="divide-y rounded-xl border bg-card">
                    {calculated.map((metric) => (
                        <li key={metric.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
                            <div className="min-w-0 flex-1 basis-60 text-sm">
                                <p className="break-words font-medium">{metric.name}</p>
                                <p className="break-words text-muted-foreground">{describeSteps(metric.steps, metrics)}</p>
                            </div>
                            <div className="flex items-center gap-2">
                                {metric.id in values
                                    ? <span className="text-lg font-semibold tabular-nums" title={values[metric.id].partial ? PARTIAL_NOTE : undefined}>{formatReportValue(values[metric.id].value, "decimal")}{values[metric.id].partial ? <span className="block text-right text-xs font-normal text-muted-foreground">Newest 20,000 only</span> : null}</span>
                                    : <Button variant="outline" size="sm" disabled={busyId === metric.id} onClick={() => showValue(metric.id)} aria-label={`Show ${metric.name}`}>{busyId === metric.id ? "Working it out…" : "Show figure"}</Button>}
                                {metric.isOwner ? <Button variant="ghost" size="icon-sm" onClick={() => setEditing(metric)} aria-label={`Edit ${metric.name}`}><Pencil className="size-4" /></Button> : null}
                                {metric.isOwner ? <Button variant="ghost" size="icon-sm" onClick={() => remove(metric)} aria-label={`Delete ${metric.name}`}><Trash2 className="size-4" /></Button> : null}
                            </div>
                        </li>
                    ))}
                </ul>
            )}
            {editing ? (
                <CalculatedMetricDialog
                    metric={editing === "new" ? null : editing}
                    metrics={metrics}
                    onClose={() => setEditing(null)}
                    onSaved={() => {
                        // A figure on screen belonged to the old calculation.
                        if (editing !== "new") setValues(({ [editing.id]: _old, ...rest }) => rest);
                        setEditing(null);
                        void load();
                    }}
                />
            ) : null}
        </div>
    );
}

function CalculatedMetricDialog({ metric, metrics, onClose, onSaved }: { metric: Calculated | null; metrics: Array<{ id: string; name: string }>; onClose: () => void; onSaved: () => void }) {
    const [start] = useState(() => ({
        name: metric?.name ?? "",
        // A step whose metric has since been deleted has to be chosen again.
        steps: metric
            ? metric.steps.map((step, index): Step => ({ metricId: metrics.some((item) => item.id === step.metricId) ? step.metricId : "", operator: index ? step.operator ?? "+" : null }))
            : [{ metricId: "", operator: null }, { metricId: "", operator: "/" }] as Step[],
    }));
    const [name, setName] = useState(start.name);
    const [steps, setSteps] = useState<Step[]>(start.steps);
    const [saving, setSaving] = useState(false);
    const update = (index: number, patch: Partial<Step>) => setSteps((current) => current.map((step, at) => (at === index ? { ...step, ...patch } : step)));
    const ready = !!name.trim() && steps.length > 1 && steps.every((step) => step.metricId);
    const options = metrics.map((metric) => ({ value: metric.id, label: metric.name }));

    const save = async () => {
        setSaving(true);
        try {
            await apiFetch(metric ? `/calculated-metrics/${metric.id}` : "/calculated-metrics", { method: metric ? "PATCH" : "POST", body: JSON.stringify({ name: name.trim(), steps }) });
            toast.success(metric ? "Calculated metric saved" : "Calculated metric created");
            onSaved();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    const changed = name !== start.name || JSON.stringify(steps) !== JSON.stringify(start.steps);
    const canDismiss = useEditorDismissGuard(changed, saving);
    const requestClose = () => { if (canDismiss(requestClose)) onClose(); };

    return (
        <StandardDialog open onClose={requestClose} title={metric ? "Edit calculated metric" : "New calculated metric"} subtitle={metric ? "Widgets and reports that use it show the new calculation." : "Worked out from top to bottom."}
            actions={<>
                <Button variant="ghost" onClick={requestClose}>Cancel</Button>
                <Button onClick={save} disabled={saving || !ready || (!!metric && !changed)}>{saving ? "Saving…" : metric ? "Save changes" : "Create metric"}</Button>
            </>}
        >
            <div className="space-y-4 py-1">
                <div className="space-y-1.5"><Label htmlFor="calculated-name">Name<span aria-hidden className="text-destructive"> *</span></Label><Input id="calculated-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Won value per lead" aria-required /></div>
                <ol className="space-y-2">
                    {steps.map((step, index) => (
                        <li key={index} className="grid grid-cols-[8rem_minmax(0,1fr)_auto] items-center gap-2">
                            {index ? <PlainSelect label={`Step ${index + 1}: calculation`} value={step.operator ?? "+"} options={SIGN_LABELS} onChange={(operator) => update(index, { operator })} /> : <span className="text-sm text-muted-foreground">Start with</span>}
                            <PlainSelect label={`Step ${index + 1}: metric`} value={step.metricId} placeholder="Choose a metric" options={options} onChange={(metricId) => update(index, { metricId })} />
                            <Button type="button" variant="ghost" size="icon-sm" disabled={steps.length <= 2} aria-label={`Remove step ${index + 1}`} onClick={() => setSteps((current) => current.filter((_, at) => at !== index).map((item, at) => (at ? { ...item, operator: item.operator ?? "+" } : { ...item, operator: null })))}><Trash2 className="size-4" /></Button>
                        </li>
                    ))}
                </ol>
                <Button type="button" variant="outline" size="sm" onClick={() => setSteps((current) => [...current, { metricId: "", operator: "+" }])}><Plus className="size-4" />Add a step</Button>
            </div>
        </StandardDialog>
    );
}
