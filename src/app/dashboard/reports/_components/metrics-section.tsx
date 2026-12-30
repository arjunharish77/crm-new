"use client";

import { useEffect, useMemo, useState } from "react";
import { Gauge, MoreVertical, Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { loadReportCatalog } from "@/lib/load-report-catalog";
import { fieldRefLabel } from "@/lib/report-fields";
import { formatReportValue, type ReportValueType } from "@/lib/report-format";
import type { ReportChart as ChartData, ReportTable as TableData } from "@/lib/report-presentation";
import { operatorNeedsValue, reportFieldType, reportOperators } from "@/lib/report-value-options";
import type { MetricQueryResult } from "@/lib/server/reporting-query";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { useAuth } from "@/providers/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { differs, UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { ReportChart } from "@/components/reports/report-chart";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { mayExportRecords } from "@/lib/template-actions";
import { tableExportRequest } from "@/lib/table-export-keys";
import { ReportTable } from "@/components/reports/report-table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { PlainSelect, ReportFilterRows, fieldOptions, objectOptions, type ReportFilterRow } from "./report-filter-rows";
import { PARTIAL_NOTE, ReportRows, type ReportRowsResult } from "./report-rows";
import { OBJECTS_BY_ROOT, METRIC_ROOT_OPTIONS, openRoots, ROOT_OPTIONS, type ReportRoot } from "./report-shared";
import { useReportLists } from "./use-report-lists";

const CALCULATIONS: Record<string, string> = { COUNT: "Number of records", SUM: "Total", AVG: "Average", MIN: "Smallest", MAX: "Largest" };
const HISTORY: Record<string, string> = { NONE: "No, only the figure now", DAILY: "Yes, one figure a day", WEEKLY: "Yes, one figure a week", MONTHLY: "Yes, one figure a month" };
const NONE = "__none__";

export type Metric = {
    id: string; name: string; description?: string | null; root: ReportRoot; aggregation: string;
    aggregateField?: { object: string; field: string } | null; groupBy?: { object: string; field: string } | null; filters?: ReportFilterRow[] | null;
    visibility?: string; sharedWithTeamId?: string | null; grain?: string | null; certificationStatus?: string; deprecationStatus?: string; isOwner?: boolean;
};

// The same rule as the server (metrics.ts assertMetricPermission).
function canDoWithMetrics(user: any, action: "create" | "manage"): boolean {
    if (user?.isPlatformAdmin || user?.isTenantAdmin) return true;
    const access = user?.role?.permissions?.modules?.metrics;
    return access === "full" || !!access?.manage || (action === "create" && !!access?.create);
}

const rootName = (root: string) => (ROOT_OPTIONS.find((option) => option.value === root)?.label ?? "Records").toLowerCase();

/** "Average deal value of opportunities, by stage" */
export function describeMetric(metric: Pick<Metric, "root" | "aggregation" | "aggregateField" | "groupBy" | "filters">): string {
    const what = metric.aggregation === "COUNT" || !metric.aggregateField
        ? `Number of ${rootName(metric.root)}`
        : `${CALCULATIONS[metric.aggregation] ?? "Figure"} of ${fieldRefLabel(metric.aggregateField)}`;
    const filters = metric.filters?.length ?? 0;
    return `${what}${metric.groupBy ? `, by ${fieldRefLabel(metric.groupBy)}` : ""}${filters ? `, ${filters} filter${filters === 1 ? "" : "s"}` : ""}`;
}

export function metricValueType(metric: Pick<Metric, "aggregation" | "aggregateField">): ReportValueType {
    if (metric.aggregation === "COUNT" || !metric.aggregateField) return "count";
    const type = reportFieldType(metric.aggregateField.field);
    return type === "money" || type === "seconds" ? type : "decimal";
}

// Reports › Metrics (R21): the metrics that exist, then "New metric" in a dialog.
export function MetricsSection() {
    const { user } = useAuth();
    const confirmDialog = useConfirm();
    const canManage = canDoWithMetrics(user, "manage");
    const [metrics, setMetrics] = useState<Metric[]>([]);
    const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
    const [state, setState] = useState<"loading" | "error" | "ready">("loading");
    const [editing, setEditing] = useState<Metric | "new" | null>(null);
    const [values, setValues] = useState<Record<string, { value: number; partial?: boolean }>>({});
    const [busyId, setBusyId] = useState<string | null>(null);
    const [detail, setDetail] = useState<{ metric: Metric; kind: "groups" | "history"; rows: MetricRow[]; partial?: boolean } | null>(null);
    const [records, setRecords] = useState<{ metric: Metric; group?: { key: string; label: string } } | null>(null);
    const [changes, setChanges] = useState<Metric | null>(null);
    const { display } = useLeadStatuses();

    const load = () => apiFetch<Metric[]>("/metrics")
        .then(async (data) => {
            const list = Array.isArray(data) ? data : [];
            // A field the workspace made itself is kept by its id: its name comes with the catalogue.
            if (list.some((metric) => [metric.aggregateField, metric.groupBy, ...(metric.filters ?? [])].some((ref) => ref?.object === "customField"))) await loadReportCatalog().catch(() => undefined);
            setMetrics(list); setState("ready");
        })
        .catch(() => setState("error"));
    useEffect(() => {
        void load();
        apiFetch<Array<{ id: string; name: string }>>("/teams").then((data) => setTeams(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, []);

    const showValue = async (metric: Metric) => {
        setBusyId(metric.id);
        try {
            const result = await apiFetch<MetricQueryResult>(`/metrics/${metric.id}/value`);
            if (result.groups) setDetail({ metric, kind: "groups", partial: result.partial, rows: result.groups.map((group) => ({ key: group.key, label: metricGroupLabel(metric, group.key, (value) => display(value).label), value: group.value })) });
            else setValues((current) => ({ ...current, [metric.id]: { value: result.value, partial: result.partial } }));
        } catch (error: any) {
            toast.error(error.message || "The figure couldn't be worked out");
        } finally {
            setBusyId(null);
        }
    };
    const showHistory = async (metric: Metric) => {
        try {
            const data = await apiFetch<{ series?: Array<{ date: string; value: number }> }>(`/metrics/${metric.id}/series`);
            setDetail({ metric, kind: "history", rows: (data.series ?? []).map((point) => ({ label: formatReportValue(point.date, "date"), value: point.value })) });
        } catch (error: any) {
            toast.error(error.message || "The history couldn't be loaded");
        }
    };
    const remove = async (metric: Metric) => {
        if (!(await confirmDialog({ title: `Delete "${metric.name}"?`, description: "Widgets and reports that use it stop showing it. This can't be undone.", confirmLabel: "Delete metric", destructive: true }))) return;
        try {
            await apiFetch(`/metrics/${metric.id}`, { method: "DELETE" });
            toast.success("Metric deleted");
            await load();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be deleted");
        }
    };
    const mark = async (metric: Metric, patch: { certificationStatus?: string; deprecationStatus?: string }) => {
        try {
            await apiFetch(`/metrics/${metric.id}/governance`, { method: "PATCH", body: JSON.stringify(patch) });
            await load();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be changed");
        }
    };
    const sharing = (metric: Metric) => metric.visibility === "TENANT" ? "Everyone" : metric.visibility === "TEAM" ? teams.find((team) => team.id === metric.sharedWithTeamId)?.name ?? "One team" : "Only the owner";

    return (
        <div className="@container/reports min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">A figure you define once and use in dashboards and calculated metrics.</p>
                {canDoWithMetrics(user, "create") ? <Button onClick={() => setEditing("new")}><Plus className="size-4" />New metric</Button> : null}
            </div>
            {state === "loading" ? <Skeleton className="h-40 rounded-xl" />
                : state === "error" ? <ErrorState description="Metrics could not be loaded." onRetry={() => { setState("loading"); void load(); }} />
                    : metrics.length === 0 ? <EmptyState icon={<Gauge />} title="No metrics yet" description="For example, the total value of open opportunities." />
                        : (
                            <ul className="divide-y rounded-xl border bg-card">
                                {metrics.map((metric) => {
                                    const certified = metric.certificationStatus === "CERTIFIED";
                                    const retired = metric.deprecationStatus === "DEPRECATED";
                                    return (
                                        <li key={metric.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
                                            <div className="min-w-0 flex-1 basis-60 space-y-0.5 text-sm">
                                                <p className="flex flex-wrap items-center gap-2 font-medium"><span className="min-w-0 break-words">{metric.name}</span>{certified ? <Badge tone="success">Checked</Badge> : null}{retired ? <Badge tone="warning">No longer used</Badge> : null}</p>
                                                {metric.description ? <p className="break-words text-muted-foreground">{metric.description}</p> : null}
                                                <p className="break-words text-muted-foreground">{describeMetric(metric)}</p>
                                                <p className="text-xs text-muted-foreground">Visible to: {sharing(metric)}{metric.grain ? ` · Keeps ${metric.grain === "DAILY" ? "a daily" : metric.grain === "WEEKLY" ? "a weekly" : "a monthly"} history` : ""}</p>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                {values[metric.id] !== undefined
                                                    ? <span className="text-lg font-semibold tabular-nums" title={values[metric.id].partial ? PARTIAL_NOTE : undefined}>{formatReportValue(values[metric.id].value, metricValueType(metric))}{values[metric.id].partial ? <span className="block text-right text-xs font-normal text-muted-foreground">Newest 20,000 only</span> : null}</span>
                                                    : <Button variant="outline" size="sm" disabled={busyId === metric.id} onClick={() => showValue(metric)} aria-label={`Show ${metric.name}`}>{busyId === metric.id ? "Working it out…" : metric.groupBy ? "Show figures" : "Show figure"}</Button>}
                                                    <DropdownMenu>
                                                        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`More for ${metric.name}`}><MoreVertical className="size-4" /></Button></DropdownMenuTrigger>
                                                        <DropdownMenuContent align="end">
                                                            <DropdownMenuItem onClick={() => setRecords({ metric })}>See the records</DropdownMenuItem>
                                                            <DropdownMenuItem onClick={() => setChanges(metric)}>What changed</DropdownMenuItem>
                                                            {metric.grain ? <DropdownMenuItem onClick={() => showHistory(metric)}>See its history</DropdownMenuItem> : null}
                                                            {metric.isOwner ? <DropdownMenuItem onClick={() => setEditing(metric)}>Edit</DropdownMenuItem> : null}
                                                            {canManage ? <DropdownMenuItem onClick={() => mark(metric, { certificationStatus: certified ? "UNCERTIFIED" : "CERTIFIED" })}>{certified ? "Remove the checked mark" : "Mark as checked"}</DropdownMenuItem> : null}
                                                            {canManage ? <DropdownMenuItem onClick={() => mark(metric, { deprecationStatus: retired ? "ACTIVE" : "DEPRECATED" })}>{retired ? "Use it again" : "Mark as no longer used"}</DropdownMenuItem> : null}
                                                            {metric.isOwner ? <DropdownMenuItem variant="destructive" onClick={() => remove(metric)}>Delete</DropdownMenuItem> : null}
                                                        </DropdownMenuContent>
                                                    </DropdownMenu>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
            {editing ? <MetricDialog metric={editing === "new" ? null : editing} teams={teams} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setValues({}); void load(); }} /> : null}
            {detail ? <MetricDetailDialog {...detail} onClose={() => setDetail(null)} onRecords={(group) => { setRecords({ metric: detail.metric, group }); setDetail(null); }} /> : null}
            {records ? <MetricRecordsDialog {...records} onClose={() => setRecords(null)} /> : null}
            {changes ? <MetricChangesDialog metric={changes} onClose={() => setChanges(null)} onRestored={() => { setChanges(null); setValues({}); void load(); }} /> : null}
        </div>
    );
}

type MetricRow = { key?: string; label: string; value: number };

/** A group's name: a lead status as the workspace named it, and "Not set" for records without a value. */
export function metricGroupLabel(metric: Pick<Metric, "groupBy">, key: string, leadStatus: (value: string) => string): string {
    if (key === "(none)") return "Not set";
    if (metric.groupBy?.object === "lead" && metric.groupBy.field === "status") return leadStatus(key);
    return formatReportValue(key, metric.groupBy ? reportFieldType(metric.groupBy.field) : "text");
}

function MetricDetailDialog({ metric, kind, rows, partial, onClose, onRecords }: { metric: Metric; kind: "groups" | "history"; rows: MetricRow[]; partial?: boolean; onClose: () => void; onRecords: (group: { key: string; label: string }) => void }) {
    const type = metricValueType(metric);
    const chart: ChartData = { kind: kind === "history" ? "line" : "bar", title: metric.name, type, series: [{ key: "value", label: metric.name }], rows: rows.slice(0, 60) };
    const table: TableData = {
        key: "metric", title: metric.name,
        columns: [{ key: "label", label: kind === "history" ? "From" : metric.groupBy ? fieldRefLabel(metric.groupBy) : "Group", type: "text" }, { key: "value", label: "Figure", type }],
        rows: rows.map((row, index) => ({ id: String(index), cells: row })),
    };
    return (
        <StandardDialog open onClose={onClose} title={metric.name} subtitle={kind === "history" ? "One figure for each finished period, worked out as the metric was then." : describeMetric(metric)} maxWidth="md">
            {rows.length === 0 ? <EmptyState variant="inline" title={kind === "history" ? "No finished period yet" : "No matching records"} description={kind === "history" ? "The first figure appears after the current period ends." : undefined} /> : (
                <div className="space-y-4 py-1">
                    {rows.length > 1 ? <ReportChart chart={chart} showTitle={false} /> : null}
                    {partial ? <p role="status" className="text-sm text-muted-foreground">{PARTIAL_NOTE}</p> : null}
                    <ReportTable table={table} showTitle={false} download action={kind === "groups" ? { label: "Records", render: (row) => {
                        const group = rows[Number(row.id)];
                        return group?.key !== undefined ? <Button variant="ghost" size="sm" aria-label={`See the records for ${group.label}`} onClick={() => onRecords({ key: group.key!, label: group.label })}>See records</Button> : null;
                    } } : undefined} />
                </div>
            )}
        </StandardDialog>
    );
}

// The records a figure counts, newest first (#288).
function MetricRecordsDialog({ metric, group, onClose }: { metric: Metric; group?: { key: string; label: string }; onClose: () => void }) {
    const [result, setResult] = useState<ReportRowsResult | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const groupKey = group?.key;
    const { user } = useAuth();
    useEffect(() => {
        let current = true;
        apiFetch<ReportRowsResult>(`/metrics/${metric.id}/records${groupKey === undefined ? "" : `?group=${encodeURIComponent(groupKey)}`}`)
            .then((data) => { if (current) setResult(data); })
            .catch((failure: any) => { if (current) setError(failure?.message || "The records could not be loaded."); });
        return () => { current = false; };
    }, [metric.id, groupKey, attempt]);
    return (
        <StandardDialog open onClose={onClose} title={group ? `${metric.name}: ${group.label}` : metric.name} subtitle="The records you can see that this figure counts, newest first." maxWidth="md">
            {error ? <ErrorState description={error} onRetry={() => { setError(null); setAttempt((value) => value + 1); }} />
                : !result ? <Skeleton className="h-60 rounded-xl" />
                    : result.rows.length === 0 ? <EmptyState variant="inline" title="No matching records" />
                        : <div className="py-1"><ReportRows result={result} title={metric.name} action={mayExportRecords(user as any, metric.root === "activity" ? ["activity", "lead"] : [metric.root]) ? <QueueExportButton moduleName="REPORTS" size="sm" filters={tableExportRequest("METRIC_RECORDS", { metricId: metric.id, group: groupKey })} /> : undefined} /></div>}
        </StandardDialog>
    );
}

type Calculation = Pick<Metric, "root" | "aggregation" | "aggregateField" | "groupBy" | "filters">;
type MetricChanges = { now: Calculation; changes: Array<{ id: string; before: Calculation; createdAt: string; changedBy: string | null }> };

/** "Status is Qualified" */
function describeFilter(filter: ReportFilterRow, leadStatus: (value: unknown) => string): string {
    const isStatus = filter.object === "lead" && filter.field === "status";
    const operator = (reportOperators(filter.field, false, filter.operator).find((item) => item.value === filter.operator)?.label ?? "Is").toLowerCase();
    const value = operatorNeedsValue(filter.operator) ? ` ${isStatus ? leadStatus(filter.value) : formatReportValue(filter.value, reportFieldType(filter.field))}` : "";
    return `${fieldRefLabel(filter)} ${operator}${value}`;
}

// How the metric was worked out before each change (#292), with a way back for its owner.
function MetricChangesDialog({ metric, onClose, onRestored }: { metric: Metric; onClose: () => void; onRestored: () => void }) {
    const { display } = useLeadStatuses();
    const [data, setData] = useState<MetricChanges | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [saving, setSaving] = useState<string | null>(null);
    useEffect(() => {
        let current = true;
        apiFetch<MetricChanges>(`/metrics/${metric.id}/history`)
            .then((result) => { if (current) setData(result); })
            .catch(() => { if (current) setFailed(true); });
        return () => { current = false; };
    }, [metric.id, attempt]);
    const restore = async (change: MetricChanges["changes"][number]) => {
        setSaving(change.id);
        try {
            const { root, aggregation, aggregateField, groupBy, filters } = change.before;
            // A figure that is split has no history, so going back to one also stops keeping it.
            await apiFetch(`/metrics/${metric.id}`, { method: "PATCH", body: JSON.stringify({ root, aggregation, aggregateField, groupBy, filters, ...(groupBy ? { grain: null } : {}) }) });
            toast.success("The metric is worked out that way again");
            onRestored();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be changed");
        } finally {
            setSaving(null);
        }
    };
    const lines = (calculation: Calculation) => (
        <>
            <p className="break-words text-sm">{describeMetric({ ...calculation, filters: [] })}</p>
            {calculation.filters?.length ? <p className="break-words text-sm text-muted-foreground">Only where {calculation.filters.map((filter) => describeFilter(filter, (value) => display(value).label)).join(", and ")}</p> : null}
        </>
    );
    return (
        <StandardDialog open onClose={onClose} title={`What changed in ${metric.name}`} subtitle="How the figure was worked out before each change.">
            {failed ? <ErrorState description="The changes could not be loaded." onRetry={() => { setFailed(false); setAttempt((value) => value + 1); }} />
                : !data ? <Skeleton className="h-24 rounded-xl" />
                    : (
                        <ol className="divide-y">
                            <li className="space-y-0.5 py-3"><p className="text-xs text-muted-foreground">Now</p>{lines(data.now)}</li>
                            {data.changes.map((change) => (
                                <li key={change.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 py-3">
                                    <div className="min-w-0 flex-1 basis-60 space-y-0.5">
                                        <p className="text-xs text-muted-foreground">Until {formatWorkspaceDateTime(change.createdAt)}{change.changedBy ? `, changed by ${change.changedBy}` : ""}</p>
                                        {lines(change.before)}
                                    </div>
                                    {metric.isOwner ? <Button size="sm" variant="outline" disabled={saving !== null} onClick={() => restore(change)}>{saving === change.id ? "Saving…" : "Use this again"}</Button> : null}
                                </li>
                            ))}
                            {data.changes.length === 0 ? <li className="py-3 text-sm text-muted-foreground">No earlier version is kept.</li> : null}
                        </ol>
                    )}
        </StandardDialog>
    );
}

function MetricDialog({ metric, teams, onClose, onSaved }: { metric: Metric | null; teams: Array<{ id: string; name: string }>; onClose: () => void; onSaved: () => void }) {
    const { user } = useAuth();
    const account = user as { isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: { permissions?: any } | null } | null;
    const baseLists = useReportLists({ isAdmin: !!(account?.isTenantAdmin || account?.isPlatformAdmin || isTenantAdminPermissions(account?.role?.permissions)) });
    const [catalog, setCatalog] = useState<Record<string, string[]> | null>(null);
    const [catalogError, setCatalogError] = useState(false);
    const [form, setForm] = useState({
        name: metric?.name ?? "", description: metric?.description ?? "", root: metric?.root ?? ("lead" as ReportRoot), aggregation: metric?.aggregation ?? "COUNT",
        object: metric?.aggregateField?.object ?? "", field: metric?.aggregateField?.field ?? "",
        groupObject: metric?.groupBy?.object ?? NONE, groupField: metric?.groupBy?.field ?? "",
        visibility: metric?.visibility ?? "PRIVATE", teamId: metric?.sharedWithTeamId ?? "", grain: metric?.grain ?? "NONE",
    });
    const [filters, setFilters] = useState<ReportFilterRow[]>(() => (metric?.filters ?? []).map((filter) => ({ ...filter, operator: filter.operator ?? "equals", value: filter.value ?? "" })));
    const [saving, setSaving] = useState(false);
    // What the window opened with: Escape or a click outside asks before typed text is thrown away.
    const [opened] = useState(() => ({ form, filters }));
    const leadStatuses = useLeadStatusOptions(filters);
    const lists = useMemo(() => ({ ...baseLists, leadStatuses }), [baseLists, leadStatuses]);
    const patch = (next: Partial<typeof form>) => setForm((current) => ({ ...current, ...next }));

    const loadCatalog = () => { setCatalogError(false); loadReportCatalog().then(setCatalog).catch(() => setCatalogError(true)); };
    useEffect(loadCatalog, []);

    const objects = OBJECTS_BY_ROOT[form.root].filter((object) => catalog?.[object]?.length);
    const fieldsFor = (object: string) => (catalog?.[object] ?? []).filter((field) => field !== "id" && !field.endsWith("Id"));
    // Totals and averages only make sense for numbers.
    const numbersFor = (object: string) => fieldsFor(object).filter((field) => ["money", "decimal", "seconds"].includes(reportFieldType(field)));
    const numberObjects = objects.filter((object) => numbersFor(object).length);
    const groupsFor = (object: string) => fieldsFor(object).filter((field) => !["date", "money"].includes(reportFieldType(field)));
    const defaultField = (object: string) => { const fields = fieldsFor(object); return ["name", "status", "title", "programName", "createdAt"].find((field) => fields.includes(field)) ?? fields[0] ?? "createdAt"; };
    const chooseNumber = (object: string | undefined) => ({ object: object ?? "", field: object ? numbersFor(object)[0] ?? "" : "" });
    const needsField = form.aggregation !== "COUNT";
    const incomplete = !form.name.trim() ? "Give the metric a name."
        : needsField && !form.field ? "Choose the number to work out."
            : form.visibility === "TEAM" && !form.teamId ? "Choose the team that can see it."
                : filters.some((filter) => operatorNeedsValue(filter.operator) && String(filter.value ?? "").trim() === "") ? "Every filter needs a value." : null;

    const save = async () => {
        setSaving(true);
        try {
            await apiFetch(metric ? `/metrics/${metric.id}` : "/metrics", {
                method: metric ? "PATCH" : "POST",
                body: JSON.stringify({
                    name: form.name.trim(),
                    description: form.description.trim() || null,
                    root: form.root,
                    aggregation: form.aggregation,
                    aggregateField: needsField ? { object: form.object, field: form.field } : null,
                    filters: filters.map(({ object, field, operator, value }) => ({ object, field, operator, value: operatorNeedsValue(operator) ? value : null })),
                    groupBy: form.groupObject === NONE ? null : { object: form.groupObject, field: form.groupField },
                    visibility: form.visibility,
                    sharedWithTeamId: form.visibility === "TEAM" ? form.teamId : null,
                    grain: form.grain === "NONE" ? null : form.grain,
                }),
            });
            toast.success(metric ? "Metric saved" : "Metric created");
            onSaved();
        } catch (error: any) {
            toast.error(error.message || "The metric couldn't be saved");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog open onClose={onClose} title={metric ? "Edit metric" : "New metric"} maxWidth="md"
            actions={<>
                {incomplete && catalog ? <p className="mr-auto self-center text-xs text-muted-foreground">{incomplete}</p> : null}
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button onClick={save} disabled={saving || !!incomplete || !catalog}>{saving ? "Saving…" : metric ? "Save changes" : "Create metric"}</Button>
            </>}
        >
            <UnsavedGuard dirty={differs({ form, filters }, opened)} pending={saving} />
            {catalogError ? <ErrorState description="The fields could not be loaded." onRetry={loadCatalog} /> : !catalog ? <Skeleton className="h-72 rounded-xl" /> : (
                <div className="@container/reports min-w-0 space-y-4 py-1">
                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1.5"><Label htmlFor="metric-name">Name<span aria-hidden className="text-destructive"> *</span></Label><Input id="metric-name" value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder="Value of open opportunities" aria-required /></div>
                        <div className="min-w-0 space-y-1.5"><Label htmlFor="metric-description">Description (optional)</Label><Input id="metric-description" value={form.description} onChange={(event) => patch({ description: event.target.value })} /></div>
                        <SelectField id="metric-root" label="Records" value={form.root} onValueChange={(root) => { patch({ root: root as ReportRoot, groupObject: NONE, groupField: "", aggregation: "COUNT", object: "", field: "" }); setFilters([]); }}>
                            {openRoots(METRIC_ROOT_OPTIONS, catalog, form.root).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                        </SelectField>
                        <SelectField id="metric-calculation" label="Work out" value={form.aggregation} onValueChange={(aggregation) => patch({ aggregation, ...(aggregation !== "COUNT" && !form.field ? chooseNumber(numberObjects.includes(form.root) ? form.root : numberObjects[0]) : {}) })}>
                            {Object.entries(CALCULATIONS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                        </SelectField>
                    </div>
                    {needsField ? (
                        <fieldset className="min-w-0 space-y-1.5">
                            <legend className="text-sm font-medium">Of which number</legend>
                            <div className="grid gap-2 sm:grid-cols-2">
                                <PlainSelect label="Record with the number" value={form.object} options={objectOptions(numberObjects)} onChange={(object) => patch(chooseNumber(object))} />
                                <PlainSelect label="Number" value={form.field} options={fieldOptions(numbersFor(form.object), form.field || undefined)} onChange={(field) => patch({ field })} />
                            </div>
                        </fieldset>
                    ) : null}
                    <ReportFilterRows filters={filters} onChange={setFilters} objects={objects} fieldsFor={fieldsFor} defaultField={defaultField} lists={lists} emptyText={`Counts all ${rootName(form.root)} you can see.`} />
                    <fieldset className="min-w-0 space-y-1.5">
                        <legend className="text-sm font-medium">Split by (optional)</legend>
                        <div className="grid gap-2 sm:grid-cols-2">
                            <PlainSelect label="Split by record" value={form.groupObject} options={[{ value: NONE, label: "One figure, not split" }, ...objectOptions(objects)]} onChange={(object) => patch({ groupObject: object, groupField: object === NONE ? "" : ["name", "status", "stageName"].find((field) => groupsFor(object).includes(field)) ?? groupsFor(object)[0] ?? "", grain: object === NONE ? form.grain : "NONE" })} />
                            {form.groupObject !== NONE ? <PlainSelect label="Split by field" value={form.groupField} options={fieldOptions(groupsFor(form.groupObject), form.groupField || undefined)} onChange={(groupField) => patch({ groupField })} /> : null}
                        </div>
                    </fieldset>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <SelectField id="metric-history" label="Keep a history" value={form.grain} disabled={form.groupObject !== NONE} help={form.groupObject !== NONE ? "A figure that is split has no history." : undefined} onValueChange={(grain) => patch({ grain })}>
                            {Object.entries(HISTORY).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                        </SelectField>
                        <SelectField id="metric-sharing" label="Who can see it" value={form.visibility} help="Only you can change or delete it." onValueChange={(visibility) => patch({ visibility })}>
                            <SelectItem value="PRIVATE">Only me</SelectItem>
                            <SelectItem value="TEAM">One team</SelectItem>
                            <SelectItem value="TENANT">Everyone in this workspace</SelectItem>
                        </SelectField>
                        {form.visibility === "TEAM" ? (
                            <SelectField id="metric-team" label="Team" required value={form.teamId || undefined} placeholder="Choose a team" onValueChange={(teamId) => patch({ teamId })}>
                                {teams.map((team) => <SelectItem key={team.id} value={team.id}>{team.name}</SelectItem>)}
                            </SelectField>
                        ) : null}
                    </div>
                </div>
            )}
        </StandardDialog>
    );
}
