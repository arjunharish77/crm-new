import { formatWorkspaceDateTime } from "@/lib/date-format";

/**
 * The short line beside a report's title: its dates, when it was worked out, and what else. While the report is on its
 * way the place of the time is kept free, so the page below doesn't jump when it comes (FE-13, audit of January 2027).
 */
export function ReportFacts({ period, updatedAt, loading, more }: { period?: string | null; updatedAt?: string | null; loading: boolean; more?: string | null }) {
    const updated = (at: string | Date) => `${period ? " · " : ""}Updated ${formatWorkspaceDateTime(at)}`;
    return (
        <span>
            {period}
            {updatedAt ? updated(updatedAt) : loading ? <span aria-hidden className="invisible">{updated(new Date())}</span> : null}
            {more ? `${period || updatedAt ? " · " : ""}${more}` : null}
        </span>
    );
}
