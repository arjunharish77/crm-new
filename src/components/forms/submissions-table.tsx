"use client";

import { useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ColumnDef } from "@tanstack/react-table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import {
    MoreHorizontal as MoreHorizIcon,
    ExternalLink as OpenInNewIcon,
    RefreshCw as RefreshIcon,
    Copy as ContentCopyIcon,
    Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ErrorState } from "@/components/common/error-state";
import { DataTable } from "@/components/ui/data-table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { apiFetch } from "@/lib/api";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

interface Submission {
    id: string;
    createdAt: string;
    status: "PROCESSED" | "SPAM" | "DUPLICATE" | "ERROR";
    spamScore: number;
    isDuplicate?: boolean;
    lead?: {
        id: string;
        name: string;
        email: string;
        status: string;
    };
    data: any;
    /** The campaign tags of the link ("google · cpc · mba"), and the page the form was on or opened from. */
    cameFrom?: string | null;
    page?: string | null;
}

interface SubmissionsTableProps {
    formId: string;
}

const STATUS_LABELS: Record<Submission["status"], string> = { PROCESSED: "Processed", SPAM: "Spam", DUPLICATE: "Duplicate", ERROR: "Failed" };

const STATUS_BADGE_CLASSNAMES: Record<Submission["status"], string> = {
    PROCESSED: "border-primary/20 bg-primary/8 text-primary",
    SPAM: "border-destructive/20 bg-destructive/8 text-destructive",
    DUPLICATE: "border-tertiary/25 bg-tertiary/12 text-tertiary",
    ERROR: "border-destructive/20 bg-destructive/8 text-destructive",
};

