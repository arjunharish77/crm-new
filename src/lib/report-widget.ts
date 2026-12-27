import { designedRecordsHref, presentDesignedReport, type DesignedResult } from "@/lib/designed-report";
import { formatReportValue, plainLabel, type ReportValueType } from "@/lib/report-format";
import { isFieldHidden, type FieldPermissionUser } from "@/lib/field-permission-map";
import { reportFilterSupport } from "@/lib/report-filter-support";
import { fallbackTable, narrowingFunnel, pipelineStages, type ReportChart, type ReportTable, type ReportView } from "@/lib/report-presentation";

// What a dashboard widget draws from its data (UI review 23 Dec 2026, R20). The widget component
// only renders the result, so the rules for each kind (percentages and money written as such, no
// one-bar chart, a funnel that narrows with won and lost apart, a plain empty state) are here.

export type WidgetContent =
    | { kind: "empty"; text: string }
    | { kind: "figure"; value: string; label: string }
    | { kind: "chart"; chart: ReportChart; values: string[] }
    | { kind: "funnel"; chart: ReportChart; won: number; lost: number }
    | { kind: "table"; table: ReportTable };

type Row = Record<string, any>;

// Limits that keep one widget, or one dashboard, from slowing everything else down (#294).
export const MAX_DASHBOARD_WIDGETS = 30;
export const WIDGET_TIMEOUT_MS = 15_000;
export const WIDGET_ROW_LIMIT = 200;
export const PIVOT_ROW_LIMIT = 50;
export const PIVOT_COLUMN_LIMIT = 20;
const ROW_LIMITED_TYPES = new Set(["TABLE", "BAR", "PIE", "STACKED_BAR"]);

export function limitWidgetData(type: string, data: any): any {
    if (Array.isArray(data)) return ROW_LIMITED_TYPES.has(type) && data.length > WIDGET_ROW_LIMIT ? data.slice(0, WIDGET_ROW_LIMIT) : data;
    if (type !== "PIVOT" || !Array.isArray(data?.rowLabels) || !Array.isArray(data?.columnLabels)) return data;
    if (data.rowLabels.length <= PIVOT_ROW_LIMIT && data.columnLabels.length <= PIVOT_COLUMN_LIMIT) return data;
    const rowLabels: string[] = data.rowLabels.slice(0, PIVOT_ROW_LIMIT);
    const columnLabels: string[] = data.columnLabels.slice(0, PIVOT_COLUMN_LIMIT);
    return { ...data, rowLabels, columnLabels, cut: true, cells: Object.fromEntries(rowLabels.map((row) => [row, Object.fromEntries(columnLabels.map((column) => [column, data.cells?.[row]?.[column] ?? 0]))])) };
}

/** Said under a widget that shows only part of its records. */
export function widgetLimitNote(type: string, data: any): string | null {
    if (data?.partial) return "Newest 20,000 records only";
    if (data?.cut) return `The first ${PIVOT_ROW_LIMIT} rows and ${PIVOT_COLUMN_LIMIT} columns`;
    return ROW_LIMITED_TYPES.has(type) && Array.isArray(data) && data.length >= WIDGET_ROW_LIMIT ? `The first ${WIDGET_ROW_LIMIT} rows` : null;
}

// Someone who can't see who owns a record can't find out by picking a person or a team either. A pivot or a
// measure doesn't say here what it counts, so it needs both owner fields.
function ownerHiddenFor(widget: { type?: string; config?: Row | null }, user: unknown): boolean {
    if (!user) return false;
    const about = String(widget.config?.module ?? "").toUpperCase();
    if (about === "ACTIVITIES") return false;
    const modules = about === "LEADS" || widget.config?.reportKey === "predictive_scoring" ? ["leads"] as const
        : about === "OPPORTUNITIES" || widget.type === "FUNNEL" || widget.type === "SANKEY" ? ["opportunities"] as const : ["leads", "opportunities"] as const;
    return modules.some((module) => isFieldHidden(user as FieldPermissionUser, module, "ownerId"));
}

