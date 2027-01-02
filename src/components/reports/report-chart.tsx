"use client";

import { useId } from "react";
import { formatReportValue } from "@/lib/report-format";
import type { ReportChart as Chart } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";
import { lazyChart } from "./lazy-chart";
import { seriesColour as colour } from "./series-colour";

const ReportChartPlot = lazyChart(() => import("./report-chart-plot").then((loaded) => loaded.ReportChartPlot));

// One chart for every report and dashboard widget. A single series takes the workspace colour; two to
// four series use four fixed colours checked with the dataviz validator on the light (#FFFFFF) and dark
// (#161B26) card, so they stay apart in every theme and for colour-blind readers. The figures are
// always in a table on the same page.
const SERIES_COLOURS = "[--s1:#257de0] [--s2:#f47230] [--s3:#00b894] [--s4:#f2a600] dark:[--s1:#338ced] dark:[--s2:#e76624] dark:[--s3:#00a888] dark:[--s4:#d28e05]";

/** A sentence for screen readers: what the chart shows and its highest point. */
export function chartSummary(chart: Chart): string {
    const [first] = chart.series;
    if (chart.kind === "funnel") return `Funnel with ${chart.rows.length} stages, from ${formatReportValue(chart.rows[0]?.[first.key], chart.type)} at ${chart.rows[0]?.label} to ${formatReportValue(chart.rows.at(-1)?.[first.key], chart.type)} at ${chart.rows.at(-1)?.label}.`;
    const top = chart.rows.reduce<Chart["rows"][number] | null>((best, row) => (row[first.key] !== null && row[first.key] !== undefined && (!best || Number(row[first.key]) > Number(best[first.key])) ? row : best), null);
    const kind = chart.kind === "line" ? `Line chart from ${chart.rows[0]?.label} to ${chart.rows.at(-1)?.label}` : `Bar chart with ${chart.rows.length} groups`;
    return `${kind}.${top ? ` Highest ${first.label.toLowerCase()}: ${formatReportValue(top[first.key], chart.type)}, ${top.label}.` : ""}`;
}

// Bars that narrow from stage to stage, with the count and the share of the first stage beside each.
// Laid out by its own width, not the window's: in a narrow widget or on a phone a slim bar goes
// under the name.
function Funnel({ chart, onSelect }: { chart: Chart; onSelect?: (index: number) => void }) {
    const key = chart.series[0].key;
    const start = Number(chart.rows[0]?.[key]) || 0;
    return (
        <div className="@container"><ol className="space-y-1 @min-[440px]:space-y-1.5">
            {chart.rows.map((row, index) => {
                const value = Number(row[key]) || 0;
                const share = start > 0 ? value / start : 0;
                return (
                    <li key={row.label} onClick={onSelect ? () => onSelect(index) : undefined} className={cn(onSelect && "cursor-pointer rounded hover:bg-muted", "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 text-sm @min-[440px]:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_7.5rem]")}>
                        <span className="min-w-0 break-words">{row.label}</span>
                        <span aria-hidden className="col-span-2 row-start-2 flex h-1.5 justify-center @min-[440px]:col-span-1 @min-[440px]:row-start-auto @min-[440px]:h-6">
                            <span className="h-full rounded bg-primary" style={{ width: `${value > 0 ? Math.max(share * 100, 1) : 0}%` }} />
                        </span>
                        <span className="text-right tabular-nums"><span className="font-medium">{formatReportValue(value, chart.type)}</span> <span className="text-muted-foreground">{formatReportValue(share, "rate")}</span></span>
                    </li>
                );
            })}
        </ol></div>
    );
}

// `onSelect` makes the bars clickable and `selected` keeps one bright (dashboard cross-filter);
// `markers` are dated notes on a line chart; `fill` takes the height of its box.
export function ReportChart({ chart, showTitle = true, fill = false, onSelect, selected = null, markers = [], className }: {
    chart: Chart;
    showTitle?: boolean;
    fill?: boolean;
    onSelect?: (index: number) => void;
    selected?: number | null;
    markers?: Array<{ id: string; label: string; text: string }>;
    className?: string;
}) {
    const id = useId();
    const count = chart.series.length;
    const rowHeight = count === 1 ? 26 : 14 * count + 10;
    const height = chart.kind === "bar" ? chart.rows.length * rowHeight + 32 : 210;
    return (
        <figure aria-labelledby={`${id}-title`} aria-describedby={`${id}-summary`} className={cn("min-w-0", SERIES_COLOURS, fill && "flex h-full flex-col", className)}>
            <figcaption id={`${id}-title`} className={cn("mb-2 text-sm font-semibold", !showTitle && "sr-only")}>{chart.title}</figcaption>
            <p id={`${id}-summary`} className="sr-only">{chartSummary(chart)}</p>
            {count > 1 ? (
                <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Key">
                    {chart.series.map((series, index) => (
                        <li key={series.key} className="flex items-center gap-1.5"><span aria-hidden className={cn(chart.kind === "line" ? "h-0.5 w-4 rounded-full" : "size-2.5 rounded-sm")} style={{ background: colour(series, index, count) }} />{series.label}</li>
                    ))}
                </ul>
            ) : null}
            {chart.kind === "funnel" ? <Funnel chart={chart} onSelect={onSelect} /> : (
                <div className={cn("min-w-0", fill && "min-h-0 flex-1 overflow-y-auto")}>
                    <div style={{ height: fill && chart.kind === "line" ? "100%" : height, minHeight: fill ? 120 : undefined }}>
                        <ReportChartPlot chart={chart} height={height} fill={fill} onSelect={onSelect} selected={selected} markers={markers} />
                    </div>
                </div>
            )}
        </figure>
    );
}
