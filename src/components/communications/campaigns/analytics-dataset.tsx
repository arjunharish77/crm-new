"use client";

import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErrorState } from "@/components/common/error-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { apiProblem, formatNumber, formatPercent } from "@/components/communications/campaigns/types";

// Communications P3 WP-3L datasets (GET /api/communications/analytics/<key>) as an accessible table with
// the server's own caveats ("Attributed, not caused", "Opens are estimates", the cohort and N/A rules)
// always shown under it, and an audited CSV download (the same endpoint with format=csv).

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

export function formatDatasetCell(value: unknown, kind: DatasetColumnView["kind"]): string {
  if (value === null || value === undefined || value === "") return kind === "text" || kind === "datetime" ? "—" : "N/A";
  if (kind === "rate") return formatPercent(typeof value === "number" ? value : Number(value));
  if (kind === "count" || kind === "credits") return formatNumber(typeof value === "number" ? value : Number(value));
  if (kind === "money") return String(value);
  if (kind === "datetime") return formatWorkspaceDateTime(String(value));
  return String(value);
}

export function DatasetTable({ result, columns, caption }: { result: DatasetResultView; columns?: string[]; caption?: string }) {
  const shown = columns ? result.columns.filter((column) => columns.includes(column.key)) : result.columns;
  return (
    <div className="space-y-2" data-analytics-dataset={result.key}>
      <div className="min-w-0 overflow-x-auto rounded-xl border bg-card">
        <Table>
          {caption ? <caption className="sr-only">{caption}</caption> : null}
          <TableHeader>
            <TableRow>{shown.map((column) => <TableHead key={column.key} scope="col" className={column.kind === "text" ? undefined : "text-right"}>{column.label}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {result.rows.length === 0 ? (
              <TableRow><TableCell colSpan={shown.length} className="text-sm text-muted-foreground">Nothing in this period.</TableCell></TableRow>
            ) : result.rows.map((row, index) => (
              <TableRow key={index}>
                {shown.map((column) => <TableCell key={column.key} className={column.kind === "text" ? "max-w-80 break-words" : "text-right tabular-nums"}>{formatDatasetCell(row[column.key], column.kind)}</TableCell>)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <DatasetNotes result={result} />
    </div>
  );
}

export function DatasetNotes({ result }: { result: DatasetResultView }) {
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-dataset-notes>
      <p>{result.meta.from} to {result.meta.to}, {result.meta.timeZone}. Counted by {result.meta.cohort}. {result.meta.notApplicable}</p>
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
