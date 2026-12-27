"use client";

import Link from "next/link";
import { AlertTriangle, CheckCircle2, Download, History, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCount } from "@/lib/display/format";
import { IMPORT_STATUS_CLASSNAMES, type ImportJob } from "@/app/dashboard/settings/integrations/integrations-shared";
import { IMPORT_HISTORY_HREF, MODULE_NOUN, type WizardModule } from "./import-mapping";
import { ACTIVE_JOB_STATUSES, jobStatusText } from "./wizard-state";
import { UndoImportButton } from "./undo-import";
import { canUndoImport, undoNoun } from "@/lib/import-undo";

const REPORT_STATUSES = new Set(["COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED", "FAILED"]);

// Step 5: the import job: its status (polled while it runs), counts, the approval state for an
// import that updates existing records, then the row report and the way back.
export function ImportStep({ module, job, canApprove, busy, downloading, onApprove, onReject, onCancel, onDownloadReport, onStartOver, onUndone }: {
    module: WizardModule;
    job: ImportJob;
    canApprove: boolean;
    busy: boolean;
    downloading: boolean;
    onApprove: () => void;
    onReject: () => void;
    onCancel: () => void;
    onDownloadReport: () => void;
    onStartOver: () => void;
    onUndone: () => void;
}) {
    const noun = MODULE_NOUN[module];
    const stats = job.stats ?? { total: 0, processed: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
    const total = Math.max(0, stats.total ?? 0);
    const processed = Math.min(total, Math.max(0, stats.processed ?? 0));
    const percent = total > 0 ? Math.round((processed / total) * 100) : 0;
    const running = ACTIVE_JOB_STATUSES.has(job.status) && job.status !== "PENDING_APPROVAL";
    const finished = REPORT_STATUSES.has(job.status);
    return (
        <div className="min-w-0 space-y-4">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold">Import</h2>
                <Badge variant="outline" data-job-status={job.status} className={IMPORT_STATUS_CLASSNAMES[job.status]}>{jobStatusText(job.status)}</Badge>
            </div>

            <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
                {job.status === "QUEUED" ? `Your import is queued. It runs in the background; you can leave this page and check it later in Import history.` : null}
                {job.status === "PROCESSING" ? `Importing ${noun.many}… ${formatCount(processed)} of ${formatCount(total)} rows done.` : null}
                {job.status === "PENDING_APPROVAL" ? `This import updates existing ${noun.many}, so it waits for an admin’s approval before it runs.` : null}
                {job.status === "COMPLETED" ? `Done. Every row was handled.` : null}
                {job.status === "COMPLETED_WITH_ERRORS" ? `Done, but some rows weren’t imported. The row report says why for each one.` : null}
                {job.status === "CANCELLED" ? `The import was cancelled. Rows before that point were imported.` : null}
                {job.status === "FAILED" ? `The import stopped with an error. The row report shows which rows were handled.` : null}
                {job.status === "REJECTED" ? `The import was rejected and didn’t run.` : null}
            </p>

            {running || finished ? (
                <div className="min-w-0 space-y-1">
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Import progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">{percent}%</p>
                </div>
            ) : null}

            <dl className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
                {([["Created", stats.created], ["Updated", stats.updated], ["Skipped", stats.skipped], ["Failed", stats.failed]] as const).map(([label, value]) => (
                    <div key={label} data-stat={label} className="min-w-0 rounded-lg border bg-card p-3">
                        <dt className="text-xs text-muted-foreground">{label}</dt>
                        <dd className="mt-1 text-xl font-semibold tabular-nums">{formatCount(value ?? 0)}</dd>
                    </div>
                ))}
            </dl>

            {job.status === "PENDING_APPROVAL" ? (
                <Alert variant="destructive" data-approval>
                    <AlertTriangle />
                    <AlertDescription>
                        <span>{canApprove ? "Approve it to start the import, or reject it." : "An admin with Integrations access can approve it in Import history."}</span>
                        {canApprove ? (
                            <span className="mt-2 flex flex-wrap gap-2">
                                <Button type="button" size="sm" disabled={busy} onClick={onApprove}>Approve and run</Button>
                                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onReject}>Reject</Button>
                            </span>
                        ) : null}
                    </AlertDescription>
                </Alert>
            ) : null}

            {running ? (
                <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                    Updating every few seconds.
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel import</Button>
                </p>
            ) : null}

            {finished ? (
                <Alert variant="info">
                    <CheckCircle2 />
                    <AlertDescription>
                        <span>The row report lists every row’s outcome (created, updated, skipped or failed) and the reason.{job.stats?.undone ? ` Undone: ${undoNoun(module, job.stats.undone)} moved to the recycle bin.` : ""}</span>
                        <span className="mt-2 flex flex-wrap gap-2">
                            <Button type="button" size="sm" variant="outline" disabled={downloading} onClick={onDownloadReport}>
                                <Download className="size-4" />
                                {downloading ? "Downloading…" : "Download row report"}
                            </Button>
                            {canUndoImport(job) ? <UndoImportButton jobId={job.id} variant="outline" onDone={onUndone} /> : null}
                        </span>
                    </AlertDescription>
                </Alert>
            ) : null}

            <div className="flex min-w-0 flex-wrap gap-2 border-t pt-4">
                <Button asChild>
                    <Link href={noun.listHref}>Back to {noun.listLabel}</Link>
                </Button>
                <Button asChild variant="outline">
                    <Link href={IMPORT_HISTORY_HREF}><History className="size-4" />Import history</Link>
                </Button>
                {!running && job.status !== "PENDING_APPROVAL" ? (
                    <Button type="button" variant="ghost" onClick={onStartOver}>Import another file</Button>
                ) : null}
            </div>
        </div>
    );
}
