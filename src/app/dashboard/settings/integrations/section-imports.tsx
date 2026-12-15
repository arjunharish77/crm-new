"use client";

import { useState } from "react";
import { Upload, Info, Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { IMPORT_STATUS_CLASSNAMES } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";

const FINISHED_IMPORT_STATUSES = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED', 'FAILED']);

// P3 WP-3M: every row's outcome and reason as a CSV (cells are formula-safe on the server). Fetched rather
// than linked, so a failure shows as a message here.
async function downloadImportReport(jobId: string) {
    const response = await fetch(`/api/integrations/csv/jobs/${encodeURIComponent(jobId)}/report`);
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.message || "The report couldn't be downloaded.");
    }
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `import-report-${jobId.slice(0, 8)}.csv`;
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// The "imports" section of Settings › Integrations.
export function ImportsSection({ s }: { s: IntegrationsSettings }) {
    const { imports, setIsImportOpen, handleCancelImportJob, handleApproveImportJob, handleRejectImportJob } = s;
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
        <div className="min-w-0 space-y-4">
                    <div className="flex min-w-0 flex-wrap items-center justify-between">
                        <h2 className="text-lg font-semibold">Recent Imports</h2>
                        <Button variant="outline" onClick={() => setIsImportOpen(true)}>
                            <Upload className="size-4" />
                            Import CSV
                        </Button>
                    </div>

                    {imports.length === 0 ? (
                        <Alert variant="info">
                            <Info />
                            <AlertDescription>No recent imports found.</AlertDescription>
                        </Alert>
                    ) : (
                        <Card className="overflow-hidden py-0">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Module</TableHead>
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
                                            <TableCell>{job.module}</TableCell>
                                            <TableCell>
                                                <Badge variant="outline" className={IMPORT_STATUS_CLASSNAMES[job.status]}>{job.status.replace(/_/g, ' ')}</Badge>
                                            </TableCell>
                                            <TableCell>{job.stats?.created ?? 0}</TableCell>
                                            <TableCell>{job.stats?.updated ?? 0}</TableCell>
                                            <TableCell>{job.stats?.skipped ?? 0}</TableCell>
                                            <TableCell>{job.stats?.failed ?? 0}</TableCell>
                                            <TableCell className="whitespace-normal">
                                                {job.errors?.slice(0, 2).map((error) => `Row ${error.row}: ${error.message}`).join(' | ') || '-'}
                                            </TableCell>
                                            <TableCell className="whitespace-nowrap">
                                                {job.status === 'PENDING_APPROVAL' && (
                                                    <div className="flex min-w-0 flex-wrap gap-1">
                                                        <Button size="sm" variant="outline" onClick={() => handleApproveImportJob(job.id)}>Approve</Button>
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
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </Card>
                    )}
                </div>
    );
}
