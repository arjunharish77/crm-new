"use client";

import { useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ColumnDef } from "@tanstack/react-table";
import { Phone } from "lucide-react";
import { Lead } from "@/types/leads";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { NbaCountChip } from "@/components/next-best-action/nba-count-chip";
import { LeadStatusBadge, LeadStatusSelect } from "@/components/leads/lead-status";
import { formatWorkspaceDate, formatWorkspaceDateParts, formatWorkspaceDateTime, isPastDate } from "@/lib/date-format";
import { shortTimeAgo } from "@/components/leads/lead-times";
import { statusDisplay } from "@/lib/display/status";
import { leadScoreDisplay } from "@/lib/display/score";
import { cn } from "@/lib/utils";
import { PhoneText } from "@/components/common/phone-text";

export type LeadColumnActions = {
    // Inline status edit -- resolves once the PATCH settles (or throws), so the cell can
    // roll back optimistic UI on failure without the parent needing to know cell internals.
    // Absent when the person can't edit leads: the status shows as a plain badge.
    onStatusChange?: (lead: Lead, status: string) => Promise<void>;
    // Clicking the phone number places a click-to-call (with a Yes/No confirmation); absent when
    // phone calling is off, and the number is plain text. Never a tel: link.
    onCall?: (lead: Lead) => void;
    // Clicking the email address opens Send email for that lead.
    onEmail?: (lead: Lead) => void;
};

// Columns hidden until a user turns them on (decisions 5 and 21). Saved choices are kept.
export const LEAD_DEFAULT_HIDDEN = { email: false, createdAt: false, pendingNbaCount: false };

function StatusCell({ lead, onStatusChange }: { lead: Lead; onStatusChange: NonNullable<LeadColumnActions["onStatusChange"]> }) {
    const [status, setStatus] = useState(lead.status);
    const [saving, setSaving] = useState(false);

    // Keep in sync if the row's underlying data refetches with a different status (e.g.
    // another user changed it, or a filter/sort re-triggered a fetch).
    useEffect(() => setStatus(lead.status), [lead.status]);

    return (
        <LeadStatusSelect
            value={status}
            disabled={saving}
            ariaLabel={`Status for ${lead.name}`}
            className="max-w-full overflow-hidden"
            onChange={(next) => {
                const previous = status;
                setStatus(next);
                setSaving(true);
                onStatusChange(lead, next)
                    .catch(() => setStatus(previous))
                    .finally(() => setSaving(false));
            }}
        />
    );
}

const BAND_DOT: Record<string, string> = {
    success: "bg-status-success-foreground",
    warning: "bg-status-warning-foreground",
    danger: "bg-status-danger-foreground",
    info: "bg-status-info-foreground",
    neutral: "bg-status-neutral-foreground",
    accent: "bg-status-accent-foreground",
};

// One compact Score column: the rule score (0-100 from the workspace's scoring rules), with the
// source named in a tooltip. When model scoring is switched on and a lead has a model score, that
// shows instead as a number with a small band dot.
function ScoreCell({ lead }: { lead: Lead }) {
    const display = leadScoreDisplay(lead);
    if (display.kind === "NONE") return <span className="text-muted-foreground">—</span>;
    if (display.kind === "RULE") {
        return (
            <Tooltip>
                <TooltipTrigger asChild>
                    <span className="tabular-nums" tabIndex={0}>
                        {display.value}
                        <span className="sr-only">, {display.label}</span>
                    </span>
                </TooltipTrigger>
                <TooltipContent>{display.label}</TooltipContent>
            </Tooltip>
        );
    }
    const score = lead.predictiveScore!;
    const band = statusDisplay("scoreBand", score.scoreBand);
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-1.5 tabular-nums" tabIndex={0}>
                    <span aria-hidden className={cn("size-2 rounded-full", BAND_DOT[band.tone])} />
                    {display.value}
                    <span className="sr-only">, {band.label}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>
                {band.label} · {display.value}% likely to convert
            </TooltipContent>
        </Tooltip>
    );
}

function NextTaskCell({ lead }: { lead: Lead }) {
    const task = lead.nextTask;
    if (!task) return <span className="text-muted-foreground">—</span>;
    const due = task.dueAt ? new Date(task.dueAt) : null;
    const overdue = isPastDate(task.dueAt);
    return (
        <div className="min-w-0">
            <HoverLink
                href={`/dashboard/tasks?taskId=${task.id}`}
                onClick={(event) => event.stopPropagation()}
                className="block truncate hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
                {task.title}
            </HoverLink>
            {due ? (
                // "Overdue · 21 Dec": the full date is wider than the column, so it is in the tooltip.
                <span className={cn("block truncate text-xs", overdue ? "text-destructive" : "text-muted-foreground")} title={formatWorkspaceDate(task.dueAt)}>
                    {overdue ? "Overdue · " : ""}{formatWorkspaceDateParts(task.dueAt, { day: "numeric", month: "short" })}
                </span>
            ) : null}
        </div>
    );
}

