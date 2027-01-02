"use client";

import { useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { Upload, Download, FileUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/common/empty-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { IMPORT_STATUS_CLASSNAMES } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";
import { downloadImportReport } from "@/components/imports/download-report";
import { PreparedImportButton, preparedOutcome, preparedWords } from "@/components/imports/prepared-import";
import { UndoImportButton } from "@/components/imports/undo-import";
import { canUndoImport } from "@/lib/import-undo";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { plainStatus } from "@/lib/display/labels";
import { humanizeEnum } from "@/lib/display/status";

const FINISHED_IMPORT_STATUSES = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED', 'FAILED']);

// The "imports" section of Settings › Integrations.
export function ImportsSection({ s }: { s: IntegrationsSettings }) {
    const { imports, fetchImports, sectionState, setIsImportOpen, handleCancelImportJob, handleApproveImportJob, handleRejectImportJob } = s;
    const [downloadingId, setDownloadingId] = useState<string | null>(null);
    const handleDownloadReport = async (jobId: string) => {
        setDownloadingId(jobId);
        try {
            await downloadImportReport(jobId);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "The report couldn't be downloaded.");
        } finally {
            setDownloadingId(null);
        }
    };
    return (
        <div className="min-w-0">
                    <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">Recent imports from CSV files, newest first.</p>
                        {/* Piece 4: leads and opportunities are imported with the step-by-step wizard (also on
                            the Leads and Opportunities lists); the dialog stays for activities and saved-mapping upkeep. */}
                        <div className="flex min-w-0 flex-wrap gap-2">
                            <Button size="sm" asChild>
                                <HoverLink href="/dashboard/imports/new?module=LEAD">
                                    <FileUp className="size-4" />
                                    Import leads
                                </HoverLink>
                            </Button>
                            <Button size="sm" variant="outline" asChild>
                                <HoverLink href="/dashboard/imports/new?module=OPPORTUNITY">Import opportunities</HoverLink>
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setIsImportOpen(true)}>
                                <Upload className="size-4" />
                                Quick import (all modules)
                            </Button>
                        </div>
                    </div>

                    {/* The list is read when this tab is first opened: until it answers, rows stand in (not "No imports yet"). */}
                    {imports.length === 0 && sectionState.imports === 'loading' ? (
                        <TableSkeleton rows={4} columns={10} hasToolbar={false} />
                    ) : imports.length === 0 ? (
                        <div className="rounded-lg border bg-card"><EmptyState variant="inline" title="No imports yet" description="Imports you run show here with their results." /></div>
                    ) : (
                        <div className="overflow-hidden rounded-lg border bg-card">
                            <Table exportName="Imports">
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>File</TableHead>
                                        <TableHead>Records</TableHead>
                                        <TableHead>Date</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead>Created</TableHead>
                                        <TableHead>Updated</TableHead>
                                        <TableHead>Skipped</TableHead>
                                        <TableHead>Failed</TableHead>
                                        <TableHead>Errors</TableHead>
                                        <TableHead></TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {imports.map((job) => (
                                        <TableRow key={job.id}>
                                            <TableCell><span className="block max-w-48 truncate" title={job.filePath ?? undefined}>{job.filePath || '—'}</span>{job.prepared ? <span className="mt-0.5 block max-w-48 whitespace-normal text-xs text-muted-foreground">{preparedWords(job)}{job.status === 'PENDING_APPROVAL' ? `. ${preparedOutcome(job)}.` : null}</span> : null}</TableCell>
                                            <TableCell>{humanizeEnum(job.module)}</TableCell>
                                            <TableCell className="whitespace-nowrap">{formatWorkspaceDateTime(job.createdAt)}</TableCell>
                                            <TableCell>
                                                <Badge variant="outline" className={IMPORT_STATUS_CLASSNAMES[job.status]}>{plainStatus(job.status)}</Badge>
                                                {job.stats?.undone ? <div className="mt-0.5 whitespace-nowrap text-xs text-muted-foreground">{job.stats.undone.toLocaleString('en-IN')} undone</div> : null}
                                            </TableCell>
                                            <TableCell>{job.stats?.created ?? 0}</TableCell>
                                            <TableCell>{job.stats?.updated ?? 0}</TableCell>
                                            <TableCell>{job.stats?.skipped ?? 0}</TableCell>
                                            <TableCell>{job.stats?.failed ?? 0}</TableCell>
                                            <TableCell className="w-full whitespace-normal text-xs">
                                                {job.errors?.slice(0, 2).map((error) => `Row ${error.row}: ${error.message}`).join(' | ') || '—'}
                                            </TableCell>
                                            <TableCell className="whitespace-nowrap">
                                                {job.status === 'PENDING_APPROVAL' && (
                                                    <div className="flex min-w-0 flex-wrap gap-1">
                                                        {/* What an AI app prepared is started from the window that shows its rows. */}
                                                        {job.prepared ? <PreparedImportButton job={job} onStart={() => handleApproveImportJob(job.id)} />
                                                            : <Button size="sm" variant="outline" onClick={() => handleApproveImportJob(job.id)}>Approve</Button>}
                                                        <Button size="sm" variant="ghost" onClick={() => handleRejectImportJob(job.id)}>Reject</Button>
                                                    </div>
                                                )}
                                                {(job.status === 'QUEUED' || job.status === 'PROCESSING') && (
                                                    <Button size="sm" variant="ghost" onClick={() => handleCancelImportJob(job.id)}>Cancel</Button>
                                                )}
                                                {FINISHED_IMPORT_STATUSES.has(job.status) && (
                                                    <Button size="sm" variant="ghost" disabled={downloadingId === job.id} onClick={() => handleDownloadReport(job.id)} aria-label="Download the row report">
                                                        <Download className="size-4" />
                                                        Report
                                                    </Button>
                                                )}
                                                {canUndoImport(job) && <UndoImportButton jobId={job.id} onDone={fetchImports} />}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    )}
                </div>
    );
}