export function SubmissionsTable({ formId }: SubmissionsTableProps) {
    const [submissions, setSubmissions] = useState<Submission[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [total, setTotal] = useState(0);
    const [processed, setProcessed] = useState(0);
    const [pageIndex, setPageIndex] = useState(0);
    // This person sees only the submissions of leads they can open; the page says so.
    const [limited, setLimited] = useState(false);
    const limit = 20;

    const fetchSubmissions = async () => {
        setLoading(true);
        setError(null);
        try {
            const data = await apiFetch(`/forms/${formId}/submissions?limit=${limit}&offset=${pageIndex * limit}`);
            setSubmissions(Array.isArray(data.submissions) ? data.submissions : []);
            setTotal(typeof data.total === "number" ? data.total : 0);
            setProcessed(typeof data.processed === "number" ? data.processed : 0);
            setLimited(data.limited === true);
        } catch (fetchError) {
            console.error(fetchError);
            setError("The submissions couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchSubmissions();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [formId, pageIndex]);

    const copyAnswers = async (submission: Submission) => {
        try {
            await navigator.clipboard.writeText(JSON.stringify(submission.data, null, 2));
            toast.success("Copied");
        } catch {
            toast.error("Couldn't copy");
        }
    };

    const columns = useMemo<ColumnDef<Submission, any>[]>(() => [
        {
            accessorKey: "createdAt",
            header: "Date",
            size: 170,
            cell: ({ row }) => (
                <span className="whitespace-nowrap font-semibold">
                    {formatWorkspaceDateTime(row.original.createdAt)}
                </span>
            ),
        },
        {
            accessorKey: "status",
            header: "Status",
            size: 120,
            cell: ({ row }) => (
                <>
                    <Badge variant="outline" className={cn("font-bold text-xs", STATUS_BADGE_CLASSNAMES[row.original.status])}>
                        {STATUS_LABELS[row.original.status] ?? "Unknown"}
                    </Badge>
                    {row.original.isDuplicate ? <Badge variant="outline" className="ml-1 text-xs font-semibold">Duplicate</Badge> : null}
                </>
            ),
        },
        {
            id: "lead",
            header: "Lead",
            size: 200,
            cell: ({ row }) => {
                const lead = row.original.lead;
                if (!lead) return <span className="text-sm text-muted-foreground">—</span>;
                return (
                    <HoverLink
                        href={`/dashboard/leads/${lead.id}`}
                        className="inline-flex items-center gap-1 font-bold text-primary no-underline hover:underline"
                    >
                        {lead.name}
                        <OpenInNewIcon className="size-3.5 text-muted-foreground" />
                    </HoverLink>
                );
            },
        },
        {
            id: "email",
            header: "Email",
            size: 220,
            cell: ({ row }) => (
                <span className="text-sm">
                    {row.original.lead?.email || row.original.data?.email || row.original.data?.Email || "—"}
                </span>
            ),
        },
        {
            id: "cameFrom",
            header: "Came from",
            size: 220,
            cell: ({ row }) => {
                const { cameFrom, page } = row.original;
                if (!cameFrom && !page) return <span className="text-sm text-muted-foreground">—</span>;
                return (
                    <div className="min-w-0 text-sm">
                        {cameFrom ? <p className="break-words">{cameFrom}</p> : null}
                        {page ? <p className="break-all text-xs text-muted-foreground">{page}</p> : null}
                    </div>
                );
            },
        },
        {
            id: "spamScore",
            header: "Spam score",
            size: 120,
            cell: ({ row }) => (
                <span className={cn("text-sm", row.original.spamScore > 0.5 ? "font-bold text-destructive" : "font-medium text-muted-foreground")}>
                    {(row.original.spamScore * 100).toFixed(0)}%
                </span>
            ),
        }
    ], []);

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-col justify-between gap-3 md:flex-row md:items-center">
                <div>
                    <h2 className="text-lg font-semibold tracking-tight">
                        Submissions ({total.toLocaleString("en-IN")})
                    </h2>
                    <p className="text-sm text-muted-foreground">
                        {limited ? "Submissions of leads you can open." : "Review captured form submissions, lead matches, and spam signals."}
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button aria-label="Refresh" variant="outline" size="icon-sm" onClick={fetchSubmissions} disabled={loading}>
                                {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshIcon className="size-4" />}
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Refresh</TooltipContent>
                    </Tooltip>
                    <QueueExportButton
                        moduleName="FORMS"
                        filters={{ exportScope: "SUBMISSIONS", formId }}
                        label="Export CSV"
                    />
                </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
                <Card className="min-w-[180px] gap-0 rounded-xl bg-primary/[0.03] px-3.5 py-2.5">
                    <p className="text-xs font-semibold text-muted-foreground">
                        Processed
                    </p>
                    <p className="mt-0.5 text-lg font-semibold">
                        {processed.toLocaleString("en-IN")}
                    </p>
                </Card>
                <Card className="min-w-[180px] gap-0 rounded-xl px-3.5 py-2.5">
                    <p className="text-xs font-semibold text-muted-foreground">
                        Needs review
                    </p>
                    <p className="mt-0.5 text-lg font-semibold">
                        {(total - processed).toLocaleString("en-IN")}
                    </p>
                </Card>
            </div>

            {error && (
                <ErrorState variant="inline" description={error} onRetry={fetchSubmissions} />
            )}

            <DataTable
                storageKey="form-submissions-table"
                columns={columns}
                data={submissions}
                getRowId={(row) => row.id}
                loading={loading}
                rowActions={(submission) => (
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button aria-label="Response actions" variant="ghost" size="icon-sm">
                                <MoreHorizIcon className="size-4" />
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44">
                            <DropdownMenuItem onClick={() => copyAnswers(submission)}>
                                <ContentCopyIcon className="size-4" />
                                Copy raw data
                            </DropdownMenuItem>
                            {submission.lead && (
                                <DropdownMenuItem asChild>
                                    <HoverLink href={`/dashboard/leads/${submission.lead.id}`}>
                                        <OpenInNewIcon className="size-4" />
                                        Open lead
                                    </HoverLink>
                                </DropdownMenuItem>
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}
                mobileCard={(submission) => (
                    <div className="space-y-1">
                        <div className="flex items-start justify-between gap-2">
                            {submission.lead
                                ? <HoverLink href={`/dashboard/leads/${submission.lead.id}`} className="min-w-0 break-words font-medium text-primary hover:underline">{submission.lead.name}</HoverLink>
                                : <span className="min-w-0 break-words font-medium">{submission.data?.email || submission.data?.Email || "No lead"}</span>}
                            <Badge variant="outline" className={cn("text-xs font-semibold", STATUS_BADGE_CLASSNAMES[submission.status])}>{STATUS_LABELS[submission.status] ?? "Unknown"}</Badge>
                        </div>
                        {submission.lead?.email ? <p className="break-all text-sm text-muted-foreground">{submission.lead.email}</p> : null}
                        {submission.cameFrom || submission.page ? <p className="break-words text-sm text-muted-foreground">Came from {submission.cameFrom || submission.page}</p> : null}
                        <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(submission.createdAt)} · spam score {(submission.spamScore * 100).toFixed(0)}%</p>
                    </div>
                )}
                emptyState={{
                    title: limited ? "No submissions to show" : "No submissions yet",
                    description: limited ? "You see a submission here when you can open its lead." : "New captures will appear here once this form starts receiving responses.",
                }}
                totalItems={total}
                pageIndex={pageIndex}
                pageSize={limit}
                pageSizeOptions={[limit]}
                onPaginationChange={({ pageIndex: nextPageIndex }) => setPageIndex(nextPageIndex)}
            />
        </div>
    );
}
