import { addMoney } from "@/lib/money-sum";
import { workspaceDateInputToIso } from "@/lib/date-format";
import { CALL_REPORT_KEYS, isCallReportKey } from "@/lib/call-report-keys";
import { CALL_PRESENTATIONS, firstResponseLimitText } from "@/lib/call-report-presentation";
import { isMoreReportKey, MORE_REPORT_KEYS } from "@/lib/more-report-keys";
import { MORE_PRESENTATIONS } from "@/lib/more-report-presentation";
import { EMAIL_REPORT_DATASETS, isEmailReportKey } from "@/lib/communication-reports/datasets";
import { isWhatsAppReportKey, WHATSAPP_REPORT_KEYS } from "@/lib/whatsapp/reports";
import { presentPortalResults } from "@/lib/portal-results-presentation";
import { WHATSAPP_PRESENTATIONS } from "@/lib/whatsapp-report-presentation";
import { formatReportDay, formatReportValue, plainLabel, type ReportValueType } from "@/lib/report-format";

// What each inbuilt report shows (UI review 23 Dec 2026, R13–R19): three to five headline figures,
// one suitable chart, full tables with plain column names, and one line on how the figures are
// counted. `presentReport` turns a report's response into that; the screen only draws it. A report
// or field it doesn't know goes through a fallback that hides ids and nested data.

export type Row = Record<string, any>;

export type ReportFigure = { label: string; value: string; hint?: string; tone?: "good" | "bad"; href?: string; hrefLabel?: string };
/** `colour`: one of the chart's four (blue, orange, green, amber) where the order would mislead, such as "Missed" in green. */
export type ReportSeries = { key: string; label: string; colour?: 1 | 2 | 3 | 4 };
export type ReportChart = {
    kind: "bar" | "line" | "funnel";
    title: string;
    type: ReportValueType;
    series: ReportSeries[];
    rows: Array<{ label: string; [series: string]: string | number | null }>;
    /** One for each row: the records behind it. */
    links?: Array<{ href: string; label: string } | null>;
};
export type ReportColumn = { key: string; label: string; type: ReportValueType };
export type ReportTableRow = { id: string; cells: Record<string, unknown>; types?: Record<string, ReportValueType>; href?: string; hrefLabel?: string };
export type ReportTable = { key: string; title: string; columns: ReportColumn[]; rows: ReportTableRow[]; totals?: Record<string, unknown>; emptyText?: string; /** A link under the table, to the rows it doesn't show. */ more?: { href: string; label: string } };
export type ReportView = {
    figures: ReportFigure[];
    charts: ReportChart[];
    tables: ReportTable[];
    /** One line: how the figures are counted. */
    method: string;
    notes: string[];
    definitions: Array<{ label: string; text: string }>;
    /** What the definitions explain, when it isn't the columns. */
    definitionsTitle?: string;
    empty: boolean;
};

/** What the drill-down links need from the filter bar. */
export type ReportContext = {
    from?: string; to?: string; ownerId?: string; teamId?: string;
    /** Whether this person's lists take a team filter (lib/owner-team-filter.ts). */
    teamLists?: boolean;
};

export const n = (value: unknown) => { const number = Number(value ?? 0); return Number.isFinite(number) ? number : 0; };
export const list = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
const sum = (rows: Row[], key: string) => rows.reduce((total, row) => total + n(row[key]), 0);
export const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);
const byLargest = (rows: Row[], key: string) => [...rows].sort((a, b) => n(b[key]) - n(a[key]));

export function figure(label: string, value: unknown, type: ReportValueType = "count", hint?: string, tone?: ReportFigure["tone"]): ReportFigure {
    return { label, value: formatReportValue(value, type), ...(hint ? { hint } : {}), ...(tone ? { tone } : {}) };
}

// Columns a newer response may add; left out when no row has them.
function optional(rows: Row[], specs: ColumnSpec[]): ColumnSpec[] {
    return specs.filter(([key]) => rows.some((row) => row[key] !== undefined && row[key] !== null));
}

export type ColumnSpec = [key: string, label: string, type?: ReportValueType, total?: "sum"];

export function table(key: string, title: string, rows: Row[], specs: ColumnSpec[], options: {
    link?: (row: Row) => string | undefined;
    linkLabel?: (row: Row) => string;
    totals?: Record<string, unknown>;
    emptyText?: string;
} = {}): ReportTable {
    const totals: Record<string, unknown> = { ...options.totals };
    if (rows.length > 1) for (const [column, , , total] of specs) if (total === "sum" && !(column in totals)) totals[column] = sum(rows, column);
    return {
        key,
        title,
        columns: specs.map(([column, label, type = "text"]) => ({ key: column, label, type })),
        rows: rows.map((row, index) => {
            const href = options.link?.(row);
            return {
                id: `${key}-${index}`,
                cells: Object.fromEntries(specs.map(([column]) => [column, row[column]])),
                ...(row.__types ? { types: row.__types } : {}),
                ...(href ? { href, hrefLabel: options.linkLabel?.(row) ?? `Open the records for ${formatReportValue(row[specs[0][0]], specs[0][2] ?? "text")}` } : {}),
            };
        }),
        ...(rows.length > 1 && Object.keys(totals).length ? { totals } : {}),
        ...(options.emptyText ? { emptyText: options.emptyText } : {}),
    };
}

const MAX_BARS = 12;

// Horizontal bars, largest first. More than MAX_BARS keeps the largest; the table has them all.
export function bars(title: string, rows: Row[], labelKey: string, series: ReportSeries[], type: ReportValueType = "count", options: { sort?: boolean; labelType?: ReportValueType } = {}): ReportChart[] {
    const sorted = options.sort === false ? rows : byLargest(rows, series[0].key);
    // One bar isn't a comparison: the headline figures already say it.
    if (sorted.length < 2 || !sorted.some((row) => series.some((item) => n(row[item.key]) !== 0))) return [];
    return [{
        kind: "bar",
        title: sorted.length > MAX_BARS && options.sort !== false ? `${title} (top ${MAX_BARS})` : title,
        type,
        series,
        rows: (options.sort === false ? sorted : sorted.slice(0, MAX_BARS)).map((row) => ({
            label: formatReportValue(row[labelKey], options.labelType ?? "text"),
            ...Object.fromEntries(series.map((item) => [item.key, row[item.key] === null || row[item.key] === undefined ? null : n(row[item.key])])),
        })),
    }];
}

export function lines(title: string, rows: Row[], dateKey: string, series: ReportSeries[], type: ReportValueType = "count"): ReportChart[] {
    if (rows.length < 2 || !rows.some((row) => series.some((item) => n(row[item.key]) !== 0))) return [];
    return [{
        kind: "line",
        title,
        type,
        series,
        rows: rows.map((row) => ({
            label: formatReportValue(row[dateKey], "date"),
            ...Object.fromEntries(series.map((item) => [item.key, row[item.key] === null || row[item.key] === undefined ? null : n(row[item.key])])),
        })),
    }];
}

// ---------------------------------------------------------------------------------------------
// Drill-down: the same records, in their own list
// ---------------------------------------------------------------------------------------------
type Condition = { field: string; operator: string; value?: unknown };

function listHref(path: string, conditions: Condition[]) {
    return `${path}?filters=${encodeURIComponent(JSON.stringify([{ logic: "AND", conditions }]))}`;
}

function endOfDay(day: string): string | null {
    const start = workspaceDateInputToIso(day);
    return start ? new Date(new Date(start).getTime() + 86_400_000 - 1).toISOString() : null;
}

// A period's start or end as the exact time the lists filter on; reports give either a workspace day
// or the exact time.
function instant(value: unknown, end = false): string {
    const text = String(value ?? "");
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? (end ? endOfDay(text) : workspaceDateInputToIso(text)) ?? text : text;
}

// The filter bar as list conditions. When a team is chosen and this person's lists can't be filtered
// by team, the report gives no links rather than a list that doesn't match its figure.
const teamBlocked = (context: ReportContext) => !!context.teamId && !context.teamLists;
const ownerConditions = (context: ReportContext): Condition[] => [
    ...(context.ownerId ? [{ field: "ownerId", operator: "equals", value: context.ownerId }] : []),
    ...(context.teamId ? [{ field: "ownerTeamId", operator: "equals", value: context.teamId }] : []),
];

/** The days an opportunity closed on, as the opportunities list filters them. */
const closedConditions = (context: ReportContext): Condition[] =>
    (context.from || context.to ? [{ field: "closedAt", operator: "between", value: [context.from || "1970-01-01", context.to || "2999-12-31"] }] : []);

/** The cases list with the report's dates and people, narrowed further (components/cases/case-list-url.ts). */
function casesLink(context: ReportContext, narrowed: Record<string, string> = {}) {
    if (teamBlocked(context)) return undefined;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ from: context.from, to: context.to, owner: context.ownerId, team: context.teamId, ...narrowed })) if (value) params.set(key, value);
    return params.size ? `/dashboard/cases?${params}` : "/dashboard/cases";
}

/** The tickets list with the report's dates, category and person. It has no team filter, so a team gives no links. */
function ticketsLink(context: ReportContext, narrowed: Record<string, string | null | undefined> = {}) {
    if (context.teamId) return undefined;
    // The page opens on the person's last tab and on open tickets unless the address says otherwise (internal-tickets/list-url.ts).
    const params = new URLSearchParams({ tab: "all", show: "all" });
    for (const [key, value] of Object.entries({ from: context.from, to: context.to, handlerId: context.ownerId, ...narrowed })) if (value) params.set(key, value);
    return `/dashboard/internal-tickets?${params}`;
}

function periodConditions(context: ReportContext): Condition[] {
    const from = context.from ? workspaceDateInputToIso(context.from) : null;
    const to = context.to ? endOfDay(context.to) : null;
    return [
        ...(from ? [{ field: "createdAt", operator: "gte", value: from }] : []),
        ...(to ? [{ field: "createdAt", operator: "lte", value: to }] : []),
    ];
}

function leadsLink(context: ReportContext, conditions: Condition[], options: { owner?: boolean } = {}) {
    if (options.owner !== false && teamBlocked(context)) return undefined;
    return listHref("/dashboard/leads", [...conditions, ...(options.owner === false ? [] : ownerConditions(context)), ...periodConditions(context)]);
}

function sourceLink(context: ReportContext, source: unknown) {
    const name = String(source ?? "").trim();
    return leadsLink(context, [!name || /^(unknown|not set)$/i.test(name) ? { field: "source", operator: "is_empty" } : { field: "source", operator: "equals", value: name }]);
}

const ownerLeadsLink = (context: ReportContext, ownerId: unknown) =>
    typeof ownerId === "string" && ownerId && !/^(unassigned|unknown)$/i.test(ownerId) ? leadsLink(context, [{ field: "ownerId", operator: "equals", value: ownerId }], { owner: false }) : undefined;

const recordLink = (path: string, id: unknown) => (typeof id === "string" && id ? `${path}/${encodeURIComponent(id)}` : undefined);

// ---------------------------------------------------------------------------------------------
// Pipeline stages
// ---------------------------------------------------------------------------------------------
export type StageRow = { stage: string; count: number; value: number; ids: string[]; won: boolean; lost: boolean; reached: number | null };

const LOST_NAME = /\b(lost|rejected|dropped|not interested|closed lost)\b/i;

