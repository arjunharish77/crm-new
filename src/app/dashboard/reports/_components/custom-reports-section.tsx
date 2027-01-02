"use client";

import { HoverLink } from "@/components/common/hover-link";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";
import { savedReportRights } from "@/lib/module-access";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";
import { FileText, MoreVertical, Star } from "lucide-react";
import { toast } from "sonner";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { usePickRecordDialog } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { DESIGN_RECORD_LABEL, designExportRecords, designOf, designRecords } from "@/lib/designed-report";
import { designedExportRequest } from "@/lib/drilldown";
import { mayExportRecords } from "@/lib/template-actions";
import { ReportRows, type ReportRowsResult } from "./report-rows";
import { ROOT_OPTIONS, ReportVersionHistoryDialog } from "./report-shared";

const PREVIEW_ROWS = 10;


export function CustomReportsSection({ favourites, onStar }: { favourites: Array<{ id: string }>; onStar: (key: string, starred: boolean, name?: string) => void }) {
    const { user } = useAuth();
    const canCreate = savedReportRights(user as any).create;
    const [reasonDialog, askReason] = useReasonDialog();
    const [pickDialog, pickRecord] = usePickRecordDialog();
    const [reports, setReports] = useState<any[]>([]);
    const [archiveToken, setArchiveToken] = useState(0);
    const { archive: archiveReport } = useArchiveActions({ basePath: "/reports/custom", archiveKind: "custom-report", noun: "report", onChange: () => { fetchReports(); setArchiveToken((token) => token + 1); } });
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    // Gap checklist Module 17 ("dashboard/report versioning" -- change history + rollback).
    const [historyReportId, setHistoryReportId] = useState<string | null>(null);
    const favoriteReportIds = useMemo(() => favourites.map((report) => report.id), [favourites]);
    const [previewing, setPreviewing] = useState<any>(null);
    // Favourites first; each part stays in the order the server sent.
    const ordered = useMemo(() => [...reports].sort((a, b) => Number(favoriteReportIds.includes(b.id)) - Number(favoriteReportIds.includes(a.id))), [reports, favoriteReportIds]);

    const fetchReports = () => {
        setLoading(true);
        setLoadError(false);
        apiFetch("/reports/custom")
            .then(setReports)
            .catch(() => setLoadError(true))
            .finally(() => setLoading(false));
    };

    useEffect(() => {
        fetchReports();
        window.addEventListener("custom-report-saved", fetchReports);
        return () => window.removeEventListener("custom-report-saved", fetchReports);
    }, []);

    // Counts an open, without holding up the page.
    const countOpen = (id: string) => { apiFetch(`/reports/custom/${id}/open`, { method: "POST" }).catch(() => undefined); };

    // Delete archives the report (decision 31): Undo in the toast, restore from Archived for 30 days.
    const handleDelete = async (id: string) => {
        const report = reports.find((item) => item.id === id);
        if (report) await archiveReport({ id, name: report.name });
    };

    const publishVersion = async (id: string) => {
        const notes = await askReason({ title: "Publish this report's changes?", description: "Exports, schedules and dashboards use the published version. Open the report to see what changes.", label: "Notes (optional)", confirmLabel: "Publish" });
        if (notes === null) return;
        try {
            const updated = await apiFetch<any>(`/reports/custom/${id}/versions`, { method: "POST", body: JSON.stringify({ publishNotes: notes || null }) });
            setReports((current) => current.map((report) => (report.id === id ? updated : report)));
            toast.success(`Published version ${updated.currentVersion}`);
        } catch (error: any) {
            toast.error(error.message || "The report couldn't be published");
        }
    };

    const cloneReport = async (report: any) => {
        const newName = await askReason({ title: "Make a copy", label: "Name for the copy", defaultValue: `${report.name} (copy)`, confirmLabel: "Make a copy", singleLine: true, required: true });
        if (!newName) return;
        try {
            await apiFetch(`/reports/custom/${report.id}/clone`, { method: "POST", body: JSON.stringify({ name: newName }) });
            toast.success(`"${newName}" created`);
            fetchReports();
        } catch (error: any) {
            toast.error(error.message || "The report couldn't be copied");
        }
    };

    const transferOwner = async (id: string) => {
        const owner = await pickRecord({ entity: "user", title: "Change owner", description: "The new owner can edit, publish and delete this report.", label: "New owner", confirmLabel: "Change owner" });
        if (!owner) return;
        try {
            await apiFetch(`/reports/custom/${id}/transfer`, { method: "POST", body: JSON.stringify({ newOwnerUserId: owner.id }) });
            toast.success("Owner changed");
            fetchReports();
        } catch (error: any) {
            toast.error(error.message || "The owner couldn't be changed");
        }
    };

    const toggleDeprecation = async (report: any) => {
        const nextStatus = report.deprecationStatus === "DEPRECATED" ? "ACTIVE" : "DEPRECATED";
        const reason = nextStatus === "DEPRECATED"
            ? await askReason({ title: "Mark as no longer used?", description: "The report keeps working, and people see that it is no longer used.", label: "Reason (optional)", confirmLabel: "Mark as no longer used" })
            : "";
        if (reason === null) return;
        try {
            const updated = await apiFetch<any>(`/reports/custom/${report.id}/deprecation`, { method: "PATCH", body: JSON.stringify({ status: nextStatus, reason: reason || null }) });
            setReports((current) => current.map((item) => (item.id === report.id ? updated : item)));
        } catch (error: any) {
            toast.error(error.message || "The report couldn't be changed");
        }
    };

    if (loadError) return <ErrorState description="Saved reports could not be loaded." onRetry={fetchReports} />;
    if (loading) return <Skeleton className="mb-4 h-[100px] rounded-2xl" />;

    return (
        <div className="min-w-0 space-y-4">
            {reasonDialog}
            {pickDialog}
            {reports.length === 0 ? <EmptyState icon={<FileText />} title="No saved reports yet" description={canCreate ? "Build a list of leads, opportunities or activities with the columns and filters you need." : "Reports your team shares with everyone appear here."} action={canCreate ? <Button asChild variant="outline"><HoverLink href="/dashboard/reports/new">New report</HoverLink></Button> : undefined} /> : (
                <ul className="divide-y rounded-xl border bg-card">
                    {ordered.map((report) => {
                        const version = Number(report.currentVersion ?? 0);
                        const favourite = favoriteReportIds.includes(report.id);
                        const retired = report.deprecationStatus === "DEPRECATED";
                        const opened = Number(report.viewCount ?? 0);
                        const rights = savedReportRights(user as any, report);
                        const canPreview = !!previewDefinition(report);
                        return (
                            <li key={report.id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-4">
                                <div className="min-w-0 flex-1 basis-60">
                                    <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
                                        <HoverLink href={`/dashboard/reports/custom/${report.id}`} onClick={() => countOpen(report.id)} className="min-w-0 break-words font-medium underline-offset-4 hover:underline focus-visible:underline">{report.name}</HoverLink>
                                        {retired ? <Badge tone="warning">No longer used</Badge> : null}
                                        {report.isPublic === false ? <Badge tone="neutral">{report.createdBy === user?.id ? "Only me" : "Private"}</Badge> : null}
                                        {version === 0 ? <Badge tone="warning">Draft, not published</Badge> : report.draft ? <Badge tone="info">Unpublished changes</Badge> : null}
                                    </p>
                                    <p className="mt-0.5 text-xs text-muted-foreground">{savedReportRecords(report)} · Created {formatWorkspaceDate(report.createdAt)}{opened > 0 ? ` · Opened ${opened === 1 ? "once" : `${opened} times`}` : ""}</p>
                                </div>
                                <div className="flex min-w-0 flex-wrap items-center gap-1">
                                    {version > 0 && mayExportReport(user, report) ? <QueueExportButton moduleName="REPORTS" filters={designOf(report.config) ? designedExportRequest(report.id, "") : { reportKind: "CUSTOM", customReportId: report.id }} label="Export" size="sm" variant="ghost" /> : null}
                                    <Button size="icon-sm" variant="ghost" aria-pressed={favourite} onClick={() => onStar(`custom:${report.id}`, !favourite, report.name)} aria-label={favourite ? `Remove ${report.name} from favourites` : `Add ${report.name} to favourites`}>
                                        <Star className={cn("size-4", favourite ? "fill-amber-500 text-amber-500" : "text-muted-foreground")} />
                                    </Button>
                                    {canPreview || rights.create || rights.change ? <DropdownMenu>
                                        <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={`More for ${report.name}`}><MoreVertical className="size-4" /></Button></DropdownMenuTrigger>
                                        <DropdownMenuContent align="end">
                                            {canPreview ? <DropdownMenuItem onClick={() => setPreviewing(report)}>Preview</DropdownMenuItem> : null}
                                            {rights.change && (version === 0 || report.draft) ? <DropdownMenuItem onClick={() => publishVersion(report.id)}>Publish changes</DropdownMenuItem> : null}
                                            {rights.change ? <DropdownMenuItem onClick={() => setHistoryReportId(report.id)}>Version history</DropdownMenuItem> : null}
                                            {rights.create ? <DropdownMenuItem onClick={() => cloneReport(report)}>Make a copy</DropdownMenuItem> : null}
                                            {rights.change ? <DropdownMenuItem onClick={() => transferOwner(report.id)}>Change owner</DropdownMenuItem> : null}
                                            {rights.change ? <DropdownMenuItem onClick={() => toggleDeprecation(report)}>{retired ? "Use it again" : "Mark as no longer used"}</DropdownMenuItem> : null}
                                            {rights.remove ? <DropdownMenuItem variant="destructive" onClick={() => handleDelete(report.id)}>Delete</DropdownMenuItem> : null}
                                        </DropdownMenuContent>
                                    </DropdownMenu> : null}
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}
            <ArchivedItemsSection kind="custom-report" basePath="/reports/custom" noun="report" title="Archived reports" refreshToken={archiveToken} onChange={fetchReports} />
            <ReportVersionHistoryDialog reportId={historyReportId} onClose={() => setHistoryReportId(null)} onRestored={fetchReports} />
            {previewing ? <ReportPreviewDialog report={previewing} onClose={() => setPreviewing(null)} /> : null}
        </div>
    );
}

// What the report runs now: the published version, or the draft before the first publish.
const previewDefinition = (report: any) => {
    const definition = (Number(report.currentVersion ?? 0) > 0 ? report.config : report.draft?.config ?? report.config)?.queryDefinition;
    return definition?.root && Array.isArray(definition.fields) && definition.fields.length ? definition : null;
};

/** The template's Export action counts for the records a report lists (the server checks the same). */
export const mayExportReport = (user: unknown, report: any) => {
    const design = designOf(report?.config);
    if (design) return mayExportRecords(user as any, designExportRecords(design, false));
    const definition = report?.config?.queryDefinition;
    return !definition?.root || mayExportRecords(user as any, [definition.root, ...(definition.fields ?? []).map((field: any) => field?.object)]);
};

function ReportPreviewDialog({ report, onClose }: { report: any; onClose: () => void }) {
    const [result, setResult] = useState<ReportRowsResult | null>(null);
    const [error, setError] = useState<{ text: string; closed: boolean } | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let current = true;
        apiFetch<ReportRowsResult>("/reports/query", { method: "POST", body: JSON.stringify({ ...(Number(report.currentVersion ?? 0) > 0 ? { reportId: report.id } : previewDefinition(report)), limit: PREVIEW_ROWS }) })
            .then((data) => { if (current) setResult(data); })
            .catch((failure: any) => { if (current) setError({ text: failure?.message || "The rows could not be loaded.", closed: failure?.status === 403 }); });
        return () => { current = false; };
    }, [report, attempt]);
    return (
        <StandardDialog open onClose={onClose} title={report.name} maxWidth="md" subtitle={`${savedReportRecords(report)}. The first ${PREVIEW_ROWS} rows.`}
            actions={<><Button variant="ghost" onClick={onClose}>Close</Button><Button asChild><HoverLink href={`/dashboard/reports/custom/${report.id}`}>Open report</HoverLink></Button></>}>
            {error ? <ErrorState kind={error.closed ? "permission" : "error"} description={error.text} onRetry={error.closed ? undefined : () => { setError(null); setAttempt((value) => value + 1); }} />
                : !result ? <Skeleton className="h-60 rounded-xl" />
                    : result.rows.length === 0 ? <EmptyState variant="inline" title="No matching records" />
                        : <ReportRows result={result} title={report.name} />}
        </StandardDialog>
    );
}

/** "Leads", from the report's own records or its stored module. */
export function savedReportRecords(report: { module?: string | null; config?: { queryDefinition?: { root?: string } | null } | null }): string {
    const design = designOf(report.config);
    if (design) return designRecords(design).map((records) => DESIGN_RECORD_LABEL[records]).join(", ");
    const root = String(report.config?.queryDefinition?.root ?? report.module ?? "").toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
    return ROOT_OPTIONS.find((option) => option.value === root)?.label ?? "Records";
}
