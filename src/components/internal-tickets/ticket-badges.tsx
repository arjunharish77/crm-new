import { AlertTriangle, Clock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { formatWorkspaceDateTime, formatWorkspaceTime, isWorkspaceToday } from "@/lib/date-format";
import type { StatusTone } from "@/lib/display/status";
import { PRIORITY_LABELS, type TicketPriority } from "@/lib/internal-tickets/category";
import { STATUS_LABELS, type TicketStatus } from "@/lib/internal-tickets/types";

const STATUS_TONES: Record<TicketStatus, StatusTone> = {
    WAITING_APPROVAL: "warning", OPEN: "info", IN_PROGRESS: "accent", WAITING_RAISER: "warning", RESOLVED: "success", CLOSED: "neutral", REJECTED: "danger", CANCELLED: "neutral",
};
export const StatusBadge = ({ status }: { status: TicketStatus }) => <Badge tone={STATUS_TONES[status]}>{STATUS_LABELS[status]}</Badge>;

const PRIORITY_TONES: Record<TicketPriority, StatusTone> = { LOW: "neutral", NORMAL: "neutral", HIGH: "warning", URGENT: "danger" };
/** Normal and low are plain words, so the ones that matter stand out. */
export const PriorityBadge = ({ priority }: { priority: TicketPriority }) =>
    PRIORITY_TONES[priority] === "neutral" ? <span className="text-sm text-muted-foreground">{PRIORITY_LABELS[priority]}</span> : <Badge tone={PRIORITY_TONES[priority]}>{PRIORITY_LABELS[priority]}</Badge>;

/** "Today, 5:30 pm" or the date and time. */
export const dueWords = (at: string) => (isWorkspaceToday(at) ? `today, ${formatWorkspaceTime(at)}` : formatWorkspaceDateTime(at));

/** When it should be solved. Late is said in words, not by colour alone. Nothing without a deadline. */
export function DueLabel({ dueAt, late, className }: { dueAt: string | null; late?: boolean; className?: string }) {
    if (!dueAt) return null;
    return late
        ? <Badge tone="danger" className={className}><AlertTriangle aria-hidden />Late · {dueWords(dueAt)}</Badge>
        : <span className={className ?? "inline-flex items-center gap-1 text-xs text-muted-foreground"}><Clock className="size-3 shrink-0" aria-hidden />Due {dueWords(dueAt)}</span>;
}