// Stages repeat once for each opportunity type; people read them as one pipeline, so stages with the
// same name are added together, in order. Won and lost come from the stage's own settings; a response
// without them (dashboard widgets) falls back to the stage's name.
export function pipelineStages(rows: Row[]): StageRow[] {
    const stages = new Map<string, StageRow>();
    for (const row of rows) {
        const name = String(row.stage ?? row.stageName ?? row.name ?? "").trim() || "No stage";
        const won = Boolean(row.isWon);
        const flagged = row.isWon !== undefined || row.isClosed !== undefined;
        const lost = typeof row.isLost === "boolean" ? row.isLost : flagged ? Boolean(row.isClosed) && !won : LOST_NAME.test(name);
        const key = `${name.toLowerCase()}|${won}|${lost}`;
        const stage = stages.get(key) ?? { stage: name, count: 0, value: 0, ids: [], won, lost, reached: null };
        stage.count += n(row.count ?? row.openCount);
        stage.value = addMoney(stage.value, n(row.value));
        if (typeof row.reached === "number") stage.reached = (stage.reached ?? 0) + row.reached;
        stage.ids.push(...(Array.isArray(row.stageIds) ? row.stageIds : [row.stageId]).filter((id: unknown): id is string => typeof id === "string"));
        stages.set(key, stage);
    }
    return [...stages.values()];
}

export type FunnelStep = { stage: string; reached: number; now: number };

// A funnel that narrows. The report says how many opportunities reached each stage; a response with
// only current counts (dashboard widgets) gets the opportunities at that stage or a later one, won
// included. Lost ones are shown on their own.
export function narrowingFunnel(stages: StageRow[]): { steps: FunnelStep[]; won: number; lost: number } {
    const path = [...stages.filter((stage) => !stage.lost && !stage.won), ...stages.filter((stage) => stage.won)];
    let reached = 0;
    const known = path.length > 0 && path.every((stage) => stage.reached !== null);
    const steps = [...path].reverse().map((stage) => {
        reached = known ? n(stage.reached) : reached + stage.count;
        return { stage: stage.stage, reached, now: stage.count };
    }).reverse();
    return {
        steps,
        won: stages.filter((stage) => stage.won).reduce((total, stage) => total + stage.count, 0),
        lost: stages.filter((stage) => stage.lost).reduce((total, stage) => total + stage.count, 0),
    };
}

function funnelChart(title: string, stages: StageRow[]): ReportChart[] {
    const { steps } = narrowingFunnel(stages);
    if (steps.length < 2 || !steps[0].reached) return [];
    return [{ kind: "funnel", title, type: "count", series: [{ key: "reached", label: "Reached this stage" }], rows: steps.map((step) => ({ label: step.stage, reached: step.reached })) }];
}

// ---------------------------------------------------------------------------------------------
// The reports
// ---------------------------------------------------------------------------------------------
export type Parts = Partial<Omit<ReportView, "method" | "empty">> & { method: string; empty?: boolean };
type Present = (report: Row, context: ReportContext) => Parts;

const nameFrom = (row: Row, base: string) => {
    const named = row[`${base}Name`] ?? row[`${base}Label`] ?? row[base] ?? row.label ?? row.name;
    return named ?? (row[`${base}Id`] ? "Unnamed" : "Not set");
};

const PERIOD_RULE = "Won and lost opportunities count on the day they closed; everything else on the day it was created.";

const ANOMALY_LABELS: Record<string, [label: string, type: ReportValueType]> = {
    LEAD_VOLUME: ["New leads", "count"],
    CONVERSIONS: ["Opportunities won", "count"],
    SLA_BREACHES: ["Late follow-ups", "count"],
    PAYOUT_AMOUNT: ["Commission earned", "money"],
    CAMPAIGN_PERFORMANCE: ["Campaign conversions", "count"],
    SCORING_DRIFT: ["Average predicted chance to convert", "decimal"],
    SERVICE_BACKLOG: ["Change in open cases", "signed"],
};

const FORECAST_LABELS: Record<string, [label: string, type: ReportValueType]> = {
    CAMPAIGN_VOLUME: ["Campaign touches", "count"],
    TASK_BACKLOG: ["Change in open tasks", "signed"],
    SLA_BREACH_RISK: ["Late follow-ups", "count"],
    PARTNER_PAYOUT_PROJECTION: ["Partner commission earned", "money"],
};

const AGE_LABELS: Record<string, string> = { "0-1d": "Up to 1 day", "1-3d": "1 to 3 days", "3-7d": "3 to 7 days", "7d+": "Over 7 days" };
const MODULE_LABELS: Record<string, string> = { LEAD: "Leads", OPPORTUNITY: "Opportunities", ACTIVITY: "Activities", STANDALONE: "Not linked to a record", CASE: "Cases" };
const SCORECARD_SECTIONS: Record<string, string> = {
    marketing_roi: "Marketing", counselor_productivity: "Team", partner_performance: "Partners", payout_exposure: "Payouts",
    scoring_quality: "Scoring", service_case_sla: "Cases", telephony_performance: "Calls", data_quality: "Data quality",
};
const SCORECARD_LABELS: Record<string, string> = {
    "Journeys tracked": "Marketing journeys", "Total spend": "Marketing spend", "Total attributed revenue": "Won value credited to marketing", "Reps tracked": "People",
    "Won opportunities (all reps)": "Opportunities won", "Activities created (all reps)": "Activities logged", "Ledger entries": "Commission entries",
    "First response breached": "First response late", "Resolution breached": "Resolved late", "Reopen rate": "Cases reopened",
    "Avg duration (seconds)": "Average call length", "Stale leads": "Leads with no recent change", "Missing owner": "Leads without an owner", "SLA breaches": "Overdue tasks",
};

function scorecardType(label: string): ReportValueType {
    if (/answer rate/i.test(label)) return "percent";
    if (/rate/i.test(label)) return "rate";
    if (/seconds/i.test(label)) return "seconds";
    if (/entries/i.test(label)) return "count";
    if (/spend|revenue|commission|payout|value/i.test(label)) return "money";
    return "count";
}

const sourceColumns: ColumnSpec[] = [
    ["leads", "Leads", "count", "sum"],
    ["opportunities", "Opportunities", "count", "sum"],
    ["opportunityConversionRate", "Leads to opportunities", "rate"],
    ["wonOpportunities", "Won", "count", "sum"],
    ["wonConversionRate", "Leads to won", "rate"],
    ["pipelineValue", "Open value", "money", "sum"],
    ["wonValue", "Won value", "money", "sum"],
];

const suggestionColumns = (key: string, label: string): ColumnSpec[] => [[key, label], ["total", "Suggestions", "count", "sum"], ["accepted", "Accepted", "count", "sum"], ["acceptedRate", "Accepted", "percent"]];

