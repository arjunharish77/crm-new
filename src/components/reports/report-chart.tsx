"use client";

import { useId } from "react";
import { Bar, BarChart, CartesianGrid, Cell, LabelList, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";
import { formatReportValue } from "@/lib/report-format";
import type { ReportChart as Chart, ReportSeries } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";

// One chart for every report and dashboard widget. A single series takes the workspace colour; two to
// four series use four fixed colours checked with the dataviz validator on the light (#FFFFFF) and dark
// (#161B26) card, so they stay apart in every theme and for colour-blind readers. The figures are
// always in a table on the same page.
const SERIES_COLOURS = "[--s1:#257de0] [--s2:#f47230] [--s3:#00b894] [--s4:#f2a600] dark:[--s1:#338ced] dark:[--s2:#e76624] dark:[--s3:#00a888] dark:[--s4:#d28e05]";
const colour = (series: ReportSeries, index: number, count: number) => (count === 1 ? "var(--primary)" : `var(--s${series.colour ?? (index % 4) + 1})`);

const LABEL_CHARS = 24;
const shorten = (text: string, max = LABEL_CHARS) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const compact = (value: unknown, chart: Chart) => formatReportValue(value, chart.type, { compact: true });

function ChartTooltip({ active, payload, label, chart }: Partial<TooltipContentProps<number, string>> & { chart: Chart }) {
    const items = (payload ?? []).filter((item) => item.value !== null && item.value !== undefined);
    if (!active || !items.length) return null;
    return (
        <div className="max-w-64 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
            <p className="mb-1 break-words font-medium">{String(label ?? "")}</p>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5">
                {items.map((item) => (
                    <div key={String(item.dataKey)} className="contents">
                        <dt className="flex items-center gap-1.5 text-muted-foreground"><span aria-hidden className="h-0.5 w-3 rounded-full" style={{ background: item.color }} />{item.name}</dt>
                        <dd className="text-right font-medium tabular-nums">{formatReportValue(item.value, chart.type)}</dd>
                    </div>
                ))}
            </dl>
        </div>
    );
}

function CategoryTick({ x, y, payload }: { x?: number | string; y?: number | string; payload?: { value: unknown } }) {
    const text = String(payload?.value ?? "");
    return (
        <text x={x} y={y} dy={4} textAnchor="end" fontSize={12} fill="var(--foreground)">
            <title>{text}</title>
            {shorten(text)}
        </text>
    );
}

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
    const labelWidth = Math.min(LABEL_CHARS, Math.max(4, ...chart.rows.map((row) => row.label.length))) * 6.4 + 10;
    const rowHeight = count === 1 ? 26 : 14 * count + 10;
    const height = chart.kind === "bar" ? chart.rows.length * rowHeight + 32 : 210;
    const axis = { tick: { fontSize: 12, fill: "var(--muted-foreground)" }, tickLine: false, axisLine: false } as const;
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
                    <ResponsiveContainer width="100%" height={fill && chart.kind === "line" ? "100%" : height} minHeight={fill ? 120 : undefined}>
                        {chart.kind === "bar" ? (
                            <BarChart data={chart.rows} layout="vertical" margin={{ top: 0, right: count === 1 ? 64 : 12, bottom: 0, left: 0 }} barGap={2} barCategoryGap={6}>
                                <CartesianGrid horizontal={false} stroke="var(--border)" />
                                <XAxis type="number" {...axis} tickCount={4} allowDecimals={chart.type !== "count"} tickFormatter={(value) => compact(value, chart)} domain={[(min: number) => Math.min(0, min), "auto"]} />
                                <YAxis type="category" dataKey="label" width={labelWidth} interval={0} tick={<CategoryTick />} tickLine={false} axisLine={{ stroke: "var(--border)" }} />
                                <Tooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={(props) => <ChartTooltip {...(props as TooltipContentProps<number, string>)} chart={chart} />} />
                                {chart.series.map((series, index) => (
                                    <Bar key={series.key} dataKey={series.key} name={series.label} fill={colour(series, index, count)} maxBarSize={count === 1 ? 20 : 16} radius={[0, 4, 4, 0]} isAnimationActive={false}
                                        className={onSelect ? "cursor-pointer" : undefined} onClick={onSelect ? (_item, position) => onSelect(position) : undefined}>
                                        {selected !== null ? chart.rows.map((row, position) => <Cell key={row.label} fillOpacity={position === selected ? 1 : 0.35} />) : null}
                                        {count === 1 ? <LabelList dataKey={series.key} position="right" fontSize={12} fill="var(--foreground)" formatter={(value: unknown) => compact(value, chart)} /> : null}
                                    </Bar>
                                ))}
                            </BarChart>
                        ) : (
                            <LineChart data={chart.rows} margin={{ top: 8, right: 16, bottom: 0, left: 0 }} className={onSelect ? "cursor-pointer" : undefined}
                                onClick={onSelect ? (state) => { const index = Number(state?.activeTooltipIndex ?? -1); if (index >= 0) onSelect(index); } : undefined}>
                                <CartesianGrid vertical={false} stroke="var(--border)" />
                                <XAxis dataKey="label" {...axis} minTickGap={32} tickFormatter={(value) => String(value).replace(/\/\d{4}$/, "")} />
                                <YAxis {...axis} width={52} tickCount={4} allowDecimals={chart.type !== "count"} tickFormatter={(value) => compact(value, chart)} />
                                <Tooltip cursor={{ stroke: "var(--muted-foreground)" }} content={(props) => <ChartTooltip {...(props as TooltipContentProps<number, string>)} chart={chart} />} />
                                {chart.series.map((series, index) => <Line key={series.key} dataKey={series.key} name={series.label} type="linear" stroke={colour(series, index, count)} strokeWidth={2} dot={chart.rows.length <= 2} activeDot={{ r: 4, stroke: "var(--card)", strokeWidth: 2 }} isAnimationActive={false} />)}
                                {markers.map((marker) => <ReferenceLine key={marker.id} x={marker.label} stroke="var(--muted-foreground)" label={{ value: shorten(marker.text, 28), position: "insideTopLeft", fontSize: 11, fill: "var(--foreground)" }} />)}
                            </LineChart>
                        )}
                    </ResponsiveContainer>
                </div>
            )}
        </figure>
    );
}
