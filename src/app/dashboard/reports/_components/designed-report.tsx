"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { History, Pencil, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { useAuth } from "@/providers/auth-provider";
import { ErrorState } from "@/components/common/error-state";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { PageHeader, type PageHeaderMenuItem } from "@/components/layout/page-header";
import { useDrilldown } from "@/components/reports/drilldown";
import { ReportView } from "@/components/reports/report-view";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { designedRecordsHref, designFilterSupport, presentDesignedReport, type DesignedResult, type ReportDesign } from "@/lib/designed-report";
import { designedExportRequest } from "@/lib/drilldown";
import { savedReportRights } from "@/lib/module-access";
import { formatReportDay } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";
import { mayExportReport } from "./custom-reports-section";
import { ReportSkeleton } from "./inbuilt-reports-section";
import { DEFAULT_REPORT_FILTERS, ReportFilterBar, reportFilterDates, reportFilterParams, useReportFilters } from "./report-filter-bar";
import { ReportVersionHistoryDialog } from "./report-shared";

export type SavedReport = { id: string; name: string; description: string | null; module: string; config: { design: ReportDesign }; chartType: string; createdBy: string | null; isPublic: boolean };

// A saved report an AI app designed (owner decision, 27 Dec 2026): the same page as an inbuilt report. The
// server works it out for the person looking; src/lib/designed-report.ts decides how it is shown.
export function DesignedReport({ report: opened, address, onRestored }: { report: SavedReport; address?: string; /** Another version is what it shows now. */ onRestored: () => void }) {
    const { user } = useAuth();
    const [report, setReport] = useState(opened);
    const design = report.config.design;
    const support = useMemo(() => designFilterSupport(design), [design]);
    const [filters, setFilters] = useReportFilters(`custom:${report.id}`, address, { support, initial: { ...DEFAULT_REPORT_FILTERS, range: design.period } });
    const [result, setResult] = useState<DesignedResult | null>(null);
    const [problem, setProblem] = useState<{ status?: number; message: string } | null>(null);
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    const [editing, setEditing] = useState(false);
    const [history, setHistory] = useState(false);
    const rights = savedReportRights(user as any, report);

    // The name of the range goes along, so "All time" isn't taken for "nothing chosen".
    const params = useMemo(() => ({ range: filters.range, ...reportFilterParams(filters, support) }), [filters, support]);
    const query = useMemo(() => new URLSearchParams(params).toString(), [params]);
    useEffect(() => {
        let live = true;
        setLoading(true);
        apiFetch<DesignedResult>(`/reports/custom/${report.id}/data?${query}`)
            .then((data) => { if (live) { setResult(data); setProblem(null); } })
            .catch((error: any) => { if (live) setProblem({ status: error?.status, message: (error?.status === 403 && error?.originalMessage) || error?.message || "Try again in a moment." }); })
            .finally(() => { if (live) setLoading(false); });
        return () => { live = false; };
    }, [report.id, query, attempt]);
    const reload = useCallback(() => setAttempt((value) => value + 1), []);

    // A window keeps the dates the page had when it was opened, whatever day it is by then.
    const link = useCallback((show: string) => {
        const { range: _range, ...chosen } = params as Record<string, string>;
        return designedRecordsHref(report.id, show, { range: chosen.from || chosen.to ? "CUSTOM" : "ALL_TIME", ...chosen });
    }, [report.id, params]);
    const view = useMemo(() => (result ? presentDesignedReport(result, link) : null), [result, link]);

    // An address that names a figure's records (a figure opened in a new tab) opens them straight away.
    const drilldown = useDrilldown();
    const asked = useRef(false);
    useEffect(() => {
        if (asked.current || !filters.show) return;
        asked.current = true;
        drilldown?.open(link(filters.show), "Records");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the address the page was opened with
    }, []);

    const dates = reportFilterDates(filters);
    const period = support.dates ? (dates.from || dates.to ? `${dates.from ? formatReportDay(dates.from) : "The start"} to ${dates.to ? formatReportDay(dates.to) : "today"}` : "All dates") : null;
    const menuItems: PageHeaderMenuItem[] = [
        { label: "Refresh", icon: <RefreshCw className="size-4" />, onSelect: reload, disabled: loading },
        ...(rights.change ? [
            { label: "Name and sharing", icon: <Pencil className="size-4" />, onSelect: () => setEditing(true) },
            { label: "Version history", icon: <History className="size-4" />, onSelect: () => setHistory(true) },
        ] : []),
    ];
    return (
        <>
            <PageHeader
                title={report.name}
                description={report.description ?? undefined}
                backHref="/dashboard/reports?tab=saved"
                backLabel="Saved reports"
                meta={<>
                    {report.isPublic ? null : <Badge tone="neutral">{report.createdBy === user?.id ? "Only me" : "Private"}</Badge>}
                    <span>{[period, result?.generatedAt ? `Updated ${formatWorkspaceDateTime(result.generatedAt)}` : null].filter(Boolean).join(" · ")}</span>
                </>}
                menuItems={menuItems}
                primaryAction={mayExportReport(user, report) ? <QueueExportButton moduleName="REPORTS" filters={designedExportRequest(report.id, query)} disabled={!result} /> : undefined}
            />
            <div className="space-y-4">
                <ReportFilterBar support={support} value={filters} onChange={setFilters} />
                {problem ? <ErrorState variant={view ? "inline" : "page"} title="This report couldn't be loaded" description={problem.message} onRetry={reload} /> : null}
                {view ? (
                    <div aria-busy={loading} className={cn("transition-opacity", loading && "opacity-60")}>
                        <ReportView view={view} emptyHint={support.dates ? "Try other dates or another owner." : "Try another owner."} />
                    </div>
                ) : loading ? <ReportSkeleton /> : null}
            </div>
            {editing ? <NameAndSharing report={report} onClose={() => setEditing(false)} onSaved={(next) => { setReport((current) => ({ ...current, ...next })); setEditing(false); }} /> : null}
            <ReportVersionHistoryDialog atOnce reportId={history ? report.id : null} onClose={() => setHistory(false)} onRestored={onRestored} />
        </>
    );
}