const REPORTS: Record<string, Present> = {
    funnel_conversion_by_stage(report, context) {
        const stages = pipelineStages(list(report.rows));
        const funnel = narrowingFunnel(stages);
        const total = n(report.totalOpportunities) || stages.reduce((all, stage) => all + stage.count, 0);
        const known = stages.some((stage) => stage.reached !== null);
        const wonValue = report.wonValue ?? stages.filter((stage) => stage.won).reduce((all, stage) => addMoney(all, stage.value), 0);
        const lostValue = report.lostValue ?? stages.filter((stage) => stage.lost).reduce((all, stage) => addMoney(all, stage.value), 0);
        const open = stages.filter((stage) => !stage.won && !stage.lost);
        const openValue = report.openValue ?? open.reduce((all, stage) => addMoney(all, stage.value), 0);
        const reached = new Map(funnel.steps.map((step) => [step.stage, step.reached]));
        const rows = stages.map((stage) => ({
            stage: stage.stage, state: stage.won ? "Won" : stage.lost ? "Lost" : "Open", count: stage.count, share: ratio(stage.count, total),
            reached: stage.lost ? null : reached.get(stage.stage), value: stage.value, ids: stage.ids, closed: stage.won || stage.lost,
        }));
        return {
            figures: [
                figure("Open opportunities", open.reduce((all, stage) => all + stage.count, 0), "count", `${formatReportValue(openValue, "money", { compact: true })} open value`),
                figure("Won", funnel.won, "count", `${formatReportValue(wonValue, "money", { compact: true })} won value`),
                figure("Lost", funnel.lost, "count", `${formatReportValue(lostValue, "money", { compact: true })} lost value`),
                figure("Win rate", ratio(funnel.won, funnel.won + funnel.lost), "rate", "Won out of won and lost"),
            ],
            charts: funnelChart("Opportunities that reached each stage", stages),
            tables: [table("stages", "Stages", rows, [["stage", "Stage"], ["state", "Status"], ["count", "Now here", "count", "sum"], ["share", "Share", "rate"], ["reached", "Reached this stage", "count"], ["value", "Value", "money", "sum"]], {
                // Closed opportunities count on the day they closed, open ones on the day they were created.
                link: (row) => (row.ids.length && !teamBlocked(context) ? listHref("/dashboard/opportunities", [
                    { field: "stageId", operator: row.ids.length > 1 ? "in" : "equals", value: row.ids.length > 1 ? row.ids : row.ids[0] },
                    ...ownerConditions(context),
                    ...(row.closed ? closedConditions(context) : periodConditions(context)),
                ]) : undefined),
                linkLabel: (row) => `Open the opportunities at ${row.stage}`,
            })],
            method: `Each opportunity counts once, at its current stage. ${PERIOD_RULE} ${known ? "Reached counts every opportunity that got to the stage." : "Lost ones are left out of the chart."}`,
            empty: total === 0,
        };
    },

    funnel_conversion_by_source_campaign(report, context) {
        const rows = list(report.rows);
        const totals = report.totals ?? {};
        const showCampaign = typeof report.campaignAvailable === "boolean" ? report.campaignAvailable : report.campaignFieldFound === true || rows.some((row) => row.campaign && row.campaign !== "Unknown");
        return {
            figures: [
                figure("Leads", totals.leads ?? sum(rows, "leads")),
                figure("Opportunities", totals.opportunities ?? sum(rows, "opportunities"), "count", "leadsWithOpportunity" in totals ? `${formatReportValue(ratio(n(totals.leadsWithOpportunity), n(totals.leads)), "rate")} of leads have one` : undefined),
                figure("Won", totals.wonOpportunities ?? sum(rows, "wonOpportunities"), "count", "convertedLeads" in totals ? `${formatReportValue(ratio(n(totals.convertedLeads), n(totals.leads)), "rate")} of leads won` : undefined),
                figure("Won value", totals.wonValue ?? sum(rows, "wonValue"), "money"),
            ],
            charts: bars("Leads and opportunities won by source", mergeBy(rows, "source", ["leads", "wonOpportunities"]), "source", [{ key: "leads", label: "Leads" }, { key: "wonOpportunities", label: "Won" }]),
            tables: [table("sources", showCampaign ? "Sources and campaigns" : "Sources", byLargest(rows, "leads"), [["source", "Source"], ...(showCampaign ? [["campaign", "Campaign"] as ColumnSpec] : []), ...sourceColumns], { link: (row) => sourceLink(context, row.source) })],
            method: "Lead percentages follow the leads created in these dates. Won counts opportunities closed in these dates.",
        };
    },

    lead_source_roi(report, context) {
        const rows = list(report.rows);
        const spend = report.spendAvailable === true || rows.some((row) => n(row.spend) > 0);
        const totalSpend = sum(rows, "spend"), paid = rows.filter((row) => n(row.spend) > 0);
        const won = sum(rows, "wonValue");
        return {
            figures: [
                figure("Won value", won, "money"),
                figure("Won", sum(rows, "wonOpportunities")),
                figure("Leads", sum(rows, "leads")),
                spend ? figure("Spend", totalSpend, "money") : figure("Open value", sum(rows, "pipelineValue"), "money"),
                ...(spend ? [figure("Return on spend", totalSpend > 0 ? (sum(paid, "wonValue") - totalSpend) / totalSpend : null, "rate", paid.length < rows.length ? "Of the sources that have costs" : undefined)] : []),
            ],
            charts: bars("Won value by source", rows, "source", [{ key: "wonValue", label: "Won value" }], "money"),
            tables: [table("sources", "Sources", byLargest(rows, "wonValue"), [["source", "Source"], ...sourceColumns, ...(spend ? [["spend", "Spend", "money", "sum"], ["roi", "Return on spend", "rate"]] as ColumnSpec[] : [])], { link: (row) => sourceLink(context, row.source) })],
            method: spend ? "Won value counts opportunities closed in these dates. Spend is what the lead sources cost in these dates. Return on spend is won value less spend, divided by spend." : `Won value counts opportunities closed in these dates. ${report.spendLeftOut ? "Spend belongs to the whole workspace, so it is left out while a person or team is chosen." : "Return on spend appears once a lead source has costs, in Settings › Lead sources."}`,
        };
    },

    rep_performance(report, context) {
        const rows = list(report.rows);
        const leads = sum(rows, "leadsOwned");
        // Each person's average counts for the leads they answered, as in the dashboard widget
        // (server/widget-metrics.ts) and Counsellor performance. Weighted by leads owned, someone with
        // many leads and few answers pulled the figure towards their own.
        const answered = rows.filter((row) => row.avgFirstResponseMinutes !== null && row.avgFirstResponseMinutes !== undefined && n(row.respondedLeads) > 0);
        const weight = answered.reduce((all, row) => all + n(row.respondedLeads), 0);
        const response = weight > 0 ? answered.reduce((all, row) => all + n(row.avgFirstResponseMinutes) * n(row.respondedLeads), 0) / weight : null;
        return {
            figures: [
                figure("Leads", leads),
                figure("Won", sum(rows, "wonOpportunities"), "count", rows.some((row) => "wonValue" in row) ? `${formatReportValue(sum(rows, "wonValue"), "money", { compact: true })} won value` : undefined),
                figure("Activities", sum(rows, "activitiesCreated"), "count", `${formatReportValue(sum(rows, "callsCreated"), "count")} calls`),
                figure("Average first response", response, "minutes", rows.some((row) => "lateFirstResponses" in row) ? `${formatReportValue(sum(rows, "lateFirstResponses"), "count")} late` : undefined),
            ],
            charts: bars("Opportunities won by person", rows, "repName", [{ key: "wonOpportunities", label: "Won" }]),
            tables: [table("people", "People", byLargest(rows, "wonOpportunities"), [
                ["repName", "Person"], ["leadsOwned", "Leads", "count", "sum"], ["opportunitiesOwned", "Opportunities", "count", "sum"], ["wonOpportunities", "Won", "count", "sum"],
                ...optional(rows, [["lostOpportunities", "Lost", "count", "sum"], ["wonValue", "Won value", "money", "sum"], ["convertedLeads", "Leads converted", "count", "sum"]]),
                ["conversionRate", "Leads converted, share", "rate"], ["activitiesCreated", "Activities", "count", "sum"], ["callsCreated", "Calls", "count", "sum"],
                ...optional(rows, [["connectedCalls", "Connected", "count", "sum"], ["dispositions", "Dispositions", "count", "sum"]]), ["avgFirstResponseMinutes", "Average first response", "minutes"],
                ...optional(rows, [["lateFirstResponses", "Late first responses", "count", "sum"]]),
            ], { link: (row) => ownerLeadsLink(context, row.repId) })],
            method: typeof report.firstResponse?.definition === "string" ? report.firstResponse.definition : "Leads and opportunities count for their current owner; activities and calls for the person who logged them.",
            notes: [
                ...(report.firstResponse?.definition ? ["Leads and opportunities count for their current owner; activities and calls for the person who logged them."] : []),
                ...(report.thresholdMinutes ? [firstResponseLimitText(report)] : []),
                ...(n(report.botCalls) > 0 ? [`${formatReportValue(report.botCalls, "count")} voice bot calls aren't counted for anyone.`] : []),
            ],
        };
    },

    sla_response_breaches(report, context) {
        const rows = list(report.rows);
        const totals = report.totals ?? {};
        const late = n(totals.responseBreaches);
        return {
            figures: [
                figure("Leads", totals.totalLeads ?? sum(rows, "totalLeads")),
                figure("Late or no first response", totals.responseBreaches ?? sum(rows, "responseBreaches")),
                figure("Late share", ratio(late, n(totals.totalLeads)), "rate"),
                figure("Late follow-ups", totals.activitySlaBreaches ?? sum(rows, "activitySlaBreaches")),
            ],
            charts: bars("Leads answered late, by owner", rows, "ownerName", [{ key: "responseBreaches", label: "Late or no first response" }]),
            tables: [table("owners", "Owners", byLargest(rows, "responseBreaches"), [["ownerName", "Owner"], ["totalLeads", "Leads", "count", "sum"], ["responseBreaches", "Late or no first response", "count", "sum"], ["breachRate", "Late share", "rate"], ["activitySlaBreaches", "Late follow-ups", "count", "sum"]], { link: (row) => ownerLeadsLink(context, row.ownerId) })],
            method: report.thresholdMinutes ? `${firstResponseLimitText(report)} A lead still waiting past the limit is late too.` : "A lead is late when nobody has responded in time.",
            notes: typeof report.firstResponse?.definition === "string" ? [report.firstResponse.definition] : [],
        };
    },

    task_sla_performance(report) {
        const rows = list(report.rows);
        const totals = report.totals ?? {};
        const late = n(totals.completionBreaches);
        const met = n(totals.completionMet);
        return {
            figures: [
                figure("Tasks", totals.totalTasks),
                figure("Done on time", met),
                figure("Late", late),
                figure("Late share", ratio(late, late + met), "rate", "Of tasks done or past their deadline"),
                figure("Started late", totals.firstActionBreaches),
            ],
            charts: bars("Late tasks by owner", rows, "ownerName", [{ key: "completionBreaches", label: "Late" }]),
            tables: [
                table("owners", "Owners", byLargest(rows, "completionBreaches"), [["ownerName", "Owner"], ["teamName", "Team"], ["totalTasks", "Tasks", "count", "sum"], ["openTasks", "Open", "count", "sum"], ["completionMet", "Done on time", "count", "sum"], ["completionBreaches", "Late", "count", "sum"], ["breachRate", "Late share", "rate"], ["firstActionBreaches", "Started late", "count", "sum"]], {
                    link: (row) => (typeof row.ownerId === "string" && row.ownerId !== "unassigned" ? `/dashboard/tasks?view=overdue&owner=${encodeURIComponent(row.ownerId)}` : undefined),
                    linkLabel: (row) => `Open ${row.ownerName}'s overdue tasks`,
                }),
                table("modules", "By kind of record", list(report.byModule).map((row) => ({ ...row, module: MODULE_LABELS[row.module] ?? row.module })), [["module", "Linked to", "text"], ["totalTasks", "Tasks", "count", "sum"], ["completionMet", "Done on time", "count", "sum"], ["completionBreaches", "Late", "count", "sum"]]),
            ],
            method: "A task is late when it was done after its due date, or is still open past it. Without a due date, the time limit for its priority applies.",
        };
    },

    reassignment_impact(report) {
        const rows = list(report.rows);
        const totals = report.totals ?? {};
        const never = rows.find((row) => n(row.assignmentEventCountMax ?? 99) <= 1);
        const moved = rows.filter((row) => row !== never);
        return {
            figures: [
                figure("Leads", totals.leads),
                figure("Reassigned", sum(moved, "leads"), "count", `${formatReportValue(ratio(sum(moved, "leads"), n(totals.leads)), "rate")} of leads`),
                figure("Won, never reassigned", never ? never.wonConversionRate : null, "rate"),
                figure("Won, reassigned", ratio(sum(moved, "wonOpportunities"), sum(moved, "leads")), "rate"),
            ],
            charts: bars("Leads that were won, by number of reassignments", rows, "bucket", [{ key: "wonConversionRate", label: "Leads to won" }], "rate", { sort: false }),
            tables: [table("buckets", "By number of reassignments", rows, [["bucket", "Times reassigned"], ["leads", "Leads", "count", "sum"], ["opportunities", "Opportunities", "count", "sum"], ["opportunityConversionRate", "Leads to opportunities", "rate"], ["wonOpportunities", "Won", "count", "sum"], ["wonConversionRate", "Leads to won", "rate"], ["responseBreaches", "Late first response", "count", "sum"], ["responseBreachRate", "Late share", "rate"], ["avgFirstResponseMinutes", "Average first response", "minutes"]])],
            method: "The first owner a lead gets doesn't count as a reassignment.",
            notes: report.thresholdMinutes ? [firstResponseLimitText(report)] : [],
        };
    },

    activity_call_volume_trends(report, context) {
        const rows = list(report.rows);
        const names = [...new Set(rows.flatMap((row) => Object.keys(row.byType ?? {})))].sort((a, b) => sum(rows.map((row) => row.byType ?? {}), b) - sum(rows.map((row) => row.byType ?? {}), a))
            // A type that only repeats the Calls or Dispositions column.
            .filter((name) => !["calls", "dispositions"].some((key) => rows.every((row) => n(row.byType?.[name]) === n(row[key]))));
        const flat = rows.map((row) => ({ ...row, ...Object.fromEntries(names.map((name, index) => [`type${index}`, n(row.byType?.[name])])) }));
        const activities = sum(rows, "activities");
        const period = report.grain === "week" ? "Week starting" : report.grain === "month" ? "Month starting" : "Day";
        return {
            figures: [
                figure("Activities", activities),
                figure("Calls", sum(rows, "calls")),
                figure("Completed", sum(rows, "completed"), "count", `${formatReportValue(ratio(sum(rows, "completed"), activities), "rate")} of activities`),
                figure("Overdue", sum(rows, "overdue")),
            ],
            charts: lines("Activities and calls", rows, "periodStart", [{ key: "activities", label: "Activities" }, { key: "calls", label: "Calls" }]),
            tables: [table("days", report.grain === "week" ? "By week" : report.grain === "month" ? "By month" : "By day", [...flat].reverse(), [["periodStart", period, "date"], ["activities", "Activities", "count", "sum"], ["calls", "Calls", "count", "sum"], ["completed", "Completed", "count", "sum"], ["overdue", "Overdue", "count", "sum"], ...optional(rows, [["dispositions", "Dispositions", "count", "sum"], ["botCalls", "Voice bot calls", "count", "sum"]]), ...names.map((name, index): ColumnSpec => [`type${index}`, formatReportValue(name, "text"), "count", "sum"])], {
                link: (row) => (context.teamId || !row.periodStart ? undefined : listHref("/dashboard/activities", [
                    { field: "createdAt", operator: "gte", value: instant(row.periodStart) }, { field: "createdAt", operator: "lte", value: instant(row.periodEnd, true) },
                    ...(context.ownerId ? [{ field: "createdBy", operator: "equals", value: context.ownerId }] : []),
                ])),
            })],
            method: rows.some((row) => "dispositions" in row) ? "An activity counts on the day it was logged. A call and its disposition are counted separately." : "An activity counts on the day it was logged.",
            empty: activities === 0,
        };
    },

    telephony_call_performance(report) {
        const totals = report.totals ?? {};
        const people = list(report.byAgent);
        return {
            figures: [
                figure("Calls", totals.totalCalls, "count", `${formatReportValue(totals.outbound, "count")} made, ${formatReportValue(totals.inbound, "count")} received`),
                figure("Connected", totals.answered, "count", `${formatReportValue(totals.answerRate, "percent")} of finished calls`),
                ...("goodConversations" in totals ? [figure("Good conversations", totals.goodConversations, "count", `${report.goodConversationSeconds ?? 60} seconds or longer`)] : []),
                figure("Not answered", totals.missed),
                figure(report.talkTimeOnly ? "Talk time" : "Total call length", totals.totalTalkTimeSeconds, "seconds", `${formatReportValue(totals.avgDurationSeconds, "seconds")} on average`),
            ],
            charts: bars("Calls by person", people, "agentName", [{ key: "totalCalls", label: "Calls" }, { key: "answered", label: "Connected" }]),
            tables: [
                table("people", "People", byLargest(people, "totalCalls"), [["agentName", "Person"], ["totalCalls", "Calls", "count", "sum"], ["answered", "Connected", "count", "sum"], ["answerRate", "Connect rate", "percent"], ...optional(people, [["goodConversations", "Good conversations", "count", "sum"], ["talkSeconds", report.talkTimeOnly ? "Talk time" : "Call length", "seconds", "sum"]]), ["avgDurationSeconds", "Average length", "seconds"]], { totals: { answerRate: totals.answerRate, avgDurationSeconds: totals.avgDurationSeconds } }),
                table("results", "Call results", byLargest(list(report.byStatus), "count"), [["status", "Result", "code"], ["count", "Calls", "count", "sum"]]),
                table("providers", "How calls were made", byLargest(list(report.byProvider), "count").map((row) => ({ ...row, provider: row.provider === "manual" ? "Logged by hand" : row.provider })), [["provider", "Provider", "code"], ["count", "Calls", "count", "sum"]]),
            ],
            method: "Connected means the lead answered and there was some talk time. The connect rate is connected calls out of finished ones.",
            notes: [
                ...(n(totals.noTalkTime) > 0 ? [`${formatReportValue(totals.noTalkTime, "count")} answered calls had no talk time and aren't counted as connected.`] : []),
                ...(n(totals.botCalls) > 0 ? [`${formatReportValue(totals.botCalls, "count")} voice bot calls aren't counted here. See the Voice bots report.`] : []),
                ...(report.talkTimeOnly === false && n(totals.answered) > 0 ? ["Call length is what the phone system reported or someone typed in. It can include ringing, so it isn't shown as talk time."] : []),
            ],
            empty: n(totals.totalCalls) === 0,
        };
    },

    voice_bot_performance(report) {
        const totals = report.totals ?? {};
        const rows = list(report.rows);
        return {
            figures: [
                figure("Calls made", totals.placed), figure("Answered", totals.answered, "count", `${formatReportValue(totals.answerRate, "percent")} of calls`),
                figure("Interested", totals.interested), figure("Asked for a call back", totals.callbacks), figure("Handed to a person", totals.transferred),
            ],
            charts: bars("Calls by voice bot", rows, "bot", [{ key: "callsPlaced", label: "Calls made" }, { key: "answered", label: "Answered" }]),
            tables: [table("bots", "Voice bots", rows, [["bot", "Voice bot"], ["callsPlaced", "Calls made", "count", "sum"], ["answered", "Answered", "count", "sum"], ["answerRatePercent", "Answer rate", "percent"], ["incoming", "Calls received", "count", "sum"], ["notCalled", "Not called", "count", "sum"], ["averageCallSeconds", "Average call length", "seconds"], ["interested", "Interested", "count", "sum"], ["callbacks", "Call backs", "count", "sum"], ["handedOver", "Handed to a person", "count", "sum"], ["averageQuality", "Average quality score", "decimal"], ["toListen", "To review", "count", "sum"]])],
            method: "Each call counts on the day it was made. Not called means the bot skipped the lead, for example outside calling hours.",
            empty: rows.length === 0 && n(totals.placed) === 0 && n(totals.inbound) === 0,
        };
    },

    case_analytics(report, context) {
        const totals = report.totals ?? {};
        // Two types, priorities or statuses with one name are one row; only a row for a single one has a link.
        const pick = (rows: Row[], base: string): Row[] => {
            const ids = new Map<unknown, Set<string>>();
            for (const row of rows) if (`${base}Id` in row) ids.set(nameFrom(row, base), (ids.get(nameFrom(row, base)) ?? new Set()).add(row[`${base}Id`] ?? "none"));
            return mergeBy(rows.map((row) => ({ name: nameFrom(row, base), count: n(row.count) })), "name", ["count"]).map((row) => ({ ...row, filter: base, ids: [...(ids.get(row.name) ?? [])] }));
        };
        const met = (good: unknown, late: unknown) => ratio(n(good), n(good) + n(late));
        const byWeek = list(report.trendByWeek);
        const owners = list(report.byOwner).map((row) => ({ ...row, ownerName: row.ownerName ?? (row.ownerId ? "Unnamed" : "Unassigned") }));
        const count = (key: string, title: string, label: string, rows: Row[]) => table(key, title, byLargest(rows, "count"), [["name", label], ["count", "Cases", "count", "sum"]], { link: (row) => (row.ids.length === 1 ? casesLink(context, { [row.filter]: row.ids[0] }) : undefined), linkLabel: (row) => `Open the cases: ${row.name}` });
        const every = casesLink(context);
        return {
            figures: [
                { ...figure("Cases", totals.totalCases, "count", `${formatReportValue(totals.openCases, "count")} still open`), ...(every ? { href: every, hrefLabel: "Open these cases" } : {}) },
                figure("First response on time", met(totals.firstResponseMet, totals.firstResponseBreached), "rate", `${formatReportValue(totals.firstResponseBreached, "count")} late`),
                figure("Resolved on time", met(totals.resolutionMet, totals.resolutionBreached), "rate", `${formatReportValue(totals.resolutionBreached, "count")} late`),
                figure("Reopened", totals.reopenRate, "rate"),
                n(totals.csatResponseCount) > 0 ? figure("Customer rating", totals.avgCsatScore, "decimal", `${formatReportValue(totals.csatResponseCount, "count")} replies`) : figure("Escalated", totals.escalationRate, "rate"),
            ],
            charts: byWeek.length > 1
                ? [{ kind: "bar", title: "Cases opened and resolved each week", type: "count", series: [{ key: "created", label: "Opened" }, { key: "resolved", label: "Resolved" }], rows: byWeek.map((row) => ({ label: formatReportValue(row.weekStart, "date"), created: n(row.created), resolved: n(row.resolved) })) }]
                : [],
            tables: [
                table("owners", "Owners", byLargest(owners, "open"), [["ownerName", "Owner"], ["open", "Open", "count", "sum"], ["resolved", "Resolved", "count", "sum"]], { link: (row) => (row.ownerId ? casesLink(context, { owner: row.ownerId }) : undefined), linkLabel: (row) => `Open ${row.ownerName}'s cases` }),
                table("queues", "Queues", list(report.byQueue).map((row) => ({ ...row, name: nameFrom(row, "queue") })), [["name", "Queue"], ["open", "Open", "count", "sum"], ["avgAgeDays", "Average age", "days"]], { link: (row) => ("queueId" in row ? casesLink(context, { queue: row.queueId ?? "none", state: "open" }) : undefined), linkLabel: (row) => `Open the open cases in ${row.name}` }),
                count("types", "Types", "Type", pick(list(report.byType), "type")),
                count("priorities", "Priorities", "Priority", pick(list(report.byPriority), "priority")),
                count("statuses", "Statuses", "Status", pick(list(report.byStatus), "status")),
                ...(list(report.ratings).length ? [table("ratings", "Customer ratings", list(report.ratings).map((row) => ({ ...row, case: `#${row.caseNumber} · ${row.subject}`, comment: row.comment || "No comment" })), [["case", "Case"], ["score", "Rating out of 5", "count"], ["comment", "Comment"], ["respondedAt", "Answered", "date"]], { link: (row) => `/dashboard/cases/${row.caseId}`, linkLabel: (row) => `Open case ${row.case}` })] : []),
                table("channels", "Channels", byLargest(list(report.byChannel), "count").map((row) => ({ ...row, channel: row.channel === "MANUAL" ? "Added by hand" : row.channel })), [["channel", "Channel", "code"], ["count", "Cases", "count", "sum"]]),
                table("ages", "How long open cases have waited", list(report.backlogAging).map((row) => ({ ...row, bucket: AGE_LABELS[row.bucket] ?? row.bucket })), [["bucket", "Open for"], ["count", "Cases", "count", "sum"]]),
                table("weeks", "By week", [...byWeek].reverse(), [["weekStart", "Week starting", "date"], ["created", "Opened", "count", "sum"], ["resolved", "Resolved", "count", "sum"]]),
            ],
            method: "Cases count on the day they were opened. On time means within the case SLA policy.",
            empty: n(totals.totalCases) === 0,
        };
    },

    portal_results: (report, context) => presentPortalResults(report, context),

    internal_tickets(report, context) {
        const totals = report.totals ?? {};
        const chosen = { categoryId: report.categoryId };
        const rows = (value: unknown): Row[] => list(value).map((row) => ({ ...row, lateRate: ratio(n(row.late), n(row.raised)) }));
        const FIGURES: ColumnSpec[] = [
            ["raised", "Raised", "count", "sum"], ["solved", "Solved", "count", "sum"], ["open", "Still open", "count", "sum"], ["late", "Late", "count", "sum"], ["lateRate", "Late share", "rate"], ["reopened", "Reopened", "count", "sum"],
            ["solveMedian", "Middle time to solve", "minutes"], ["solveAverage", "Average time to solve", "minutes"], ["replyMedian", "Middle time to first reply", "minutes"], ["replyAverage", "Average time to first reply", "minutes"],
        ];
        // Middle values and averages of the rows can't be added up: the report has them for all tickets together.
        const all = { lateRate: ratio(n(totals.late), n(totals.raised)), solveMedian: totals.solveMedian, solveAverage: totals.solveAverage, replyMedian: totals.replyMedian, replyAverage: totals.replyAverage };
        const categories = byLargest(rows(report.byCategory), "raised");
        const handlers = byLargest(rows(report.byHandler), "raised").map((row) => ({ ...row, handler: row.handler ?? "Nobody yet" }));
        const months = rows(report.byMonth);
        const every = ticketsLink(context, chosen);
        const solved = ticketsLink(context, { ...chosen, show: "RESOLVED,CLOSED" });
        const series = [{ key: "raised", label: "Raised" }, { key: "solved", label: "Solved" }];
        return {
            figures: [
                { ...figure("Raised", totals.raised, "count", `${formatReportValue(n(totals.open), "count")} still open`), ...(every ? { href: every, hrefLabel: "Open these tickets" } : {}) },
                { ...figure("Solved", totals.solved, "count", `${formatReportValue(n(totals.reopened), "count")} reopened`), ...(solved ? { href: solved, hrefLabel: "Open the solved tickets" } : {}) },
                figure("Late", all.lateRate, "rate", `${formatReportValue(n(totals.late), "count")} late`),
                figure("Middle time to solve", totals.solveMedian, "minutes", `${formatReportValue(totals.solveAverage, "minutes")} on average`),
                figure("Middle time to first reply", totals.replyMedian, "minutes", `${formatReportValue(totals.replyAverage, "minutes")} on average`),
            ],
            charts: months.length > 1
                ? [{ kind: "bar", title: "Tickets raised each month, and how many of them are solved", type: "count", series, rows: months.map((row) => ({ label: formatReportValue(row.month, "date"), raised: n(row.raised), solved: n(row.solved) })) }]
                : bars("Tickets by category", categories, "category", series),
            tables: [
                table("categories", "By category", categories, [["category", "Category"], ...FIGURES], { totals: all, link: (row) => ticketsLink(context, { categoryId: row.categoryId }), linkLabel: (row) => `Open the tickets in ${row.category}` }),
                table("handlers", "By person handling", handlers, [["handler", "Handled by"], ...FIGURES], { totals: all, link: (row) => ticketsLink(context, { ...chosen, handlerId: row.handlerId ?? "none" }), linkLabel: (row) => (row.handlerId ? `Open the tickets ${row.handler} handles` : "Open the tickets nobody handles yet") }),
                table("months", "By month", [...months].reverse(), [["month", "Month starting", "date"], ...FIGURES], { totals: all }),
            ],
            method: "Tickets count on the day they were raised, and only the ones you can open.",
            definitions: [
                { label: "Solved", text: "Marked as solved or closed, and not reopened since. Cancelled and rejected tickets are neither solved nor open." },
                { label: "Late", text: "Missed the time to solve once, or is past it now." },
                { label: "Middle time", text: "Half of the tickets took less and half took more. One very slow ticket doesn't move it." },
                { label: "Time to solve", text: "From when the team got the ticket until it was solved, by the clock. Time spent waiting for the person who raised it isn't counted." },
            ],
            empty: n(totals.raised) === 0,
        };
    },

    commission_payout_summary(report) {
        const totals = report.totals ?? {};
        const rows = list(report.rows);
        const statuses = Object.entries(report.payoutStatusCounts ?? {}).map(([status, count]) => ({ status, count }));
        return {
            figures: [
                figure("Commission earned", totals.netCommission, "money", "After corrections"),
                figure("Paid", totals.paidPayout, "money"),
                figure("In draft", totals.draftPayout, "money"),
                figure("Approved, not paid", n(totals.approvedPayout) + n(totals.invoicedPayout), "money"),
                figure("Invoiced", totals.invoiceTotal, "money", "Including tax"),
            ],
            charts: bars("Commission earned and paid by partner", rows, "partnerName", [{ key: "netCommission", label: "Earned" }, { key: "paidPayout", label: "Paid" }], "money"),
            tables: [
                table("partners", "Partners", byLargest(rows, "netCommission"), [["partnerName", "Partner"], ["ledgerEntries", "Commission entries", "count", "sum"], ["earnedCommission", "Earned", "money", "sum"], ["correctionCredits", "Added by corrections", "money", "sum"], ["correctionDebits", "Taken off by corrections", "money", "sum"], ["netCommission", "Net commission", "money", "sum"], ["draftPayout", "In draft", "money", "sum"], ["approvedPayout", "Approved", "money", "sum"], ["invoicedPayout", "Invoiced payout", "money", "sum"], ["paidPayout", "Paid", "money", "sum"], ["invoiceTotal", "Invoice total", "money", "sum"]], {
                    link: (row) => (row.partnerId ? "/dashboard/payouts" : undefined), linkLabel: () => "Open payouts",
                }),
                table("cycles", "Recent payout periods", list(report.recentCycles), [["startDate", "From", "date"], ["endDate", "To", "date"], ["status", "Status", "code"]]),
                table("statuses", "Payouts by status", statuses, [["status", "Status", "code"], ["count", "Payouts", "count", "sum"]]),
            ],
            method: "Commission counts when an opportunity earns it. Paid is the total of payouts marked as paid.",
            empty: rows.length === 0 && n(totals.ledgerEntries) === 0,
        };
    },

    next_best_action_performance(report) {
        const totals = report.totals ?? {};
        const section = (key: string, title: string, rows: unknown, column: string, label: string, type?: ReportValueType) => {
            const specs = suggestionColumns(column, label);
            if (type) specs[0] = [column, label, type];
            specs[3] = ["acceptedRate", "Accepted share", "percent"];
            return table(key, title, byLargest(list(rows), "total"), specs);
        };
        const impact = [
            { group: "Accepted", ...report.conversionImpact?.accepted },
            { group: "Not accepted", ...report.conversionImpact?.notAccepted },
            { group: "Any response", ...report.responseImpact?.responded },
            { group: "No response", ...report.responseImpact?.noResponse },
        ].filter((row: Row) => n(row.total) > 0);
        return {
            figures: [
                figure("Suggestions", totals.totalRecommendations), figure("Accepted", totals.acceptedCount, "count", `${formatReportValue(totals.acceptedRate, "percent")} of answered`),
                figure("Dismissed", totals.dismissedCount), figure("Not useful", totals.notUsefulCount), figure("Accepted and done", totals.completedCount, "count", `${formatReportValue(totals.completionRate, "percent")} of accepted`),
            ],
            charts: bars("Suggestions by action", list(report.byActionType), "actionType", [{ key: "total", label: "Suggestions" }, { key: "accepted", label: "Accepted" }], "count", { labelType: "code" }),
            tables: [
                section("actions", "Actions", report.byActionType, "actionType", "Action", "code"),
                section("owners", "People", report.byOwner, "ownerName", "Person"),
                section("teams", "Teams", report.byTeam, "teamName", "Team"),
                section("rules", "Rules", report.byRule, "ruleName", "Rule"),
                section("modules", "Records", list(report.byModule).map((row) => ({ ...row, recordType: MODULE_LABELS[row.recordType] ?? row.recordType })), "recordType", "Record", "code"),
                section("sources", "Lead sources", report.bySource, "source", "Source"),
                section("stages", "Stages", report.byStage, "stageName", "Stage"),
                table("impact", "What happened next", impact, [["group", "Suggestion was"], ["total", "Records", "count"], ["convertedOrWon", "Converted or won", "count"], ["rate", "Share", "percent"]]),
                table("held", "Suggestions held back", list(report.suppressionBreakdown), [["reason", "Reason", "code"], ["count", "Times", "count", "sum"]]),
            ],
            method: "Accepted share is accepted suggestions out of those people answered. Records that converted may have done so for other reasons.",
            empty: n(totals.totalRecommendations) === 0 && list(report.suppressionBreakdown).length === 0,
        };
    },

    journey_performance(report) {
        const rows = list(report.journeys);
        const enrolled = sum(rows, "enrolled");
        return {
            figures: [figure("Journeys", rows.length), figure("People added", enrolled), figure("Still in a journey", sum(rows, "active")), figure("Converted", sum(rows, "converted"), "count", `${formatReportValue(ratio(sum(rows, "converted"), enrolled), "rate")} of people`), figure("Unsubscribed", sum(rows, "unsubscribed"))],
            charts: bars("People added and converted by journey", rows, "journeyName", [{ key: "enrolled", label: "People added" }, { key: "converted", label: "Converted" }]),
            tables: [table("journeys", "Journeys", byLargest(rows, "enrolled"), [["journeyName", "Journey"], ["status", "Status", "code"], ["enrolled", "People added", "count", "sum"], ["active", "Active", "count", "sum"], ["exited", "Left early", "count", "sum"], ["converted", "Converted", "count", "sum"], ["conversionRate", "Converted share", "percent"], ["unsubscribed", "Unsubscribed", "count", "sum"]])],
            method: "A person converts when they reach the journey's goal.",
        };
    },

    campaign_roi(report) {
        const rows = list(report.journeys);
        const spend = sum(rows, "costBasis");
        const revenue = sum(rows, "attributedRevenue");
        return {
            figures: [figure("Won value credited", revenue, "money"), figure("Spend", spend, "money"), figure("Return on spend", spend > 0 ? (revenue - spend) / spend : null, "rate"), figure("Messages sent", sum(rows, "sent")), figure("Opportunities won", sum(rows, "wonOpportunities"))],
            charts: bars("Won value credited and spend by journey", rows, "journeyName", [{ key: "attributedRevenue", label: "Won value credited" }, { key: "costBasis", label: "Spend" }], "money"),
            tables: [table("journeys", "Journeys", byLargest(rows, "attributedRevenue"), [["journeyName", "Journey"], ["status", "Status", "code"], ["plannedBudget", "Budget", "money", "sum"], ["actualSpend", "Actual spend", "money", "sum"], ["sent", "Sent", "count", "sum"], ["failed", "Failed", "count", "sum"], ["costPerSend", "Cost per message", "money"], ["wonOpportunities", "Won", "count", "sum"], ["attributedRevenue", "Won value credited", "money", "sum"], ["roi", "Return on spend", "rate"]])],
            method: "Uses actual spend, or the budget when no spend is recorded.",
        };
    },

    marketing_attribution_summary(report) {
        const rows = list(report.bySource);
        return {
            figures: [figure("Sources with credit", rows.length), figure("Conversions credited", sum(rows, "credit"), "decimal"), ...(rows.length ? [figure("Top source", byLargest(rows, "credit")[0].source, "text")] : [])],
            charts: bars("Conversions credited by source", rows, "source", [{ key: "credit", label: "Credit" }], "decimal"),
            tables: [table("sources", "Sources", byLargest(rows, "credit"), [["source", "Source"], ["conversions", "Conversions touched", "count"], ["credit", "Credit", "decimal", "sum"]])],
            method: "Each conversion is worth 1, shared between the sources that touched it by the rule chosen above.",
        };
    },

    attribution_explorer(report) {
        const sources = list(report.bySource);
        const paths = list(report.touchPaths).map((path) => {
            const touches = list(path.touches);
            return {
                ...path,
                kind: MODULE_LABELS[path.recordType]?.replace(/ies$/, "y").replace(/s$/, "") ?? path.recordType,
                partner: path.partner === "No Partner" ? null : path.partner,
                path: touches.map((touch) => formatReportValue(touch.source ?? touch.campaign ?? touch.channel, touch.source || touch.campaign ? "text" : "code")).join(" → "),
                touchCount: touches.length, first: touches[0]?.occurredAt, last: touches[touches.length - 1]?.occurredAt,
            };
        });
        return {
            figures: [figure("Conversions", report.totalConversions), figure("With more than one touch", report.assistedConversions, "count", `${formatReportValue(ratio(n(report.assistedConversions), n(report.totalConversions)), "rate")} of conversions`), figure("Won value", report.totalRevenue, "money")],
            charts: bars("Won value credited by source", sources, "source", [{ key: "revenue", label: "Won value credited" }], "money"),
            tables: [
                table("sources", "Sources", sources, [["source", "Source"], ["conversions", "Conversions touched", "count"], ["credit", "Credit", "decimal", "sum"], ["revenue", "Won value credited", "money", "sum"]]),
                table("paths", "Paths", paths, [["kind", "Record"], ["path", "Touches, first to last"], ["touchCount", "Touches", "count"], ["first", "First touch", "date"], ["last", "Last touch", "date"], ["partner", "Partner"], ["revenue", "Won value", "money", "sum"]], {
                    link: (row) => recordLink(row.recordType === "OPPORTUNITY" ? "/dashboard/opportunities" : "/dashboard/leads", row.recordId), linkLabel: (row) => `Open this ${String(row.kind).toLowerCase()}`,
                }),
                table("journeys", "Journeys", list(report.byJourney).map((row) => ({ ...row, name: nameFrom(row, "journey") })), [["name", "Journey"], ["revenue", "Won value credited", "money", "sum"], ["costBasis", "Spend", "money", "sum"], ["roi", "Return on spend", "rate"]]),
                table("partners", "Partners", list(report.byPartner), [["partner", "Partner"], ["conversions", "Conversions", "count", "sum"], ["revenue", "Won value", "money", "sum"]]),
            ],
            method: "Each conversion is worth 1, shared between its touches by the rule chosen above. The latest paths are listed.",
            empty: n(report.totalConversions) === 0 && sources.length === 0,
        };
    },

    sender_reputation(report) {
        const rows = list(report.byChannel);
        const sent = sum(rows, "sent");
        return {
            figures: [figure("Sent", sent), figure("Failed", sum(rows, "failed")), figure("Bounced", sum(rows, "bounced"), "count", `${formatReportValue(ratio(sum(rows, "bounced"), sent), "rate")} of sent`), figure("Spam complaints", sum(rows, "complained")), figure("Unsubscribed", sum(rows, "unsubscribed"))],
            charts: bars("Messages by channel", rows, "channel", [{ key: "sent", label: "Sent" }, { key: "failed", label: "Failed" }], "count", { labelType: "code" }),
            tables: [
                table("channels", "Channels", byLargest(rows, "total"), [["channel", "Channel", "code"], ["total", "Messages", "count", "sum"], ["sent", "Sent", "count", "sum"], ["failed", "Failed", "count", "sum"], ["suppressed", "Not sent (do not contact)", "count", "sum"], ["bounced", "Bounced", "count", "sum"], ["bounceRate", "Bounce rate", "percent"], ["complained", "Spam complaints", "count", "sum"], ["complaintRate", "Complaint rate", "percent"], ["unsubscribed", "Unsubscribed", "count", "sum"], ["avgDeliveryLatencySeconds", "Average time to send", "seconds"]]),
                table("reasons", "Why messages failed", list(report.topFailureReasons), [["channel", "Channel", "code"], ["reason", "Reason", "text"], ["count", "Messages", "count", "sum"]]),
            ],
            method: `Covers the last ${report.windowDays ?? 30} days. Rates are out of messages sent.`,
        };
    },

    period_comparison(report) {
        const current = report.current ?? {};
        const previous = report.previous ?? {};
        const change = report.percentChange ?? {};
        const measures: Array<[key: string, label: string, type: ReportValueType]> = [["leadsCreated", "New leads", "count"], ["opportunitiesCreated", "New opportunities", "count"], ["opportunitiesWon", "Won", "count"], ...("opportunitiesLost" in current ? [["opportunitiesLost", "Lost", "count"] as [string, string, ReportValueType]] : []), ["wonValue", "Won value", "money"], ["winRate", "Win rate", "rate"]];
        const counts = measures.filter(([, , type]) => type === "count");
        const against = (key: string) => (change[key] === null || change[key] === undefined ? undefined : `${formatReportValue(change[key], "change")} on last period`);
        return {
            figures: measures.filter(([key]) => key !== "opportunitiesLost").map(([key, label, type]) => figure(label, current[key], type, against(key), n(change[key]) > 0 ? "good" : n(change[key]) < 0 ? "bad" : undefined)),
            charts: [{
                kind: "bar", title: "This period and last period", type: "count", series: [{ key: "current", label: "This period" }, { key: "previous", label: "Last period" }],
                rows: counts.map(([key, label]) => ({ label, current: n(current[key]), previous: n(previous[key]) })),
            }],
            tables: [table("measures", "Side by side", measures.map(([key, label, type]) => ({ measure: label, current: current[key], previous: previous[key], change: change[key], __types: { current: type, previous: type } })), [["measure", "Measure"], ["current", "This period", "count"], ["previous", "Last period", "count"], ["change", "Change", "change"]])],
            method: `This period: ${formatReportValue(current.start, "date")} to ${formatReportValue(current.end, "date")}. Last period: ${formatReportValue(previous.start, "date")} to ${formatReportValue(previous.end, "date")}${report.elapsedDays ? ", the same number of days" : ""}.`,
            empty: measures.every(([key]) => n(current[key]) === 0 && n(previous[key]) === 0),
        };
    },

    funnel_explorer(report) {
        const aging = mergeStages(list(report.stageAging), (rows) => {
            const open = sum(rows, "openCount");
            const timed = rows.filter((row) => row.avgDaysInStage !== null && row.avgDaysInStage !== undefined);
            const weight = sum(timed, "openCount") || timed.length;
            return {
                openCount: open,
                avgDaysInStage: timed.length ? timed.reduce((all, row) => all + n(row.avgDaysInStage) * (sum(timed, "openCount") ? n(row.openCount) : 1), 0) / weight : null,
                maxDaysInStage: timed.length ? Math.max(...timed.map((row) => n(row.maxDaysInStage))) : null,
            };
        });
        const lost = mergeStages(list(report.dropOff), (rows) => {
            const reasons = mergeBy(rows.flatMap((row) => list(row.topReasons)), "reason", ["count"]);
            return { lostCount: sum(rows, "lostCount"), reasons: byLargest(reasons, "count").slice(0, 3).map((item) => `${formatReportValue(item.reason, "text")} (${item.count})`).join(", ") || "No reason recorded" };
        });
        const segments = list(report.segments);
        const slowest = byLargest(aging.filter((row) => row.avgDaysInStage !== null), "avgDaysInStage")[0];
        const dimension = ({ SOURCE: "Source", OWNER: "Owner", OPPORTUNITY_TYPE: "Opportunity type", PARTNER: "Partner" } as Row)[report.segmentDimension] ?? "Group";
        return {
            figures: [
                figure("Open opportunities", sum(aging, "openCount")),
                figure("Slowest stage", slowest ? slowest.stageName : null, "text", slowest ? `${formatReportValue(slowest.avgDaysInStage, "days")} on average` : undefined),
                figure("Lost", sum(lost, "lostCount")),
                figure("Won share", ratio(sum(segments, "wonCount"), sum(segments, "totalOpportunities")), "rate"),
                figure("Went back a stage", report.reEntryCount),
            ],
            charts: bars("Average days in each stage", aging, "stageName", [{ key: "avgDaysInStage", label: "Average days" }], "days", { sort: false }),
            tables: [
                table("aging", "Time in each stage", aging, [["stageName", "Stage"], ["openCount", "Open now", "count", "sum"], ["avgDaysInStage", "Average time here", "days"], ["maxDaysInStage", "Longest time here", "days"]]),
                table("lost", "Where deals are lost", lost, [["stageName", "Stage"], ["lostCount", "Lost", "count", "sum"], ["reasons", "Main reasons"]]),
                table("segments", `By ${dimension.toLowerCase()}`, byLargest(segments, "totalOpportunities"), [["segment", dimension], ["totalOpportunities", "Opportunities", "count", "sum"], ["wonCount", "Won", "count", "sum"], ["wonRate", "Won share", "rate"]]),
            ],
            method: "Time in a stage runs from the day the opportunity entered it. Won share is out of all opportunities, open ones included.",
            empty: sum(aging, "openCount") === 0 && segments.length === 0 && lost.length === 0,
        };
    },

    cohort_funnel_progression(report, context) {
        const isDate = report.dimension === "CREATED_DATE" || !report.dimension;
        const names: string[] = [];
        const rows = list(report.rows).map((row) => {
            const reached: Row = {};
            for (const stage of [...list(row.stages)].sort((a, b) => n(a.order) - n(b.order))) {
                const name = String(stage.stageName ?? "No stage");
                if (!names.includes(name)) names.push(name);
                reached[name] = (reached[name] ?? 0) + n(stage.leadsReached);
            }
            return { ...row, reached };
        });
        const stageKey = (index: number) => `stage${index}`;
        const flat: Row[] = rows.map((row: Row) => ({
            ...row,
            // Created-date groups are named by the month or week they start in.
            group: isDate && row.cohortStart ? row.cohortStart : row.cohortLabel,
            ...Object.fromEntries(names.map((name, index) => [stageKey(index), ratio(Math.min(n(row.reached[name]), n(row.leads)), n(row.leads))])),
        }));
        const leads = sum(rows, "leads");
        const overall = names.map((name) => ({ stage: name, rate: ratio(Math.min(rows.reduce((all, row: Row) => all + n(row.reached[name]), 0), leads), leads) }));
        const groupLabel = ({ CREATED_DATE: report.grain === "week" ? "Week starting" : "Month starting", SOURCE: "Source", CAMPAIGN: "Campaign", SCORE_BAND: "Score band", OWNER: "Owner", SALES_GROUP: "Sales group", TEAM: "Team" } as Row)[report.dimension ?? "CREATED_DATE"] ?? "Group";
        return {
            figures: [
                figure("Leads", leads), figure("Groups", rows.length),
                figure("Leads to opportunities", ratio(sum(rows, "opportunities"), leads), "rate"),
                ...(overall.length ? [figure(`Reached ${overall[overall.length > 1 && LOST_NAME.test(overall[overall.length - 1].stage) ? overall.length - 2 : overall.length - 1].stage}`, overall[overall.length > 1 && LOST_NAME.test(overall[overall.length - 1].stage) ? overall.length - 2 : overall.length - 1].rate, "rate")] : []),
            ],
            charts: bars("Share of leads that reached each stage", overall, "stage", [{ key: "rate", label: "Share of leads" }], "rate", { sort: false }),
            tables: [table("groups", "Lead groups", flat, [["group", groupLabel, isDate ? "date" : "text"], ["leads", "Leads", "count", "sum"], ["opportunities", "Opportunities", "count", "sum"], ...names.map((name, index): ColumnSpec => [stageKey(index), `Reached ${name}`, "rate"])], {
                link: (row) => (row.cohortStart && row.cohortEnd && !teamBlocked(context) ? listHref("/dashboard/leads", [
                    { field: "createdAt", operator: "gte", value: instant(row.cohortStart) }, { field: "createdAt", operator: "lte", value: instant(row.cohortEnd, true) },
                    ...ownerConditions(context),
                ]) : report.dimension === "SOURCE" ? sourceLink(context, row.cohortLabel) : undefined),
            })],
            method: "A lead counts at a stage if any of its opportunities ever reached it. Newer groups have had less time.",
        };
    },

    anomaly_detection(report) {
        const rows: Row[] = list(report.domains).map((domain) => {
            const [label, type] = ANOMALY_LABELS[domain.domain] ?? [plainLabel(String(domain.domain ?? "Measure")), "count"];
            return { ...domain, label, type, verdict: domain.isAnomaly ? (domain.direction === "DROP" ? "Lower than usual" : "Higher than usual") : "As usual", __types: { latestValue: type, baselineMean: type === "count" ? "decimal" : type } };
        });
        const unusual = rows.filter((row) => row.isAnomaly);
        const shown = unusual.length ? unusual.slice(0, 4) : rows.filter((row) => list(row.series).some((point) => n(point.value) !== 0)).slice(0, 1);
        return {
            figures: [figure("Checked", rows.length, "count", "Figures compared with their usual level"), figure("Unusual today", unusual.length), ...unusual.slice(0, 3).map((row) => figure(row.label, row.latestValue, row.type, row.verdict))],
            charts: shown.flatMap((row) => lines(`${row.label}, last ${report.windowDays ?? 15} days`, list(row.series), "date", [{ key: "value", label: row.label }], row.type)),
            tables: [table("checks", "All checks", [...unusual, ...rows.filter((row) => !row.isAnomaly)], [["label", "Figure"], ["verdict", "Result"], ["latestValue", "Today so far", "count"], ["baselineMean", "Usual for a day", "decimal"], ["latestDate", "Day", "date"]])],
            method: "Today is compared with the average of the 14 days before. It is unusual when it is far outside their normal spread. Today isn't over yet.",
        };
    },

    forecast(report) {
        const rows: Row[] = list(report.domains).map((domain) => {
            const [label, type] = FORECAST_LABELS[domain.domain] ?? [plainLabel(String(domain.domain ?? "Measure")), "count"];
            const history = list(domain.history);
            const next = list(domain.forecast);
            return { label, type, history, next, last: sum(history.slice(-7), "value"), expected: sum(next, "value"), slope: n(domain.slope), trend: n(domain.slope) > 0.01 ? "Going up" : n(domain.slope) < -0.01 ? "Going down" : "Steady", __types: { last: type, expected: type } };
        });
        const active = rows.filter((row) => row.history.some((point: Row) => n(point.value) !== 0));
        const days = [...new Set(rows.flatMap((row) => row.next.map((point: Row) => String(point.date))))].sort();
        return {
            figures: rows.slice(0, 4).map((row) => figure(row.label, row.expected, row.type, `Next ${report.horizonDays ?? 7} days, ${row.trend.toLowerCase()}`)),
            charts: active.slice(0, 4).flatMap((row) => lines(row.label, [...row.history.map((point: Row) => ({ date: point.date, actual: point.value })), ...row.next.map((point: Row) => ({ date: point.date, expected: point.value }))], "date", [{ key: "actual", label: "So far" }, { key: "expected", label: "Expected" }], row.type)),
            tables: [
                table("outlook", "Outlook", rows, [["label", "Figure"], ["last", "Last 7 days", "count"], ["expected", `Next ${report.horizonDays ?? 7} days`, "count"], ["trend", "Direction"]]),
                table("days", "Day by day", days.map((day) => ({ day, ...Object.fromEntries(rows.map((row, index) => [`figure${index}`, row.next.find((point: Row) => String(point.date) === day)?.value])) })), [["day", "Day", "date"], ...rows.map((row, index): ColumnSpec => [`figure${index}`, row.label, row.type === "count" ? "decimal" : row.type])]),
            ],
            method: `A straight line through the last ${report.historyDays ?? 30} days, continued for ${report.horizonDays ?? 7} more. It is a rough guide, not a target.`,
            empty: active.length === 0,
        };
    },

    executive_scorecard(report) {
        const rows: Row[] = list(report.sections).flatMap((section) => list(section.metrics).map((metric) => {
            const type = scorecardType(String(metric.label ?? ""));
            return { area: SCORECARD_SECTIONS[section.key] ?? section.label, original: metric.label, measure: SCORECARD_LABELS[metric.label] ?? metric.label, value: metric.value, type, __types: { value: type } };
        }));
        const pick = (label: string) => rows.find((row) => row.original === label);
        const headline = ["Won opportunities (all reps)", "Total attributed revenue", "Net commission", "Answer rate", "Open cases"].map(pick).filter((row): row is Row => !!row);
        return {
            figures: (headline.length >= 3 ? headline : rows.slice(0, 5)).map((row) => figure(row.measure, row.value, row.type)),
            tables: [table("figures", "All figures", rows, [["area", "Area"], ["measure", "Figure"], ["value", "Value", "count"]])],
            method: "The dates apply to people, calls, cases and data quality. Marketing, partner and payout figures cover all dates.",
        };
    },

    data_quality(report) {
        const totals = report.totals ?? {};
        const labels: Record<string, string> = {
            duplicate_email: "Leads sharing an email address", duplicate_phone: "Leads sharing a phone number", stale_leads: `Leads with no change in ${report.staleDays ?? 30} days`,
            missing_required_fields: "Leads missing required fields", missing_owner: "Leads without an owner", missing_email: "Leads without an email address", missing_phone: "Leads without a phone number",
            invalid_utm_combination: "Campaign visits without a source", sla_breaches: "Open tasks past their deadline", stage_required_fields: "Opportunities past the first stage without a value",
        };
        const rows = byLargest(list(report.issues).map((issue) => ({ ...issue, problem: labels[issue.type] ?? issue.label ?? plainLabel(String(issue.type ?? "Issue")) })), "count");
        const problems = rows.filter((row) => n(row.count) > 0).length;
        return {
            figures: [figure("Leads checked", totals.totalLeads), figure("Kinds of problem found", problems, "count", `Out of ${rows.length} checks`), figure("Duplicate leads", totals.duplicateLeads), figure("Without an owner", totals.missingOwner), figure("No recent change", totals.staleLeads)],
            charts: bars("Records to fix", rows.filter((row) => n(row.count) > 0), "problem", [{ key: "count", label: "Records" }]),
            tables: [table("checks", "Checks", rows, [["problem", "Check"], ["count", "Records to fix", "count"]], {
                link: (row) => {
                    if (n(row.count) === 0) return undefined;
                    if (row.type === "sla_breaches") return "/dashboard/tasks?view=overdue&owner=all";
                    const field = ({ missing_owner: "ownerId", missing_email: "email", missing_phone: "phone" } as Record<string, string>)[row.type];
                    if (field) return listHref("/dashboard/leads", [{ field, operator: "is_empty" }]);
                    const records = list(row.sampleRecords);
                    const ids = [...new Set(((records.length ? records.map((record) => record.id) : row.sampleLeadIds ?? row.recordIds ?? []) as unknown[]).filter((id): id is string => typeof id === "string"))].slice(0, 50);
                    return ids.length ? listHref((records[0]?.recordType ?? (row.type === "stage_required_fields" ? "OPPORTUNITY" : "LEAD")) === "OPPORTUNITY" ? "/dashboard/opportunities" : "/dashboard/leads", [{ field: "id", operator: "in", value: ids }]) : undefined;
                },
                linkLabel: (row) => `Open records: ${row.problem}`,
            })],
            method: "Each check counts records you can open, as they are now. One record can appear in more than one check.",
            notes: typeof report.staleDefinition === "string" ? [report.staleDefinition] : [],
            empty: n(totals.totalLeads) === 0 && problems === 0,
        };
    },

    data_quality_history(report) {
        const rows: Row[] = list(report.rows).map((row) => ({ day: row.generatedAt, ...(row.totals ?? {}) }));
        const oldest = [...rows].reverse();
        const latest = rows[0] ?? {};
        return {
            figures: rows.length ? [figure("Leads", latest.totalLeads), figure("Duplicate leads", latest.duplicateLeads), figure("No recent change", latest.staleLeads), figure("Without an owner", latest.missingOwner), figure("Missing required fields", latest.missingRequiredFieldLeads)] : [],
            charts: lines("Records to fix, day by day", oldest, "day", [{ key: "duplicateLeads", label: "Duplicates" }, { key: "staleLeads", label: "No recent change" }, { key: "missingOwner", label: "Without an owner" }]),
            tables: [table("days", "By day", rows, [["day", "Day", "date"], ["totalLeads", "Leads", "count"], ["duplicateLeads", "Duplicate leads", "count"], ["staleLeads", "No recent change", "count"], ["missingRequiredFieldLeads", "Missing required fields", "count"], ["missingOwner", "Without an owner", "count"], ["missingEmail", "Without an email address", "count"], ["missingPhone", "Without a phone number", "count"], ["slaBreaches", "Overdue tasks", "count"]])],
            method: "One check runs each day for the whole workspace.",
        };
    },

    automation_performance(report) {
        const totals = report.totals ?? {};
        const rows: Row[] = list(report.rows).map((row) => ({ ...row, state: row.isActive ? "On" : "Off" }));
        return {
            figures: [figure("Automations", rows.length, "count", `${rows.filter((row) => row.isActive).length} on`), figure("Runs", totals.totalRuns), figure("Completed", totals.completed), figure("Failed", totals.failed), figure("Waiting", totals.waiting)],
            charts: bars("Runs by automation", rows, "automationName", [{ key: "completed", label: "Completed" }, { key: "failed", label: "Failed" }]),
            tables: [table("automations", "Automations", byLargest(rows, "totalRuns"), [["automationName", "Automation"], ["state", "Status"], ["totalRuns", "Runs", "count", "sum"], ["completed", "Completed", "count", "sum"], ["failed", "Failed", "count", "sum"], ["waiting", "Waiting", "count", "sum"], ["skipped", "Skipped", "count", "sum"], ["successRate", "Success rate", "rate"], ["avgDurationMinutes", "Average time", "minutes"]], { link: (row) => recordLink("/dashboard/automations-v2", row.automationId), linkLabel: (row) => `Open ${row.automationName}` })],
            method: "Success rate is completed runs out of completed and failed ones.",
        };
    },

    split_test_performance(report) {
        const totals = report.totals ?? {};
        const rows = list(report.rows);
        return {
            figures: [figure("Split tests", totals.totalSplitNodes), figure("People in tests", totals.totalExecutions)],
            charts: bars("Completed share by version", rows.map((row) => ({ ...row, name: `${row.automationName} · ${row.variant}` })), "name", [{ key: "completionRate", label: "Completed" }], "rate"),
            tables: [table("versions", "Versions", rows, [["automationName", "Automation"], ["variant", "Version"], ["executions", "People", "count", "sum"], ["percentOfTotal", "Share", "rate"], ["completed", "Completed", "count", "sum"], ["completionRate", "Completed share", "rate"]], { link: (row) => recordLink("/dashboard/automations-v2", row.automationId), linkLabel: (row) => `Open ${row.automationName}` })],
            method: "Completed share is runs that finished after taking that version.",
        };
    },

    distribution_fairness(report) {
        const totals = report.totals ?? {};
        const rows = byLargest(list(report.rows), "totalAssigned");
        return {
            figures: [figure("Records assigned", totals.totalAssignments), figure("People", totals.totalUsers), figure("Even share", totals.meanPerUser, "decimal", "Records per person"), ...(rows.length ? [figure("Most assigned", rows[0].userName, "text", `${formatReportValue(rows[0].totalAssigned, "count")} records`)] : [])],
            charts: bars("Records assigned by person", rows, "userName", [{ key: "totalAssigned", label: "Records" }]),
            tables: [table("people", "People", rows, [["userName", "Person"], ["totalAssigned", "Records", "count", "sum"], ["leadAssigned", "Leads", "count", "sum"], ["opportunityAssigned", "Opportunities", "count", "sum"], ["deviationFromMean", "Above or below even share", "signed"]], { link: (row) => ownerLeadsLink({}, row.userId) })],
            method: "Counts each time a record was assigned, so a record assigned twice counts twice.",
        };
    },

    form_drop_off(report) {
        const totals = report.totals ?? {};
        const rows = list(report.rows);
        const forms = new Set(rows.map((row) => row.formId ?? row.formName)).size;
        const labelled: Row[] = rows.map((row) => ({ ...row, step: forms > 1 ? `${row.formName} · ${row.tabLabel}` : row.tabLabel, position: n(row.tabIndex) + 1 }));
        return {
            figures: [figure("Forms", totals.totalForms), figure("Visits", totals.totalSessions), figure("Forms sent", totals.totalSubmissions, "count", "submissionsWithoutProgress" in totals ? `${formatReportValue(totals.submissionsWithProgress, "count")} with step tracking` : undefined)],
            charts: bars("Visits that reached each step", labelled, "step", [{ key: "sessions", label: "Visits" }], "count", { sort: false }),
            tables: [table("steps", "Steps", labelled, [["formName", "Form"], ["position", "Step", "count"], ["tabLabel", "Name"], ["sessions", "Visits", "count"], ["dropOffFromPrevious", "Left before this step", "count"], ["dropOffRate", "Left, share", "rate"]], { link: (row) => recordLink("/dashboard/forms", row.formId), linkLabel: (row) => `Open ${row.formName}` })],
            method: "Visits are counted from when tracking was added to the form, so forms sent can be higher than visits.",
            empty: rows.length === 0,
        };
    },
};

