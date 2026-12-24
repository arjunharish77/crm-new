"use client";

import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErrorState } from "@/components/common/error-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { formatReportDay, formatReportValue } from "@/lib/report-format";
import { apiProblem, formatNumber, formatPercent, RUN_KIND_TEXT } from "@/components/communications/campaigns/types";

// Communications P3 WP-3L datasets (GET /api/communications/analytics/<key>) as an accessible table with
// the server's own caveats ("Attributed, not caused", "Opens are estimates", what "Not measured" means)
// always shown under it, and an audited CSV download (the same endpoint with format=csv). With `columns`
// the table starts with those and offers the rest; the CSV always has every column.

export type DatasetColumnView = { key: string; label: string; kind: "text" | "count" | "rate" | "credits" | "money" | "datetime" };
export type DatasetResultView = {
  key: string;
  label: string;
  columns: DatasetColumnView[];
  rows: Array<Record<string, unknown>>;
  meta: {
    timeZone: string;
    from: string;
    to: string;
    cohort: string;
    caveats: string[];
    notApplicable: string;
    attribution?: { label: string; description: string; windowDays: number };
    freshness?: { lastRefreshAt?: string | null; pendingBuckets?: number };
  };
};

// Columns holding stored codes, shown in words. Record ids are left to the CSV.
const CODE_COLUMNS = new Set(["runKind", "runStatus", "abStage", "winnerMethod"]);
const isIdColumn = (key: string) => /Id$/.test(key);

export function formatDatasetCell(value: unknown, kind: DatasetColumnView["kind"], key?: string): string {
  if (value === null || value === undefined || value === "") return kind === "text" || kind === "datetime" ? "—" : "Not measured";
  if (kind === "text" && /^\d{4}-\d{2}-\d{2}$/.test(String(value))) return formatReportDay(String(value));
  if (key && CODE_COLUMNS.has(key)) return RUN_KIND_TEXT[String(value)] ?? formatReportValue(value, "code");
  if (kind === "rate") return formatPercent(typeof value === "number" ? value : Number(value));
  if (kind === "count" || kind === "credits") return formatNumber(typeof value === "number" ? value : Number(value));
  if (kind === "money") return String(value);
  if (kind === "datetime") return formatWorkspaceDateTime(String(value));
  return String(value);
}

/** The columns on screen: the main ones when given, else every one that isn't a record id. */
export function shownDatasetColumns(all: DatasetColumnView[], main: string[] | undefined, everyColumn: boolean) {
  const readable = all.filter((column) => !isIdColumn(column.key));
  return main && !everyColumn ? all.filter((column) => main.includes(column.key)) : readable;
}

// A wide report fits its box (it ran 326 px past it at 1440 px): long headings take two lines and
// names and links wrap, so only a table with very many columns still scrolls sideways.
const HEAD_CELL = "h-auto min-h-8 whitespace-normal py-1.5 align-bottom leading-tight";
const TEXT_CELL = "min-w-36 max-w-80 whitespace-normal [overflow-wrap:anywhere]";

export function DatasetTable({ result, columns, caption }: { result: DatasetResultView; columns?: string[]; caption?: string }) {
  const [everyColumn, setEveryColumn] = useState(false);
  const shown = shownDatasetColumns(result.columns, columns, everyColumn);
  const total = shownDatasetColumns(result.columns, undefined, true).length;
  return (
    <div className="space-y-2" data-analytics-dataset={result.key}>
      <div className="min-w-0 overflow-x-auto rounded-xl border bg-card">
        <Table>
          {caption ? <caption className="sr-only">{caption}</caption> : null}
          <TableHeader>
            <TableRow>{shown.map((column) => <TableHead key={column.key} scope="col" className={cn(HEAD_CELL, column.kind !== "text" && "text-right")}>{column.label}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {result.rows.length === 0 ? (
              <TableRow><TableCell colSpan={shown.length} className="text-sm text-muted-foreground">Nothing in this period.</TableCell></TableRow>
            ) : result.rows.map((row, index) => (
              <TableRow key={index}>
                {shown.map((column) => <TableCell key={column.key} className={column.kind === "text" ? TEXT_CELL : "text-right tabular-nums"}>{formatDatasetCell(row[column.key], column.kind, column.key)}</TableCell>)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {columns && total > shownDatasetColumns(result.columns, columns, false).length ? (
        <Button type="button" variant="ghost" size="xs" aria-pressed={everyColumn} onClick={() => setEveryColumn((value) => !value)}>{everyColumn ? "Show the main columns" : `Show all ${total} columns`}</Button>
      ) : null}
      <DatasetNotes result={result} />
    </div>
  );
}

export function DatasetNotes({ result }: { result: DatasetResultView }) {
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-dataset-notes>
      <p>{formatReportDay(result.meta.from)} to {formatReportDay(result.meta.to)}. {result.meta.notApplicable}</p>
      <ul className="list-disc space-y-0.5 pl-5">
        {result.meta.caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}
      </ul>
    </div>
  );
}

export function datasetUrl(key: string, params: Record<string, string | null | undefined>, csv = false) {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value) search.set(name, value);
  if (csv) search.set("format", "csv");
  const query = search.toString();
  return `/communications/analytics/${encodeURIComponent(key)}${query ? `?${query}` : ""}`;
}

/** Loads one dataset and renders it, with the CSV download. */
export function AnalyticsDataset({ datasetKey, params, columns, title }: { datasetKey: string; params: Record<string, string | null | undefined>; columns?: string[]; title: string }) {
  const [result, setResult] = useState<DatasetResultView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const paramKey = JSON.stringify(params);
  const load = useCallback(async () => {
    setError(null);
    try {
      setResult(await apiFetch<DatasetResultView>(datasetUrl(datasetKey, JSON.parse(paramKey))));
    } catch (caught) {
      setError(apiProblem(caught, "This report couldn't be loaded.").message);
    }
  }, [datasetKey, paramKey]);
  useEffect(() => { void load(); }, [load]);
  if (error) return <ErrorState variant="inline" description={error} onRetry={load} />;
  if (!result) return <p role="status" className="text-sm text-muted-foreground">Loading {title.toLowerCase()}…</p>;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <Button asChild variant="outline" size="sm">
          <a href={`/api${datasetUrl(datasetKey, JSON.parse(paramKey), true)}`} download aria-label={`Download ${title} as CSV`}><Download className="size-3.5" aria-hidden />CSV</a>
        </Button>
      </div>
      <DatasetTable result={result} columns={columns} caption={title} />
    </div>
  );
}
