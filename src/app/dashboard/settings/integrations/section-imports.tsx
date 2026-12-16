"use client";

import { useState } from "react";
import Link from "next/link";
import { Upload, Info, Download, FileUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { IMPORT_STATUS_CLASSNAMES } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";
import { downloadImportReport } from "@/components/imports/download-report";

const FINISHED_IMPORT_STATUSES = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED', 'FAILED']);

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
                        {/* Piece 4: leads and opportunities are imported with the step-by-step wizard (also on
                            the Leads and Opportunities lists); the dialog stays for activities and saved-mapping upkeep. */}
                        <div className="flex min-w-0 flex-wrap gap-2">
                            <Button asChild>
                                <Link href="/dashboard/imports/new?module=LEAD">
                                    <FileUp className="size-4" />
                                    Import leads
                                </Link>
                            </Button>
                            <Button variant="outline" asChild>
                                <Link href="/dashboard/imports/new?module=OPPORTUNITY">Import opportunities</Link>
                            </Button>
                            <Button variant="ghost" onClick={() => setIsImportOpen(true)}>
                                <Upload className="size-4" />
                                Quick import (all modules)
                            </Button>
                        </div>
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