function mergeBy(rows: Row[], key: string, sums: string[]): Row[] {
    const merged = new Map<string, Row>();
    for (const row of rows) {
        const id = String(row[key] ?? "");
        const target = merged.get(id) ?? { [key]: row[key], ...Object.fromEntries(sums.map((name) => [name, 0])) };
        for (const name of sums) target[name] += n(row[name]);
        merged.set(id, target);
    }
    return [...merged.values()];
}

function mergeStages(rows: Row[], combine: (rows: Row[]) => Row): Row[] {
    const groups = new Map<string, Row[]>();
    for (const row of [...rows].sort((a, b) => n(a.order) - n(b.order))) groups.set(String(row.stageName ?? "No stage"), [...(groups.get(String(row.stageName ?? "No stage")) ?? []), row]);
    return [...groups.entries()].map(([stageName, group]) => ({ stageName, ...combine(group) }));
}

// ---------------------------------------------------------------------------------------------
// Email reports
// ---------------------------------------------------------------------------------------------
const EMAIL_COLUMNS: Record<string, string> = {
    total: "Emails", queued: "Waiting", accepted: "Sent", unknownAcceptance: "Not confirmed", failed: "Failed", blocked: "Not sent (do not email)", expired: "Too late to send", needsManualDecision: "Needs a decision",
    delivered: "Delivered", pending: "No result yet", hardBounced: "Bounced", softBounced: "Bounced for now", complained: "Marked as spam", rejected: "Refused",
    deliveryRatePct: "Delivery rate", bounceRatePct: "Bounce rate", complaintRatePct: "Spam rate", legacySent: "Sent by your own connector", legacyDeliveryRatePct: "Delivery rate, own connector",
    used: "Used", reserved: "Set aside", released: "Given back", granted: "Added", expired_credits: "Expired", adjusted: "Adjusted", availableNow: "Available now",
    active: "In force now", addedInPeriod: "Added", removedInPeriod: "Removed", group: "List",
};
const EMAIL_GROUPS: Record<string, [label: string, type: ReportValueType]> = {
    status: ["Status", "code"], category: ["Category", "code"], sender: ["Sender", "text"], domain: ["Domain", "text"], day: ["Day", "date"], route: ["Sent through", "text"], entryPoint: ["Sent from", "code"], reason: ["Reason", "code"],
};

