import { formatWorkspaceDate, parseWorkspaceDate } from "@/lib/date-format";

/** "just now", "12 min ago", "10 h ago", "3 d ago", then the date: short enough for a list column. */
export function shortTimeAgo(value: string | number | Date | null | undefined, now: Date = new Date()): string {
    const date = parseWorkspaceDate(value);
    if (!date) return "—";
    const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
    if (minutes < 0) return formatWorkspaceDate(date);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
    const days = Math.floor(minutes / (24 * 60));
    return days < 30 ? `${days} d ago` : formatWorkspaceDate(date);
}