/** Which of the dashboard's filters (#289) a widget follows for this person; a report's widget follows what the report does. */
export function widgetFilterSupport(widget: { type?: string; config?: Row | null }, user?: unknown): { dates: boolean; owner: boolean } {
    const none = { dates: false, owner: false };
    if (widget.type === "NBA" || widget.config?.appReportKey) return none;
    if (widget.config?.savedReportId) return { dates: widget.config.followsDates !== false, owner: true };
    const reportKey = widget.config?.reportKey;
    if (!reportKey || reportKey === "predictive_scoring") return { dates: true, owner: !ownerHiddenFor(widget, user) };
    const support = reportFilterSupport(reportKey, user);
    return support ? { dates: support.dates, owner: support.owner } : none;
}

/** Said on a widget that can't follow a filter that is on. */
export function unfilteredNote(widget: { type?: string; config?: Row | null }, active: { dates: boolean; people: boolean }, user?: unknown): string | null {
    const support = widgetFilterSupport(widget, user);
    const dates = active.dates && !support.dates;
    const people = active.people && !support.owner;
    if (dates && people) return "Not filtered";
    return dates ? "Not filtered by date" : people ? "Not filtered by owner or team" : null;
}

// A trend's days: the last 7, or the dashboard's own dates, by week or month once days would crowd.
export type TrendRange = { from: string; to: string; grain: "day" | "week" | "month" };
const DAY_MS = 86_400_000;
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);
const timeOf = (day: string) => Date.parse(`${day}T00:00:00Z`);

export function trendRange(dates: { from?: string | null; to?: string | null }, today: string): TrendRange {
    const to = dates.to || (dates.from && dates.from > today ? dates.from : today);
    const from = dates.from || dayOf(timeOf(to) - 6 * DAY_MS);
    const days = (timeOf(to) - timeOf(from)) / DAY_MS + 1;
    return { from, to, grain: days <= 92 ? "day" : days <= 732 ? "week" : "month" };
}

/** Every bucket's first day, so a day without records is a 0 and not a gap. */
export function trendBuckets({ from, to, grain }: TrendRange): string[] {
    const first = new Date(timeOf(from));
    if (grain === "week") first.setUTCDate(first.getUTCDate() - ((first.getUTCDay() + 6) % 7));
    if (grain === "month") first.setUTCDate(1);
    const buckets: string[] = [];
    for (let at = first; at.getTime() <= timeOf(to);) {
        buckets.push(dayOf(at.getTime()));
        at = new Date(at);
        if (grain === "month") at.setUTCMonth(at.getUTCMonth() + 1);
        else at.setUTCDate(at.getUTCDate() + (grain === "week" ? 7 : 1));
    }
    return buckets;
}

const RATE_METRICS = new Set(["conversionRate", "wonConversionRate", "opportunityConversionRate", "responseBreachRate", "breachRate", "winRate", "wonRate", "reachRate"]);
const MONEY_METRICS = /(?:commission|payout|invoiceTotal|value|revenue|spend|amount)$/i;

const METRIC_LABELS: Record<string, string> = {
    leadsOwned: "Leads", opportunitiesOwned: "Opportunities", wonOpportunities: "Won", conversionRate: "Leads converted, share", activitiesCreated: "Activities", callsCreated: "Calls",
    avgFirstResponseMinutes: "Average first response", wonConversionRate: "Leads to won", opportunityConversionRate: "Leads to opportunities", responseBreaches: "Late or no first response", responseBreachRate: "Late share", breachRate: "Late share",
    activitySlaBreaches: "Late follow-ups", totalLeads: "Leads", activities: "Activities", calls: "Calls", completed: "Completed", overdue: "Overdue", dispositions: "Dispositions", botCalls: "Voice bot calls",
    netCommission: "Commission earned", paidPayout: "Paid", invoiceTotal: "Invoiced", payoutStatusCounts: "Payouts", issues: "Records to fix", sent: "Sent", failed: "Failed", bounced: "Bounced",
};

const lastPart = (path: unknown) => String(path ?? "").split(".").pop() ?? "";

/** How a widget's numbers are written, from the measure it was set up with. */
export function widgetValueType(config: Row | null | undefined): ReportValueType {
    if (!config?.reportKey) return "count";
    const metric = lastPart(config.metric);
    if (config.reportKey === "marketing_attribution_summary") return "decimal";
    if (metric === "scoreToConversionPerformance" || metric === "avgConversionProbability") return "percent";
    if (metric === "payoutStatusCounts") return "count";
    if (RATE_METRICS.has(metric)) return "rate";
    if (/minutes$/i.test(metric)) return "minutes";
    if (/seconds$/i.test(metric)) return "seconds";
    if (MONEY_METRICS.test(metric)) return "money";
    return "count";
}