function presentEmailReport(report: Row): Parts {
    const key = report.reportKey as keyof typeof EMAIL_REPORT_DATASETS;
    const dataset = EMAIL_REPORT_DATASETS[key];
    const all = list(report.rows);
    // The first row of these datasets is the total for the period.
    const hasTotal = all.length > 0 && (all[0].key === "__TOTAL__" || /in the period$/i.test(String(all[0].label ?? "")));
    const total = hasTotal ? all[0] : undefined;
    const rows = hasTotal ? all.slice(1) : all;
    const byDay = report.groupBy === "day" || (key === "email_credits" && rows.length > 0);
    const [groupLabel, groupType] = key === "email_suppressions" ? ["Reason", "text"] as const : byDay ? ["Day", "date"] as const : EMAIL_GROUPS[report.groupBy] ?? ["Group", "text"];
    const metric = (name: string) => EMAIL_COLUMNS[key === "email_credits" && name === "expired" ? "expired_credits" : name] ?? plainLabel(name);
    const typeOf = (name: string): ReportValueType => (/Pct$/.test(name) ? "percent" : name === "adjusted" ? "signed" : "count");
    const sample = rows[0] ?? total ?? {};
    // A column nobody has a value in (a route this workspace doesn't use) only widens the table.
    const metrics = Object.keys(sample).filter((name) => !["key", "label", "group"].includes(name) && all.some((row) => row[name] !== null && row[name] !== undefined && row[name] !== "N/A"));
    const present = (name: string) => total?.[name] ?? null;
    const figures = key === "email_messages" ? [figure("Emails", present("total")), figure("Sent", present("accepted")), figure("Waiting", present("queued")), figure("Failed", present("failed")), figure("Not sent (do not email)", present("blocked"))]
        : key === "email_delivery" ? [figure("Sent", present("accepted")), figure("Delivered", present("delivered"), "count", `${formatReportValue(present("deliveryRatePct"), "percent")} of sent`), figure("Bounced", present("hardBounced"), "count", `${formatReportValue(present("bounceRatePct"), "percent")} of sent`), figure("Marked as spam", present("complained"), "count", `${formatReportValue(present("complaintRatePct"), "percent")} of sent`)]
            : key === "email_credits" ? list(report.summary).slice(0, 5).map((item) => ({ label: String(item.label).replace(/\s*\(\d{4}-\d{2}\)$/, ""), value: formatReportValue(item.value, typeof item.value === "number" ? "count" : "text") }))
                : [figure("Addresses blocked now", rows.filter((row) => row.group !== "Do not Email" && row.group !== "Do not Email changes by source").reduce((sumOf, row) => sumOf + n(row.active === "N/A" ? 0 : row.active), 0)), figure("Leads marked Do not email", rows.find((row) => row.group === "Do not Email")?.active, "count")];
    const chartKeys: ReportSeries[] = key === "email_messages" ? [{ key: "total", label: "Emails" }] : key === "email_delivery" ? [{ key: "accepted", label: "Sent" }, { key: "delivered", label: "Delivered" }] : key === "email_credits" ? [{ key: "used", label: "Used" }] : [{ key: "active", label: "In force now" }];
    const title = key === "email_messages" ? "Emails" : key === "email_delivery" ? "Emails sent and delivered" : key === "email_credits" ? "Credits used" : "Addresses blocked now";
    const chartRows = rows.filter((row) => chartKeys.some((item) => row[item.key] !== "N/A"));
    return {
        figures,
        charts: byDay ? lines(title, rows, "label", chartKeys) : bars(`${title} by ${groupLabel.toLowerCase()}`, chartRows, "label", chartKeys, "count", { labelType: groupType }),
        tables: [table("rows", `By ${groupLabel.toLowerCase()}`, byDay ? [...rows].reverse() : rows, [
            ...(key === "email_suppressions" ? [["group", "List", "text"] as ColumnSpec] : []),
            ["label", groupLabel, groupType],
            ...metrics.map((name): ColumnSpec => [name, metric(name), typeOf(name)]),
        ], total ? { totals: Object.fromEntries(metrics.map((name) => [name, total[name]])) } : {})],
        method: key === "email_messages" ? "Emails count on the day they were created. Sent means the mail service accepted the email, not that it arrived."
            : key === "email_delivery" ? "Rates are out of emails sent. A dash means there is nothing to measure yet."
                : key === "email_credits" ? "One credit is set aside when an email is queued, and used when it is sent."
                    : "Blocked addresses are never emailed. The dates apply to the Added and Removed columns.",
        notes: (Array.isArray(report.notes) ? report.notes : []).map((note) => String(note).replace(/\bN\/A\b/g, "not measured")),
        definitions: Object.entries(report.definitions ?? dataset?.definitions ?? {}).filter(([name]) => metrics.includes(name)).map(([name, text]) => ({ label: metric(name), text: String(text).replace(/\s*\([A-Z_]+(?:, [A-Z_]+)*\)/g, "").replace(/^N\/A: /, "Not measured: ") })),
        empty: key === "email_messages" ? n(present("total")) === 0 : key === "email_delivery" ? n(present("accepted")) === 0 && n(present("legacySent")) === 0 : false,
    };
}

