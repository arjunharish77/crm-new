import { formatTenantDate, formatTenantDateTime } from "@/lib/server/date-format";
import { formatReportDay, formatReportValue, plainLabel, type ReportValueType } from "@/lib/report-format";
import { pivotLabel, presentWidget, widgetFigure, type LeadStatusName } from "@/lib/report-widget";

// What the dashboard PDF prints for one widget: the same words and numbers as the widget on screen
// (lib/report-widget.ts), as plain text cells.

export type PrintedWidget = { text: string } | { columns: string[]; rows: string[][] };

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Z][A-Z0-9_]+$/;

/** A cell in words. Dates use the workspace's own time zone (the screen's formatter only knows the browser's). */
export function printedCell(value: unknown, type: ReportValueType, timeZone: string): string {
  if (value instanceof Date) return formatTenantDate(value, timeZone);
  if (typeof value === "string") {
    if (ISO_DAY.test(value)) return formatReportDay(value);
    if (ISO_INSTANT.test(value)) return type === "datetime" ? formatTenantDateTime(value, timeZone) : formatTenantDate(value, timeZone);
  }
  return formatReportValue(value, type);
}

const nameOf = (value: unknown) => {
  const text = String(value ?? "").trim();
  return !text || text === "Unknown" ? "Not set" : formatReportValue(text, CODE.test(text) ? "code" : "text");
};

export function printedWidget(widget: { title: string; type: string; config?: unknown; data: unknown }, timeZone: string, leadStatus?: LeadStatusName): PrintedWidget {
  const config = (widget.config ?? null) as Record<string, any> | null;
  const data = widget.data as any;
  const nothing: PrintedWidget = { text: "Nothing to show yet." };

  if (widget.type === "SANKEY") {
    const nodes: any[] = Array.isArray(data?.nodes) ? data.nodes : [];
    const links: any[] = Array.isArray(data?.links) ? data.links : [];
    if (!links.length) return nothing;
    return { columns: ["Source", "Stage", "Opportunities"], rows: links.map((link) => [nameOf(nodes[link.source]?.name), nameOf(nodes[link.target]?.name), formatReportValue(link.value, "count")]) };
  }

  if (widget.type === "PIVOT") {
    const rowLabels: string[] = Array.isArray(data?.rowLabels) ? data.rowLabels : [];
    const columnLabels: string[] = Array.isArray(data?.columnLabels) ? data.columnLabels : [];
    if (!rowLabels.length || !columnLabels.length) return nothing;
    const column = config?.pivot?.columnGroupBy;
    return { columns: ["Group", ...columnLabels.map((label) => pivotLabel(label, column ? `${column.object}.${column.field}` : null, leadStatus))], rows: rowLabels.map((row) => [pivotLabel(row, data.rowField, leadStatus), ...columnLabels.map((column) => formatReportValue(data.cells?.[row]?.[column] ?? 0, "decimal"))]) };
  }

  if (widget.type === "HEATMAP") {
    const cells: any[] = Array.isArray(data) ? data : [];
    if (!cells.length) return nothing;
    return { columns: ["Group", "Stage", "Reached"], rows: cells.map((cell) => [nameOf(cell.row), nameOf(cell.col), formatReportValue(cell.value, "percent")]) };
  }

  if (widget.type === "NBA") {
    const items: any[] = Array.isArray(data) ? data : [];
    if (!items.length) return nothing;
    return { columns: ["Record", "Suggested action", "Why"], rows: items.map((item) => [formatReportValue(item.recordName), formatReportValue(item.actionType, "code"), formatReportValue(item.reason)]) };
  }

  const content = presentWidget({ type: widget.type, title: widget.title, config }, data, leadStatus);
  if (content?.kind === "empty") return { text: content.text };
  if (content?.kind === "figure") return { text: `${content.label}: ${content.value}` };
  if (content?.kind === "table") {
    return { columns: content.table.columns.map((column) => column.label), rows: content.table.rows.map((row) => content.table.columns.map((column) => printedCell(row.cells[column.key], row.types?.[column.key] ?? column.type, timeZone))) };
  }
  if (content?.kind === "chart" || content?.kind === "funnel") {
    const { chart } = content;
    const rows = chart.rows.map((row) => [String(row.label), ...chart.series.map((series) => formatReportValue(row[series.key], chart.type))]);
    const outcomes = content.kind === "funnel" ? [["Won", formatReportValue(content.won, "count")], ["Lost", formatReportValue(content.lost, "count")]] : [];
    return { columns: [chart.kind === "line" ? "Date" : chart.kind === "funnel" ? "Stage" : "Group", ...chart.series.map((series) => series.label)], rows: [...rows, ...outcomes] };
  }

  if (Array.isArray(data)) return data.length ? { columns: Object.keys(data[0] ?? {}).map(plainLabel), rows: data.map((row) => Object.values(row ?? {}).map((value) => printedCell(value, "text", timeZone))) } : nothing;
  return { text: widgetFigure(config, data) };
}