function measureLabel(config: Row | null | undefined): string {
    if (config?.reportKey === "marketing_attribution_summary") return "Conversions credited";
    if (config?.reportKey === "predictive_scoring") return lastPart(config.metric) === "scoreToConversionPerformance" ? "Average chance to convert" : "Records";
    if (config?.reportKey) { const metric = lastPart(config.metric); return METRIC_LABELS[metric] ?? plainLabel(metric || "count"); }
    return ({ LEADS: "Leads", OPPORTUNITIES: "Opportunities", ACTIVITIES: "Activities" } as Record<string, string>)[String(config?.module ?? "").toUpperCase()] ?? "Count";
}

/** The workspace's name for a stored lead status. */
export type LeadStatusName = (value: string) => string;

/** A two-way table's row or column: a lead status by its name, an empty value as "Not set". */
export function pivotLabel(value: string, field: string | null | undefined, leadStatus?: LeadStatusName): string {
    if (!value || value === "(none)") return "Not set";
    if (field === "lead.status" && leadStatus) return leadStatus(value);
    return formatReportValue(value, /^[A-Z][A-Z0-9_]+$/.test(value) ? "code" : "text");
}

export const isLeadStatusWidget = (widget: { type?: string; config?: Row | null }) =>
    widget.type === "PIVOT" || (!widget.config?.reportKey && !widget.config?.appReportKey && widget.config?.module === "LEADS" && widget.config?.groupBy !== "source" && widget.type !== "TREND" && widget.type !== "STAT");

const groupLabel = (value: unknown, config?: Row | null, leadStatus?: LeadStatusName) => {
    const text = String(value ?? "").trim();
    if (leadStatus && text && text !== "Unknown" && isLeadStatusWidget({ config })) return leadStatus(text);
    // Stored codes (lead statuses, payout statuses, score bands) arrive in capitals; names don't.
    const coded = config?.reportKey === "predictive_scoring" || config?.reportKey === "sender_reputation" || lastPart(config?.metric) === "payoutStatusCounts" || (!config?.reportKey && config?.groupBy !== "source" && /^[A-Z][A-Z0-9_]+$/.test(text));
    return !text || text === "Unknown" ? "Not set" : formatReportValue(text, coded ? "code" : "text");
};

export function widgetFigure(config: Row | null | undefined, data: unknown): string {
    if (data === null || data === undefined || data === "") return "—";
    const type = widgetValueType(config);
    const number = Number(data);
    if (!Number.isFinite(number)) return formatReportValue(data, "text");
    // A share can't be over 100%: the server added several people's shares together.
    if (type === "rate" && number > 1) return "—";
    return formatReportValue(number, type, { compact: type === "money" });
}

const EMPTY: Record<string, string> = {
    LEADS: "No leads yet.", OPPORTUNITIES: "No opportunities yet.", ACTIVITIES: "No activities yet.",
};
const emptyText = (config?: Row | null) => EMPTY[String(config?.module ?? "").toUpperCase()] ?? "Nothing to show yet.";

const isNumber = (value: unknown) => value !== null && value !== "" && typeof value !== "boolean" && Number.isFinite(Number(value));

/** The smallest height each kind is readable at, in the grid's rows (32px each, plus 16px gaps). */
const CHART_WIDGET_TYPES = new Set(["TREND", "BAR", "FUNNEL", "AREA", "PIE", "STACKED_BAR", "SCORE_DISTRIBUTION", "SANKEY"]);
export const isChartWidget = (type: string) => CHART_WIDGET_TYPES.has(String(type));
export const minWidgetHeight = (type: string) => (String(type) === "STAT" ? 4 : isChartWidget(type) ? 8 : 6);