// ---------------------------------------------------------------------------------------------
// Anything else
// ---------------------------------------------------------------------------------------------
const HIDDEN_KEY = /(^id$|Ids?$|^key$|Key$|^reportKey$|^generatedAt$|^tenant)/;

function guessType(key: string, values: unknown[]): ReportValueType {
    const present = values.filter((value) => value !== null && value !== undefined && value !== "");
    if (present.some((value) => typeof value === "boolean")) return "yesno";
    if (present.length && present.every((value) => typeof value === "number")) {
        if (/pct$|percent/i.test(key)) return "percent";
        if (/rate$|share$|ratio$/i.test(key)) return present.every((value) => Math.abs(value as number) <= 1) ? "rate" : "percent";
        if (/minutes/i.test(key)) return "minutes";
        if (/seconds/i.test(key)) return "seconds";
        if (/days/i.test(key)) return "days";
        if (/value$|amount|revenue|spend|commission|cost|payout$|invoiced?$/i.test(key)) return "money";
        return "count";
    }
    if (/(At|Date|Start|End)$/.test(key) || present.some((value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value))) return "date";
    return /status|type|channel|module|direction|provider|bucket/i.test(key) ? "code" : "text";
}

export function fallbackTable(key: string, title: string, rows: Row[]): ReportTable {
    const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((name) => !HIDDEN_KEY.test(name) && !rows.some((row) => row[name] !== null && typeof row[name] === "object"));
    return table(key, title, rows, keys.map((name): ColumnSpec => {
        const type = guessType(name, rows.map((row) => row[name]));
        return [name, plainLabel(name), type, type === "count" || type === "money" ? "sum" : undefined];
    }));
}

