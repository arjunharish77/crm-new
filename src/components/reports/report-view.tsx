"use client";

import type { ReactNode } from "react";
import { EmptyState } from "@/components/common/empty-state";
import type { ReportChart as ReportChartData, ReportFigure, ReportView as View } from "@/lib/report-presentation";
import { cn } from "@/lib/utils";
import { DrillLink, useDrilldown } from "./drilldown";
import { ReportChart } from "./report-chart";
import { ReportTable } from "./report-table";

export function ReportFigures({ figures, className }: { figures: ReportFigure[]; className?: string }) {
    if (!figures.length) return null;
    return (
        <dl className={cn("grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border lg:grid-flow-col lg:auto-cols-fr lg:grid-cols-none", className)}>
            {figures.map((figure, index) => (
                // The last tile of an odd set fills its row on a phone, so no empty cell shows.
                <div key={`${figure.label}-${index}`} className={cn("min-w-0 bg-card px-3 py-2", figures.length % 2 === 1 && "last:col-span-2 lg:last:col-span-1")}>
                    <dt className="text-xs font-medium text-muted-foreground">{figure.label}</dt>
                    <dd className="mt-0.5 break-words text-lg font-semibold leading-6">
                        {figure.href ? <DrillLink href={figure.href} label={figure.hrefLabel ?? figure.label} aria-label={`${figure.value}. ${figure.hrefLabel ?? `Open ${figure.label}`}`} className="rounded-sm underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{figure.value}</DrillLink> : figure.value}
                    </dd>
                    {figure.hint ? <dd className={cn("mt-0.5 text-xs text-muted-foreground", figure.tone === "good" && "text-status-success-foreground", figure.tone === "bad" && "text-status-danger-foreground")}>{figure.hint}</dd> : null}
                </div>
            ))}
        </dl>
    );
}

// The body of every report: figures, chart, tables, then one line on how it is counted. `children`
// (the records behind the figures) come after the tables.
export function ReportView({ view, emptyHint = "Try other dates or another owner.", children }: { view: View; emptyHint?: string; children?: ReactNode }) {
    const drilldown = useDrilldown();
    // A bar opens its records, as its row in the table below does (the way there without a mouse).
    const opener = (chart: ReportChartData) => (chart.links && drilldown ? (index: number) => { const link = chart.links![index]; if (link) drilldown.open(link.href, link.label); } : undefined);
    const notes = view.notes.map((note) => <p key={note}>{note}</p>);
    if (view.empty) {
        return (
            <div className="space-y-4">
                <div className="rounded-xl border bg-card"><EmptyState title="Nothing to show yet" description={emptyHint} /></div>
                {notes.length ? <div className="space-y-1 text-sm text-muted-foreground">{notes}</div> : null}
            </div>
        );
    }
    return (
        <div className="space-y-4">
            <ReportFigures figures={view.figures} />
            {view.charts.length ? (
                <div className={cn("grid gap-4", view.charts.length > 1 && "lg:grid-cols-2")}>
                    {view.charts.map((chart) => <div key={chart.title} className="min-w-0 rounded-lg border bg-card p-3"><ReportChart chart={chart} onSelect={opener(chart)} /></div>)}
                </div>
            ) : null}
            {view.tables.map((table) => <ReportTable key={table.key} table={table} showTitle={view.tables.length > 1 || !!children} />)}
            {children}
            <div className="space-y-1 text-sm text-muted-foreground">
                <p>{view.method}</p>
                {notes}
                {view.definitions.length ? (
                    <details>
                        <summary className="cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{view.definitionsTitle ?? "What each column means"}</summary>
                        <dl className="mt-2 space-y-1">
                            {view.definitions.map((item) => <div key={item.label}><dt className="inline font-medium text-foreground">{item.label}: </dt><dd className="inline">{item.text}</dd></div>)}
                        </dl>
                    </details>
                ) : null}
            </div>
        </div>
    );
}
