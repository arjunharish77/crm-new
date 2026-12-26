"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableDownload, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { parseDrilldown } from "@/lib/drilldown";
import { formatReportValue, NUMERIC_TYPES, type ReportValueType } from "@/lib/report-format";
import { downloadCsv } from "@/lib/table-download";
import type { ReportTable as TableData, ReportTableRow } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";
import { DrillLink } from "./drilldown";

const PAGE_SIZE = 25;

// A blank or "not measured" value goes last whichever way the column is sorted.
export function sortReportRows(rows: TableData["rows"], key: string, direction: "asc" | "desc") {
    const missing = (value: unknown) => value === null || value === undefined || value === "" || value === "N/A";
    return [...rows].sort((a, b) => {
        const left = a.cells[key];
        const right = b.cells[key];
        if (missing(left) || missing(right)) return Number(missing(left)) - Number(missing(right));
        const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right), "en-IN", { numeric: true });
        return direction === "asc" ? order : -order;
    });
}

// Every row of a report, 25 at a time: sortable columns, a total over all rows (not just this page),
// and a link on the first column when its records have a list. On a phone the table scrolls inside
// itself and the first column stays put. `paged` rows are one page from the server: they aren't sorted
// here, and the page's own controls move between pages.
export function ReportTable({ table, showTitle = true, pageSize = PAGE_SIZE, className, paged = false, linkColumn = table.columns[0]?.key, action, download = false }: {
    table: TableData; showTitle?: boolean; pageSize?: number; className?: string; paged?: boolean; linkColumn?: string;
    /** A last column with something to do on a row. */
    action?: { label: string; render: (row: ReportTableRow) => ReactNode };
    /** A file of every row, made here. Not offered when the rows are single records: those use the server's export. */
    download?: boolean;
}) {
    const [sort, setSort] = useState<{ key: string; direction: "asc" | "desc" } | null>(null);
    const [page, setPage] = useState(0);
    const rows = useMemo(() => (sort ? sortReportRows(table.rows, sort.key, sort.direction) : table.rows), [table.rows, sort]);
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    const current = Math.min(page, pages - 1);
    const shown = rows.slice(current * pageSize, (current + 1) * pageSize);
    const sortable = !paged && table.rows.length > 1;
    const sticky = "sticky left-0 z-[1] bg-card";
    const toggle = (key: string, numeric: boolean) => {
        const first = numeric ? "desc" : "asc";
        setSort((value) => (value?.key !== key ? { key, direction: first } : value.direction === first ? { key, direction: first === "asc" ? "desc" : "asc" } : null));
        setPage(0);
    };
    return (
        <section aria-label={table.title} className={cn("min-w-0", className)}>
            {showTitle ? <h2 className="mb-2 text-sm font-semibold">{table.title}</h2> : null}
            <div className="overflow-hidden rounded-xl border bg-card">
                <Table aria-label={table.title}>
                    <TableHeader>
                        <TableRow className="hover:bg-transparent">
                            {table.columns.map((column, index) => {
                                const numeric = NUMERIC_TYPES.has(column.type);
                                const active = sort?.key === column.key ? sort.direction : null;
                                const Icon = active === "asc" ? ArrowUp : active === "desc" ? ArrowDown : ChevronsUpDown;
                                return (
                                    <TableHead key={column.key} aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : undefined} className={cn(numeric && "text-right", index === 0 && sticky)}>
                                        {sortable ? (
                                            <button type="button" onClick={() => toggle(column.key, numeric)} className={cn("inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", numeric && "flex-row-reverse", active && "text-foreground")}>
                                                {column.label}<Icon className={cn("size-3", !active && "opacity-50")} aria-hidden />
                                            </button>
                                        ) : column.label}
                                    </TableHead>
                                );
                            })}
                            {action ? <TableHead><span className="sr-only">{action.label}</span></TableHead> : null}
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {shown.map((row) => (
                            <TableRow key={row.id} className="group">
                                {table.columns.map((column, index) => {
                                    const text = formatReportValue(row.cells[column.key], row.types?.[column.key] ?? column.type);
                                    return (
                                        <TableCell key={column.key} className={cn("align-top", NUMERIC_TYPES.has(column.type) ? "whitespace-nowrap text-right tabular-nums" : "min-w-28 max-w-80 whitespace-normal break-words", index === 0 && `${sticky} max-w-40 group-hover:bg-muted sm:max-w-80`)}>
                                            {column.key === linkColumn && row.href ? <DrillLink href={row.href} label={row.hrefLabel} aria-label={`${text}. ${row.hrefLabel}`} className="font-medium text-primary underline-offset-4 hover:underline focus-visible:underline">{text}</DrillLink> : text}
                                        </TableCell>
                                    );
                                })}
                                {action ? <TableCell className="align-top">{action.render(row)}</TableCell> : null}
                            </TableRow>
                        ))}
                    </TableBody>
                    {table.totals ? (
                        <TableFooter>
                            <TableRow className="hover:bg-transparent">
                                {table.columns.map((column, index) => (
                                    <TableCell key={column.key} className={cn(NUMERIC_TYPES.has(column.type) && "whitespace-nowrap text-right tabular-nums", index === 0 && "sticky left-0 z-[1] bg-muted")}>
                                        {index === 0 ? "Total" : column.key in table.totals! ? formatReportValue(table.totals![column.key], column.type) : ""}
                                    </TableCell>
                                ))}
                            </TableRow>
                        </TableFooter>
                    ) : null}
                </Table>
                {pages > 1 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-sm text-muted-foreground">
                        <span aria-live="polite">{current * pageSize + 1} to {Math.min((current + 1) * pageSize, rows.length)} of {rows.length}</span>
                        <span className="flex gap-2">
                            <Button size="sm" variant="outline" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</Button>
                            <Button size="sm" variant="outline" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</Button>
                        </span>
                    </div>
                ) : null}
                {table.more ? <div className="border-t px-3 py-2 text-sm"><DrillLink href={table.more.href} label={table.title} className="font-medium text-primary underline-offset-4 hover:underline focus-visible:underline">{table.more.label}</DrillLink></div> : null}
                {download && rows.length && !rows.some((row) => row.href && !parseDrilldown(row.href)) ? <TableDownload onDownload={() => downloadCsv(table.title, reportTableCsv({ ...table, rows }))} /> : null}
            </div>
        </section>
    );
}

/** A report table's rows for a file: figures as plain numbers, everything else as it reads on the page. */
export function reportTableCsv(table: TableData): unknown[][] {
    const cell = (value: unknown, type: ReportValueType) => (value === null || value === undefined || value === "" ? "" : typeof value === "number" && NUMERIC_TYPES.has(type) ? value : formatReportValue(value, type));
    return [
        table.columns.map((column) => column.label),
        ...table.rows.map((row) => table.columns.map((column) => cell(row.cells[column.key], row.types?.[column.key] ?? column.type))),
        ...(table.totals ? [table.columns.map((column, index) => (index === 0 ? "Total" : cell(table.totals![column.key], column.type)))] : []),
    ];
}