function presentUnknown(report: Row): Parts {
    const totals = report.totals && typeof report.totals === "object" && !Array.isArray(report.totals) ? (report.totals as Row) : {};
    const tables = Object.entries(report).filter(([key, value]) => Array.isArray(value) && list(value).length && key !== "definitions").map(([key, value]) => fallbackTable(key, key === "rows" ? "Details" : plainLabel(key.replace(/^by(?=[A-Z])/, "")), list(value)));
    const figures = Object.entries(totals).filter(([key, value]) => !HIDDEN_KEY.test(key) && (typeof value === "number" || value === null)).slice(0, 5).map(([key, value]) => figure(plainLabel(key), value, guessType(key, [value])));
    const first = tables[0];
    const label = first?.columns.find((column) => column.type === "text" || column.type === "date");
    const measure = first?.columns.find((column) => column.type === "count" || column.type === "money");
    return {
        figures,
        charts: first && label && measure ? (label.type === "date" ? lines : bars)(measure.label, first.rows.map((row) => row.cells), label.key, [{ key: measure.key, label: measure.label }], measure.type) : [],
        tables,
        method: "Counts only the records you can open.",
    };
}

// What the server says about the dates it used, when that isn't simply the chosen dates.
function periodNotes(report: Row): string[] {
    const period = report.period;
    if (!period || typeof period !== "object") return [];
    if (typeof period.note === "string" && period.note.trim()) return [period.note.trim()];
    return period.basis === "ALL_TIME" ? ["Covers all dates, whatever dates are chosen elsewhere."] : [];
}