/** The one part of a saved report a widget shows (getDesignedPartForTenant), drawn as on the report's page. */
type PartData = DesignedResult & { dates?: { from: string | null; to: string | null }; people?: Record<string, string> };
export function presentReportPart(widget: { config?: Row | null }, data: unknown): ReportView | null {
    const part = data as PartData | null;
    const id = widget.config?.savedReportId;
    if (!id || !part || !Array.isArray(part.figures) || !Array.isArray(part.tables)) return null;
    const { from, to } = part.dates ?? { from: null, to: null };
    return presentDesignedReport(part, (show) => designedRecordsHref(String(id), show, { range: from || to ? "CUSTOM" : "ALL_TIME", ...(from ? { from } : {}), ...(to ? { to } : {}), ...(part.people ?? {}) }));
}

/** Chart, funnel, table or empty content; null for the kinds the component draws itself. */
export function presentWidget(widget: { type: string; title: string; config?: Row | null }, data: unknown, leadStatus?: LeadStatusName): WidgetContent | null {
    const { type, config } = widget;
    if (config?.savedReportId) {
        const view = presentReportPart(widget, data);
        const [figure, chart, table] = [view?.figures[0], view?.charts[0], view?.tables[0]];
        if (figure) return { kind: "figure", value: figure.value, label: figure.hint ?? figure.label };
        if (chart) return { kind: "chart", chart, values: chart.rows.map((row) => String(row.label)) };
        // Nothing to draw: the reason it was left out, when there is one.
        return table?.rows.length ? { kind: "table", table } : { kind: "empty", text: view?.notes[0] ?? "Nothing to show yet." };
    }
    const rows: Row[] = Array.isArray(data) ? data.filter((row) => row && typeof row === "object") : [];
    const empty: WidgetContent = { kind: "empty", text: emptyText(type === "FUNNEL" ? { module: "OPPORTUNITIES" } : config) };

    if (type === "FUNNEL") {
        const stages = pipelineStages(rows);
        const { steps, won, lost } = narrowingFunnel(stages);
        if (!stages.some((stage) => stage.count > 0)) return empty;
        return {
            kind: "funnel", won, lost,
            chart: { kind: "funnel", title: widget.title, type: "count", series: [{ key: "reached", label: "Reached this stage" }], rows: steps.map((step) => ({ label: step.stage, reached: step.reached })) },
        };
    }

    if (type === "TABLE") {
        const table = fallbackTable("rows", widget.title, rows);
        return table.rows.length && table.columns.length ? { kind: "table", table } : empty;
    }

    if (type === "STACKED_BAR") {
        const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((key) => key !== "group" && rows.every((row) => row[key] === undefined || row[key] === null || isNumber(row[key]))).slice(0, 4);
        if (!keys.some((key) => rows.some((row) => Number(row[key] ?? 0) !== 0))) return empty;
        // Channels' sent, failed and bounced overlap, so they sit side by side rather than stacked.
        return { kind: "chart", values: rows.map((row) => String(row.group ?? "")), chart: { kind: "bar", title: widget.title, type: widgetValueType(config), series: keys.map((key) => ({ key, label: METRIC_LABELS[key] ?? plainLabel(key) })), rows: rows.map((row) => ({ label: groupLabel(row.group, config, leadStatus), ...Object.fromEntries(keys.map((key) => [key, row[key] === undefined ? null : Number(row[key])])) })) } };
    }

    if (type === "TREND" || type === "AREA" || type === "BAR" || type === "PIE" || type === "SCORE_DISTRIBUTION") {
        const valueType = widgetValueType(config);
        const series = [{ key: "value", label: measureLabel(config) }];
        const line = type === "TREND" || type === "AREA";
        if (!rows.some((row) => Number(row.value ?? 0) !== 0)) return empty;
        // A chart with one bar compares nothing: the number says it better.
        if (rows.length === 1) return { kind: "figure", value: formatReportValue(rows[0].value, valueType), label: line ? formatReportValue(rows[0].group, "text") : groupLabel(rows[0].group, config, leadStatus) };
        // Parts of a whole are ranked bars too: lengths are easier to compare than slices.
        const ordered = type === "PIE" ? [...rows].sort((a, b) => Number(b.value ?? 0) - Number(a.value ?? 0)) : rows;
        return {
            kind: "chart", values: ordered.map((row) => String(row.group ?? "")),
            chart: { kind: line ? "line" : "bar", title: widget.title, type: valueType, series, rows: ordered.map((row) => ({ label: line ? formatReportValue(row.group, "text") : groupLabel(row.group, config, leadStatus), value: isNumber(row.value) ? Number(row.value) : null })) },
        };
    }
    return null;
}
