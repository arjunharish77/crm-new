"use client";

import { Bar, BarChart, CartesianGrid, Cell, LabelList, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";
import { formatReportValue } from "@/lib/report-format";
import type { ReportChart as Chart } from "@/lib/report-presentation";
import { seriesColour as colour } from "./series-colour";

// The bars and lines of a ReportChart, apart because they bring recharts: report-chart.tsx fetches this file when a
// chart is drawn.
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

export function ReportChartPlot({ chart, height, fill, onSelect, selected, markers }: {
    chart: Chart;
    height: number;
    fill: boolean;
    onSelect?: (index: number) => void;
    selected: number | null;
    markers: Array<{ id: string; label: string; text: string }>;
}) {
    const count = chart.series.length;
    const labelWidth = Math.min(LABEL_CHARS, Math.max(4, ...chart.rows.map((row) => row.label.length))) * 6.4 + 10;
    const axis = { tick: { fontSize: 12, fill: "var(--muted-foreground)" }, tickLine: false, axisLine: false } as const;
    return (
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
    );
}