export function presentReport(reportKey: string, payload: unknown, context: ReportContext = {}): ReportView {
    // An endpoint that answers with a bare list is a report with only rows.
    const report: Row = Array.isArray(payload) ? { rows: payload } : payload && typeof payload === "object" ? (payload as Row) : {};
    const present = isCallReportKey(reportKey) ? CALL_PRESENTATIONS[reportKey] : isMoreReportKey(reportKey) ? MORE_PRESENTATIONS[reportKey] : isWhatsAppReportKey(reportKey) ? WHATSAPP_PRESENTATIONS[reportKey] : isEmailReportKey(reportKey) ? presentEmailReport : Object.hasOwn(REPORTS, reportKey) ? REPORTS[reportKey] : presentUnknown;
    const parts = present({ ...report, reportKey }, context);
    const tables = (parts.tables ?? []).filter((item) => item.rows.length > 0);
    return {
        figures: parts.figures ?? [],
        charts: parts.charts ?? [],
        tables,
        method: parts.method,
        notes: [...periodNotes(report), ...(parts.notes ?? [])],
        definitions: parts.definitions ?? [],
        empty: parts.empty ?? tables.length === 0,
    };
}

/** The keys with their own presentation (the rest use the fallback). */
export const PRESENTED_REPORTS: readonly string[] = [...Object.keys(REPORTS), ...CALL_REPORT_KEYS, ...MORE_REPORT_KEYS, ...WHATSAPP_REPORT_KEYS];

export { formatReportDay };