function NameAndSharing({ report, onClose, onSaved }: { report: SavedReport; onClose: () => void; onSaved: (next: Pick<SavedReport, "name" | "description" | "isPublic">) => void }) {
    const before = { name: report.name, description: report.description ?? "", shared: report.isPublic ? "everyone" : "owner" };
    const [form, setForm] = useState(before);
    const [saving, setSaving] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const dirty = form.name !== before.name || form.description !== before.description || form.shared !== before.shared;
    const save = async () => {
        setSaving(true);
        setProblem(null);
        try {
            const next = { name: form.name.trim(), description: form.description.trim() || null, isPublic: form.shared === "everyone" };
            // Only these three: the server keeps what the report shows as it is there now.
            await apiFetch(`/reports/custom/${report.id}/details`, { method: "PATCH", body: JSON.stringify(next) });
            toast.success("Report saved");
            onSaved(next);
        } catch (error: any) {
            setProblem(error?.message || "The report couldn't be saved. Try again.");
            setSaving(false);
        }
    };
    return (
        <StandardDialog open onClose={onClose} title="Name and sharing" maxWidth="xs" actions={<>
            <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
            <Button onClick={save} disabled={saving || !dirty || !form.name.trim()}>{saving ? "Saving…" : "Save changes"}</Button>
        </>}>
            <UnsavedGuard dirty={dirty} pending={saving} />
            <div className="grid gap-3 py-1">
                <div className="space-y-1">
                    <Label htmlFor="designed-name">Name<span aria-hidden className="text-destructive"> *</span></Label>
                    <Input id="designed-name" value={form.name} maxLength={120} aria-required onChange={(event) => setForm({ ...form, name: event.target.value })} />
                </div>
                <div className="space-y-1">
                    <Label htmlFor="designed-description">Description</Label>
                    <Textarea id="designed-description" value={form.description} maxLength={300} rows={2} onChange={(event) => setForm({ ...form, description: event.target.value })} />
                </div>
                <SelectField id="designed-sharing" label="Who can see it" value={form.shared} onValueChange={(shared) => setForm({ ...form, shared })} help="Each person sees only the records they can open.">
                    <SelectItem value="everyone">Everyone in this workspace</SelectItem>
                    <SelectItem value="owner">Only me and admins</SelectItem>
                </SelectField>
                <p className="text-xs text-muted-foreground">To change its figures, charts or tables, ask your AI app.</p>
                {problem ? <p role="alert" className="text-sm text-destructive">{problem}</p> : null}
            </div>
        </StandardDialog>
    );
}
