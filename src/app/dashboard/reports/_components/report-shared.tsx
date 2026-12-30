"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";

export type ReportRoot = "lead" | "opportunity" | "activity" | "application" | "target";

export const ROOT_OPTIONS: Array<{ value: ReportRoot; label: string }> = [
    { value: "lead", label: "Leads" },
    { value: "opportunity", label: "Opportunities" },
    { value: "activity", label: "Activities" },
    { value: "application", label: "Applications" },
    { value: "target", label: "Results of targets" },
];
/** What a metric can count: a target's result isn't one of the records it counts by day. */
/** The records on offer here: not applications where this person can't use them (`catalog`, loadReportCatalog). `current`: what a report has already. */
export const openRoots = (options: typeof ROOT_OPTIONS, catalog: Record<string, string[]>, current: string) => options.filter((option) => option.value !== "application" || option.value === current || catalog.application?.length);
export const METRIC_ROOT_OPTIONS = ROOT_OPTIONS.filter((option) => option.value !== "target");


export { OBJECT_LABELS, formatFieldLabel } from "@/lib/report-fields";


// Task/TelephonyCallLog/Case are join-only satellites reachable from lead/opportunity roots
// only (see reporting-query.ts's buildJoinContexts) -- not from activity, since Case has no
// activityId at all and this pass kept Task/TelephonyCallLog consistent with it rather than
// giving them a join path Case can't have. Real, pre-existing gap fixed alongside the metric
// layer below: these three (plus their owner/type/status/priority satellites) were already
// supported by the query engine but never appeared in this picker, so the custom-report-builder
// itself couldn't reach them either -- the same class of "built but not wired to the UI" bug as
// the earlier funnel_explorer catalog omission.
const NEW_SATELLITE_OBJECTS = ["task", "taskOwner", "telephonyCall", "telephonyAgent", "case", "caseType", "caseStatus", "casePriority", "caseOwner"];

// Gap checklist Module 17, item 2 ("dataset catalog" -- communications/journeys/scoring).
// Reachable from both lead and opportunity roots, same polymorphic entityType/recordType join
// as assignmentLog.
const SHARED_EVENT_OBJECTS = ["communication", "journeyEnrollment", "recordScore"];

// Opportunity-only: CommissionLedger has no leadId at all -- partner/payout association only
// ever exists at the Opportunity level (see reporting-query.ts's FIELD_CATALOG comments).
const PARTNER_OBJECTS = ["commissionLedger", "partner", "payout"];


export const OBJECTS_BY_ROOT: Record<ReportRoot, string[]> = {
    lead: ["lead", "leadOwner", "opportunity", "opportunityOwner", "stage", "activity", "activityType", "activityCreator", "assignmentLog", "assignedTo", ...NEW_SATELLITE_OBJECTS, ...SHARED_EVENT_OBJECTS],
    opportunity: ["opportunity", "opportunityOwner", "lead", "leadOwner", "stage", "activity", "activityType", "activityCreator", "assignmentLog", "assignedTo", ...NEW_SATELLITE_OBJECTS, ...SHARED_EVENT_OBJECTS, ...PARTNER_OBJECTS],
    activity: ["activity", "activityType", "activityCreator", "lead", "leadOwner", "opportunity", "opportunityOwner", "stage"],
    application: ["application", "applicationOwner", "customField", "lead", "leadOwner", "opportunity", "opportunityOwner", "stage"],
    target: ["target"],
};


// The inbuilt reports live in src/lib/report-catalog.ts; the name is kept here for older imports.
export { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";


// Gap checklist Module 17 ("dashboard/report versioning" -- change history + rollback).
export function ReportVersionHistoryDialog({ reportId, atOnce = false, onClose, onRestored }: { reportId: string | null; /** A restored version is what runs at once: a report an AI app designed has no draft. */ atOnce?: boolean; onClose: () => void; onRestored: () => void }) {
    const [versions, setVersions] = useState<any[]>([]);
    const [loading, setLoading] = useState(false);
    const [restoringVersion, setRestoringVersion] = useState<number | null>(null);

    useEffect(() => {
        if (!reportId) return;
        setLoading(true);
        apiFetch<any[]>(`/reports/custom/${reportId}/versions`)
            .then((data) => setVersions(Array.isArray(data) ? data : []))
            .catch((error: any) => toast.error(error.message || "The versions couldn't be loaded"))
            .finally(() => setLoading(false));
    }, [reportId]);

    const restore = async (version: number) => {
        if (!reportId) return;
        setRestoringVersion(version);
        try {
            await apiFetch(`/reports/custom/${reportId}/versions/${version}/restore`, { method: "POST" });
            if (atOnce) toast.success(`Back to version ${version}`);
            else toast.success(`Version ${version} is now the draft`, { description: "Publish it to make it what runs." });
            onRestored();
            onClose();
        } catch (error: any) {
            toast.error(error.message || "That version couldn't be restored");
        } finally {
            setRestoringVersion(null);
        }
    };

    return (
        <StandardDialog open={!!reportId} onClose={onClose} title="Version history" subtitle={atOnce ? "Restoring a version changes the report at once, for everyone who can see it." : "Restoring a version makes it the draft; nothing that runs changes until you publish."}>
            {loading ? (
                <Skeleton className="m-4 h-24 rounded-xl" />
            ) : versions.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">No published versions yet. Publish the report to create the first one.</p>
            ) : (
                <div className="space-y-2 p-4">
                    {versions.map((version) => (
                        <div key={version.id} className="flex min-w-0 flex-wrap items-center justify-between rounded-lg bg-accent p-3">
                            <div>
                                <div className="text-sm font-bold">Version {version.version}</div>
                                <div className="text-xs text-muted-foreground">
                                    {version.publishNotes || "No notes"} · {formatWorkspaceDate(version.publishedAt)}
                                </div>
                            </div>
                            <Button size="sm" variant="outline" onClick={() => restore(version.version)} disabled={restoringVersion === version.version}>
                                <RotateCcw className="size-4" />
                                {restoringVersion === version.version ? "Restoring…" : atOnce ? "Restore" : "Restore as draft"}
                            </Button>
                        </div>
                    ))}
                </div>
            )}
        </StandardDialog>
    );
}