// The sizes of the eight default columns (decision 5) with the checkbox and the row actions add up to
// under 1,130 px: the room a 1440 px screen has with the sidebar open. tests/lead-list-page.test.ts checks it.
export function buildLeadColumns(actions: LeadColumnActions): ColumnDef<Lead, any>[] {
    return [
        {
            accessorKey: "name",
            id: "name",
            header: "Name",
            enableSorting: true,
            size: 160,
            cell: ({ row }) => (
                <div className="min-w-0">
                    {/* The first cell is a real link (§11.6 F): middle-click and keyboard work. */}
                    <HoverLink
                        href={`/dashboard/leads/${row.original.id}`}
                        onClick={(event) => event.stopPropagation()}
                        className="block truncate font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        {row.original.name || row.original.email || "Unnamed lead"}
                    </HoverLink>
                    {row.original.company ? <span className="block truncate text-xs text-muted-foreground">{row.original.company}</span> : null}
                </div>
            ),
        },
        {
            accessorKey: "phone",
            id: "phone",
            header: "Phone",
            size: 164,
            cell: ({ row }) => {
                const lead = row.original;
                if (lead.phoneReviewReason) return <span title={lead.phoneReviewReason} className="text-status-warning-foreground">Needs review · {lead.phone}</span>;
                if (!lead.phone && !lead.phoneHidden) return <span className="text-muted-foreground">—</span>;
                const shown = lead.phone ? <PhoneText value={lead.phone} /> : <span className="text-muted-foreground">Hidden</span>;
                if (!actions.onCall) return <span className="tabular-nums">{shown}</span>;
                return (
                    <button
                        type="button"
                        onClick={(event) => { event.stopPropagation(); actions.onCall?.(lead); }}
                        className="inline-flex items-center gap-1.5 rounded-sm tabular-nums hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        <Phone className="size-3.5 text-muted-foreground" aria-hidden />
                        <span className="sr-only">Call {lead.name}: </span>
                        {shown}
                    </button>
                );
            },
        },
        {
            accessorKey: "status",
            id: "status",
            header: "Status",
            enableSorting: true,
            size: 163,
            // Read-only badge for people who can't edit leads (21 Dec 2026).
            cell: ({ row }) => actions.onStatusChange
                ? <StatusCell lead={row.original} onStatusChange={actions.onStatusChange} />
                : <LeadStatusBadge value={row.original.status} />,
        },
        {
            accessorKey: "ownerName",
            id: "owner",
            header: "Owner",
            enableSorting: true,
            size: 106,
            cell: ({ row }) => row.original.ownerName
                ? <span className="block truncate" title={row.original.ownerName}>{row.original.ownerName}</span>
                : <span className="text-muted-foreground">Unassigned</span>,
        },
        {
            accessorKey: "lastActivityAt",
            id: "lastActivityAt",
            header: "Last activity",
            enableSorting: true,
            size: 112,
            cell: ({ row }) => row.original.lastActivityAt
                ? <span className="text-muted-foreground" title={formatWorkspaceDateTime(row.original.lastActivityAt)}>{shortTimeAgo(row.original.lastActivityAt)}</span>
                : <span className="text-muted-foreground">None yet</span>,
        },
        {
            id: "nextTask",
            header: "Next task",
            size: 126,
            cell: ({ row }) => <NextTaskCell lead={row.original} />,
        },
        {
            accessorKey: "score",
            id: "score",
            header: "Score",
            enableSorting: true,
            size: 76,
            cell: ({ row }) => <ScoreCell lead={row.original} />,
        },
        {
            accessorKey: "source",
            id: "source",
            header: "Source",
            enableSorting: true,
            size: 98,
            cell: ({ row }) => row.original.source ? <span className="block truncate text-muted-foreground" title={row.original.source}>{row.original.source}</span> : <span className="text-muted-foreground">—</span>,
        },
        {
            accessorKey: "email",
            id: "email",
            header: "Email",
            size: 220,
            cell: ({ row }) => !row.original.email ? <span className="text-muted-foreground">—</span> : actions.onEmail ? (
                <button
                    type="button"
                    onClick={(event) => { event.stopPropagation(); actions.onEmail?.(row.original); }}
                    className="block max-w-56 truncate rounded-sm text-left text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <span className="sr-only">Send email to {row.original.name}: </span>{row.original.email}
                </button>
            ) : <span className="block max-w-56 truncate text-muted-foreground">{row.original.email}</span>,
        },
        {
            accessorKey: "createdAt",
            id: "createdAt",
            header: "Created",
            enableSorting: true,
            size: 120,
            cell: ({ row }) => <span className="text-muted-foreground">{formatWorkspaceDate(row.original.createdAt)}</span>,
        },
        {
            accessorKey: "pendingNbaCount",
            id: "pendingNbaCount",
            header: "Next best action",
            size: 130,
            cell: ({ row }) => <NbaCountChip count={row.original.pendingNbaCount} />,
        },
    ];
}
