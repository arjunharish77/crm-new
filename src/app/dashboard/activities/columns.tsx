"use client";

import { plainInterestLevel } from "@/lib/call-disposition-fields";
import { HoverLink } from "@/components/common/hover-link";
import { ColumnDef } from "@tanstack/react-table";
import { Activity } from "@/types/activities";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { closedLink } from "@/lib/closed-links";
import { statusDisplay } from "@/lib/display/status";
import { cn } from "@/lib/utils";
import { personName } from "@/lib/person-name";

// When the activity happened (or is due): completed, else due, else logged.
export function activityWhen(activity: Activity) {
    return activity.completedAt || activity.dueAt || activity.createdAt;
}

/** "Follow up › Call back later" for a logged disposition (sent by the server), else null. */
export function dispositionOutcome(activity: Activity): string | null {
    const label = (activity as Activity & { outcomeLabel?: string | null }).outcomeLabel;
    return label || null;
}

/** The notes on one line. A disposition's "Outcome:" line is left out, because the list shows the outcome beside it. */
export function activityNotes(activity: Activity): string | null {
    const lines = plainInterestLevel(String(activity.notes ?? "")).split("\n").map((line) => line.trim()).filter(Boolean);
    const shown = dispositionOutcome(activity) ? lines.filter((line) => !line.startsWith("Outcome: ")) : lines;
    return shown.join(" · ") || null;
}

export function ActivityRelated({ activity }: { activity: Activity }) {
    if (activity.opportunity) {
        return (
            <HoverLink href={`/dashboard/opportunities/${activity.opportunity.id}?tab=activity`} onClick={(event) => event.stopPropagation()} className="block min-w-0 max-w-48 hover:underline">
                <span className="block truncate">{activity.opportunity.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{["Opportunity", activity.lead?.name || activity.leadName].filter(Boolean).join(" · ")}</span>
            </HoverLink>
        );
    }
    if (activity.lead) {
        return (
            <HoverLink href={`/dashboard/leads/${activity.lead.id}?tab=activity`} onClick={(event) => event.stopPropagation()} className="block min-w-0 max-w-48 hover:underline">
                <span className="block truncate">{activity.lead.name}</span>
                <span className="block text-xs text-muted-foreground">Lead</span>
            </HoverLink>
        );
    }
    return <span className="block max-w-48 truncate text-muted-foreground">{closedLink(activity) ?? "—"}</span>;
}

// Activities list columns (UI/UX plan §10.4): type as a coloured dot and name (no uppercase
// pills), outcome and SLA as words, the related record as a link, and when it happened.
export function buildActivityColumns(): ColumnDef<Activity, any>[] {
    return [
        {
            accessorKey: "type",
            id: "type",
            header: "Type",
            size: 140,
            cell: ({ row }) => {
                const type = row.original.type as any;
                if (!type) return <span className="text-muted-foreground">—</span>;
                return (
                    <span className="inline-flex items-center gap-2">
                        <span aria-hidden className="size-2 shrink-0 rounded-full bg-muted-foreground" style={type.color ? { backgroundColor: type.color } : undefined} />
                        <span className="truncate">{type.name}</span>
                    </span>
                );
            },
        },
        {
            accessorKey: "notes",
            id: "notes",
            header: "Notes",
            size: 240,
            cell: ({ row }) => {
                const notes = activityNotes(row.original);
                return notes
                    ? <span className="block max-w-60 truncate" title={row.original.notes ?? undefined}>{notes}</span>
                    : <span className="text-muted-foreground">No notes</span>;
            },
        },
        {
            accessorKey: "outcome",
            id: "outcome",
            header: "Outcome",
            size: 170,
            cell: ({ row }) => {
                // A disposition's own outcome and sub-outcome; everything else shows its result.
                const disposition = dispositionOutcome(row.original);
                if (disposition) return <span className="block max-w-44 truncate" title={disposition}>{disposition}</span>;
                if (!row.original.outcome) return <span className="text-muted-foreground">—</span>;
                const shown = statusDisplay("outcome", row.original.outcome);
                return <span className={cn(shown.tone === "danger" ? "text-destructive" : shown.tone === "success" ? "text-status-success-foreground" : "text-foreground")}>{shown.label}</span>;
            },
        },
        { id: "related", header: "Related to", size: 200, cell: ({ row }) => <ActivityRelated activity={row.original} /> },
        {
            id: "by",
            header: "By",
            size: 140,
            cell: ({ row }) => <span className="block max-w-32 truncate">{personName((row.original as any).user, "—")}</span>,
        },
        {
            id: "date",
            header: "When",
            size: 150,
            cell: ({ row }) => {
                const value = activityWhen(row.original);
                return <span className="whitespace-nowrap text-muted-foreground" title={formatWorkspaceDateTime(value)}>{formatWorkspaceRelativeTime(value)}</span>;
            },
        },
        {
            accessorKey: "slaStatus",
            id: "sla",
            header: "SLA",
            size: 100,
            cell: ({ row }) => {
                if (!row.original.slaStatus) return <span className="text-muted-foreground">—</span>;
                const shown = statusDisplay("sla", row.original.slaStatus);
                return <span className={cn(shown.tone === "danger" ? "text-destructive" : "text-muted-foreground")}>{shown.label}</span>;
            },
        },
    ];
}
