"use client";

import type { ReactNode } from "react";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { formatWorkspaceTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { fieldRefLabel } from "@/lib/report-fields";
import type { ReportValueType } from "@/lib/report-format";
import type { ReportTable as TableData } from "@/lib/report-presentation";
import { reportFieldType } from "@/lib/report-value-options";
import { ReportTable } from "@/components/reports/report-table";

// The rows of a custom report, as POST /reports/query returns them.
export type ReportRowsResult = {
    columns: Array<{ key: string; label: string; object: string; field: string; type?: ReportValueType }>;
    rows: Array<Record<string, unknown>>;
    links?: Array<{ type: "lead" | "opportunity" | "application" | "target"; id: string } | null>;
    meta: { totalRows: number; returnedRows: number; generatedAt?: string; partial?: boolean };
};

/** What a figure or a list covers when the workspace has more records than one report reads. */
export const PARTIAL_NOTE = "There are more records than one report can read, so this covers only the newest 20,000 of each kind. Add a filter to narrow it.";

const isLeadStatus = (ref: { object: string; field: string }) => ref.object === "lead" && ref.field === "status";

// Lead statuses read as the workspace named them, not as their stored codes; a row opens its record.
export function reportRowsTable(result: ReportRowsResult, title: string, leadStatus: (value: unknown) => string): TableData {
    const statusKeys = result.columns.filter(isLeadStatus).map((column) => column.key);
    return {
        key: "rows", title,
        columns: result.columns.map((column) => ({
            key: column.key,
            label: /^[a-z][A-Za-z]*\.[a-z][A-Za-z]*$/.test(column.label) ? fieldRefLabel(column) : column.label,
            type: isLeadStatus(column) ? "text" : column.type ?? reportFieldType(column.field),
        })),
        rows: result.rows.map((row, index) => {
            const link = result.links?.[index];
            const cells = statusKeys.length ? { ...row, ...Object.fromEntries(statusKeys.map((key) => [key, row[key] ? leadStatus(row[key]) : row[key]])) } : row;
            return {
                id: String(index), cells,
                ...(link ? { href: `/dashboard/${link.type === "lead" ? "leads" : link.type === "application" ? "applications" : link.type === "target" ? "targets" : "opportunities"}/${link.id}`, hrefLabel: `Open the ${link.type}` } : {}),
            };
        }),
    };
}

export function ReportRows({ result, title, action }: { result: ReportRowsResult; title: string; action?: ReactNode }) {
    const { display } = useLeadStatuses();
    const shown = result.rows.length;
    const total = Number(result.meta?.totalRows ?? shown);
    const at = result.meta?.generatedAt ? ` · As of ${formatWorkspaceTime(result.meta.generatedAt)}` : "";
    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                <span>{total > shown ? `The first ${formatCount(shown)} of ${formatCount(total)} rows` : `${formatCount(total)} ${total === 1 ? "row" : "rows"}`}{at}</span>
                {action}
            </div>
            {result.meta?.partial ? <p role="status" className="text-sm text-muted-foreground">{PARTIAL_NOTE}</p> : null}
            <ReportTable showTitle={false} table={reportRowsTable(result, title, (value) => display(value).label)} />
        </div>
    );
}
