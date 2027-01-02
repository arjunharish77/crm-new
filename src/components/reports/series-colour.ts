import type { ReportSeries } from "@/lib/report-presentation";

/** The colour of a series: the workspace's for a single one, else one of the four of report-chart.tsx. */
export const seriesColour = (series: ReportSeries, index: number, count: number) => (count === 1 ? "var(--primary)" : `var(--s${series.colour ?? (index % 4) + 1})`);
