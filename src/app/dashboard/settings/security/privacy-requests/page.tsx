'use client';

import { PageHeader } from "@/components/layout/page-header";

import React, { useState, useEffect } from 'react';
import { ShieldCheck, Plus, Download, Trash2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { formatWorkspaceDate } from '@/lib/date-format';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { EmptyState } from '@/components/common/empty-state';
import { TableSkeleton } from '@/components/common/skeletons';
import { ErrorState } from '@/components/common/error-state';
import { humanizeEnum } from '@/lib/display/status';
import { formatCount } from '@/lib/display/format';
import { NewPrivacyRequest } from './new-privacy-request';

interface GDPRRequest {
    id: string;
    contactEmail: string;
    type: string;
    status: string;
    createdAt: string;
    filePath?: string;
    error?: string | null;
    /** How many leads an export's file holds (from 27 Dec 2026). */
    leads?: number | null;
}

// GET /governance/gdpr/requests returns at most this many of the most recent requests.
const REQUEST_HISTORY_LIMIT = 100;

const STATUS_TONE: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'neutral'> = {
    COMPLETED: 'success',
    PARTIAL: 'warning',
    FAILED: 'danger',
    PROCESSING: 'info',
};

// Only a finished export has a file to hand over (a DELETE request never does).
function canDownload(req: GDPRRequest) {
    return req.type === 'EXPORT' && !!req.filePath && (req.status === 'COMPLETED' || req.status === 'PARTIAL');
}

function filenameFromContentDisposition(header: string | null, fallback: string) {
    const match = header?.match(/filename="?([^";]+)"?/i);
    return match?.[1]?.trim() || fallback;
}

export default function GDPRPage() {
    const [requests, setRequests] = useState<GDPRRequest[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [isAdding, setIsAdding] = useState(false);
    const [downloadingId, setDownloadingId] = useState<string | null>(null);

    useEffect(() => {
        fetchRequests();
    }, []);

    const fetchRequests = async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch('/governance/gdpr/requests');
            setRequests(data || []);
        } catch (err) {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    };

    // GET /governance/gdpr/requests/<id>/download streams the JSON file. Fetched (not a plain
    // link) so a failure shows as a message here instead of an error page.
    const handleDownload = async (req: GDPRRequest) => {
        setDownloadingId(req.id);
        try {
            const response = await fetch(`/api/governance/gdpr/requests/${req.id}/download`);
            if (!response.ok) {
                const body = await response.json().catch(() => ({}));
                throw new Error(body?.message || body?.error || "The file couldn't be downloaded.");
            }
            const url = URL.createObjectURL(await response.blob());
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = filenameFromContentDisposition(response.headers.get('Content-Disposition'), `privacy-export-${req.id}.json`);
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 10000);
        } catch (err: any) {
            toast.error(err?.message || "The file couldn't be downloaded.");
        } finally {
            setDownloadingId(null);
        }
    };

    const newButton = (variant?: "outline") => <Button variant={variant} onClick={() => setIsAdding(true)}><Plus className="size-4" />New request</Button>;

    return (
        <div className="min-w-0">
            <PageHeader title="Data privacy requests" description="Export or erase a person's data when they ask." primaryAction={newButton()} />
            <p className="mb-3 text-sm text-muted-foreground">A request covers every lead with the person&apos;s email. You see the leads before anything is exported or deleted. A deletion can&apos;t be undone.</p>

            {loading ? (
                <TableSkeleton rows={5} columns={5} hasToolbar={false} />
            ) : loadError ? (
                <ErrorState description="Privacy requests couldn't be loaded." onRetry={fetchRequests} />
            ) : requests.length === 0 ? (
                <EmptyState icon={<ShieldCheck />} title="No privacy requests yet" description="When someone asks for their data or to be forgotten, start the request here." action={newButton("outline")} />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Date</TableHead>
                                <TableHead>Contact email</TableHead>
                                <TableHead>Type</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {requests.map((req) => (
                                <TableRow key={req.id}>
                                    <TableCell>{formatWorkspaceDate(req.createdAt)}</TableCell>
                                    <TableCell data-label="Contact email" className="max-w-[22rem] whitespace-normal break-all">{req.contactEmail}</TableCell>
                                    <TableCell data-label="Type">
                                        <span className="inline-flex items-center gap-1.5">
                                            {req.type === 'EXPORT' ? <Download className="size-3.5 text-muted-foreground" aria-hidden /> : <Trash2 className="size-3.5 text-muted-foreground" aria-hidden />}
                                            {req.type === 'EXPORT' ? 'Export' : req.type === 'DELETE' ? 'Deletion' : humanizeEnum(req.type)}
                                            {(req.leads ?? 1) > 1 ? <span className="text-muted-foreground">{formatCount(req.leads!)} leads</span> : null}
                                        </span>
                                    </TableCell>
                                    <TableCell data-label="Status">
                                        <Badge tone={STATUS_TONE[req.status] ?? 'neutral'}>{humanizeEnum(req.status)}</Badge>
                                        {req.error ? <div className="mt-1 max-w-72 whitespace-normal break-words text-xs text-destructive">{req.error}</div> : null}
                                    </TableCell>
                                    <TableCell className="text-right">
                                        {canDownload(req) ? (
                                            <Button variant="ghost" size="sm" onClick={() => handleDownload(req)} isLoading={downloadingId === req.id}>
                                                {downloadingId === req.id ? null : <Download className="size-4" />}
                                                Download
                                            </Button>
                                        ) : null}
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                    {requests.length >= REQUEST_HISTORY_LIMIT ? (
                        <p className="border-t px-3 py-2 text-xs text-muted-foreground">
                            Showing the {formatCount(REQUEST_HISTORY_LIMIT)} most recent requests. Older ones aren&apos;t listed here.
                        </p>
                    ) : null}
                </div>
            )}

            {isAdding ? <NewPrivacyRequest onClose={() => setIsAdding(false)} onDone={fetchRequests} /> : null}
        </div>
    );
}
