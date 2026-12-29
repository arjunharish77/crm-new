"use client";

import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatWorkspaceDateTime } from "@/lib/date-format";

// A case's due time with "Overdue" as text and an icon, not red text alone (UI/UX plan §5.15).
// `narrow` keeps the date outside the badge, so it can go to the next line in a small column.
export function SlaBadge({ due, resolvedAt, label = "Due", narrow = false }: { due: string | null | undefined; resolvedAt?: string | null; label?: string; narrow?: boolean }) {
    const [now] = useState(() => Date.now());
    if (!due) return <span className="text-xs text-muted-foreground">—</span>;
    if (resolvedAt) return <span className="text-xs text-muted-foreground">{formatWorkspaceDateTime(due)}</span>;
    const overdue = new Date(due).getTime() < now;
    if (overdue && narrow) return (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <Badge tone="danger"><AlertTriangle className="size-3" aria-hidden />Overdue</Badge>{formatWorkspaceDateTime(due)}
        </span>
    );
    return overdue
        ? <Badge tone="danger"><AlertTriangle className="size-3" aria-hidden />Overdue · {formatWorkspaceDateTime(due)}</Badge>
        : <span className="text-xs text-muted-foreground">{label} {formatWorkspaceDateTime(due)}</span>;
}
