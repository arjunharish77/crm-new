import { CALL_REPORT_KEYS, isCallReportKey } from "@/lib/call-report-keys";
import { MORE_REPORT_KEYS } from "@/lib/more-report-keys";
import { canOpenInbuiltReport, inbuiltReportOption } from "@/lib/report-catalog";
import { isEmailReportKey } from "@/lib/communication-reports/datasets";
import type { ExportCut } from "@/lib/export-labels";
import { formatReportValue, NUMERIC_TYPES, type ReportValueType } from "@/lib/report-format";
import { presentReport, type ReportTable } from "@/lib/report-presentation";
import { getEmailReportForTenant } from "@/lib/server/comm-email-reports";
import type { TenantUser } from "@/lib/server/crm";
import { formatTenantDate, formatTenantDateTime } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import * as inbuilt from "@/lib/server/inbuilt-reports";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { parseReportFilters, type ReportFilters } from "@/lib/server/report-scope";
import { assertReportAccess, REPORT_ACCESS_DENIED, REPORT_ACCESS_MESSAGE } from "@/lib/server/reports/access";
import { getCallRecordsForFile, getCallReportForFile } from "@/lib/server/reports/calls";
import { printedCell } from "@/lib/server/widget-print";
import { WHATSAPP_REPORT_KEYS } from "@/lib/whatsapp/reports";

// Files made from the built-in reports. A file holds the same tables as the report's screen
// (lib/report-presentation.ts): the same rows, column names and choices, with numbers left as
// numbers. To add a report: one line in LOADERS below. Its tables and column names come from its
// entry in report-presentation.ts, or from its rows when it has none.

/** The screen's own address parameters: from, to, owner, team and the report's extra choices. */
type Loader = (user: TenantUser, filters: ReportFilters, params: URLSearchParams) => Promise<unknown>;

const CREDIT_RULES = ["FIRST_TOUCH", "LAST_TOUCH", "LINEAR", "U_SHAPED", "W_SHAPED", "TIME_DECAY", "CAMPAIGN_SOURCE_OVERRIDE"] as const;
const SEGMENTS = ["SOURCE", "OWNER", "OPPORTUNITY_TYPE", "PARTNER"] as const;
const COMPARISONS = ["THIS_MONTH_VS_LAST", "THIS_WEEK_VS_LAST", "THIS_QUARTER_VS_LAST"] as const;
const COHORT_GROUPS = ["CREATED_DATE", "SOURCE", "CAMPAIGN", "SCORE_BAND", "OWNER", "SALES_GROUP", "TEAM"] as const;

function pick<T extends string>(params: URLSearchParams, name: string, allowed: readonly T[], fallback: T): T {
  const value = params.get(name)?.trim() ?? "";
  return allowed.find((item) => item.toLowerCase() === value.toLowerCase()) ?? fallback;
}

const LOADERS: Record<string, Loader> = {
  funnel_conversion_by_stage: (user, filters, params) => inbuilt.getFunnelByStageReportForTenant(user, filters, params.get("opportunityType")?.trim() || null),
  funnel_conversion_by_source_campaign: (user, filters) => inbuilt.getFunnelBySourceCampaignReportForTenant(user, filters),
  funnel_explorer: (user, filters, params) => inbuilt.getFunnelExplorerForTenant(user, pick(params, "segment", SEGMENTS, "SOURCE"), filters),
  cohort_funnel_progression: (user, filters, params) => inbuilt.getCohortReportForTenant(user, pick<"month" | "week">(params, "grain", ["month", "week"], "month"), pick(params, "dimension", COHORT_GROUPS, "CREATED_DATE"), filters),
  period_comparison: (user, filters, params) => inbuilt.getPeriodComparisonReportForTenant(user, pick(params, "preset", COMPARISONS, "THIS_MONTH_VS_LAST"), filters),
  rep_performance: (user, filters) => inbuilt.getRepPerformanceReportForTenant(user, filters),
  sla_response_breaches: (user, filters) => inbuilt.getSlaResponseBreachReportForTenant(user, undefined, filters),
  task_sla_performance: (user, filters) => inbuilt.getTaskSlaPerformanceReportForTenant(user, filters),
  reassignment_impact: (user, filters) => inbuilt.getReassignmentImpactReportForTenant(user, undefined, filters),
  distribution_fairness: (user, filters) => inbuilt.getDistributionFairnessReportForTenant(user, filters),
  next_best_action_performance: (user, filters) => inbuilt.getNextBestActionPerformanceReportForTenant(user, filters),
  activity_call_volume_trends: (user, filters, params) => inbuilt.getActivityCallVolumeTrendReportForTenant(user, pick<"day" | "week" | "month">(params, "grain", ["day", "week", "month"], "day"), null, null, filters),
  telephony_call_performance: (user, filters) => inbuilt.getTelephonyCallPerformanceReportForTenant(user, filters),
  voice_bot_performance: async (user, filters) => {
    const { voiceBotPerformanceReport } = await import("@/lib/server/voice-bot-stats");
    await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
    await assertReportExportAccess(user, "voice_bot_performance");
    return voiceBotPerformanceReport(user, filters);
  },
  case_analytics: (user, filters) => inbuilt.getCaseAnalyticsReportForTenant(user, filters),
  // Numbers only: the people have a file of their own, with its own rules (Submissions).
  portal_results: async (user, _filters, params) => (await import("@/lib/server/portals/results")).getPortalResultsReport(user, params, { people: false }),
  internal_tickets: async (user, filters, params) => (await import("@/lib/server/internal-tickets/report")).getInternalTicketsReport(user, filters, params.get("categoryId")?.trim() || null),
  lead_source_roi: (user, filters) => inbuilt.getLeadSourceRoiReportForTenant(user, filters),
  campaign_roi: (user, filters) => inbuilt.getCampaignRoiReportForTenant(user, filters),
  journey_performance: (user, filters) => inbuilt.getJourneyPerformanceReportForTenant(user, filters),
  marketing_attribution_summary: (user, filters, params) => inbuilt.getMarketingAttributionSummaryReportForTenant(user, pick(params, "model", CREDIT_RULES, "FIRST_TOUCH"), undefined, filters),
  attribution_explorer: (user, filters, params) => inbuilt.getAttributionExplorerReportForTenant(user, pick(params, "model", CREDIT_RULES, "LINEAR"), undefined, filters),
  form_drop_off: (user, filters) => inbuilt.getFormDropOffReportForTenant(user, filters),
  sender_reputation: (user, filters) => inbuilt.getSenderReputationReportForTenant(user, 30, filters),
  commission_payout_summary: async (user, filters) => {
    await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    return inbuilt.getCommissionPayoutSummaryReportForTenant(user, filters);
  },
  executive_scorecard: (user, filters) => inbuilt.getExecutiveScorecardReportForTenant(user, filters),
  anomaly_detection: (user, filters) => inbuilt.getAnomalyDetectionReportForTenant(user, filters),
  forecast: (user, filters) => inbuilt.getForecastReportForTenant(user, filters),
  data_quality: (user, filters) => inbuilt.getDataQualityReportForTenant(user, 30, filters),
  data_quality_history: async (user) => ({ rows: await inbuilt.listDataQualityScorecardHistoryForTenant(user, 90) }),
  automation_performance: (user, filters) => inbuilt.getAutomationPerformanceReportForTenant(user, filters),
  split_test_performance: (user, filters) => inbuilt.getSplitTestPerformanceReportForTenant(user, filters),
  // They read their own filters too (direction, outcome, source, type); a log brings every record.
  ...Object.fromEntries(CALL_REPORT_KEYS.map((key): [string, Loader] => [key, (user, _filters, params) => getCallReportForFile(user, key, params)])),
  ...Object.fromEntries(MORE_REPORT_KEYS.map((key): [string, Loader] => [key, async (user, filters) => (await import("@/lib/server/reports/more")).getMoreReportForTenant(user, key, filters)])),
  // WhatsApp reads its own filters too (our number, account, template, source).
  ...Object.fromEntries(WHATSAPP_REPORT_KEYS.map((key): [string, Loader] => [key, async (user, _filters, params) => {
    const [{ getWhatsAppReportForTenant }, { parseWhatsAppFilters }] = await Promise.all([import("@/lib/server/whatsapp/reports"), import("@/lib/server/whatsapp/report-scope")]);
    return getWhatsAppReportForTenant(user as never, key, parseWhatsAppFilters(params, user.id));
  }])),
};

/** The reports that can be written to a file (the email reports as well, by their own keys). */
export const EXPORTABLE_REPORTS: readonly string[] = Object.keys(LOADERS);

const isCampaignDataset = (key: string) => key.startsWith("comm_campaign_");

export const isExportableReport = (key: string) => Object.hasOwn(LOADERS, key) || isEmailReportKey(key) || isCampaignDataset(key);

// Asked before anything is queued, so a refused report is a 403 and not an export that fails later.
// Each report checks again when the file is built.
export async function assertReportExportAccess(user: TenantUser, reportKey: string) {
  // Campaign analytics datasets have their own rule, checked where they are read.
  if (isCampaignDataset(reportKey)) return;
  if (isEmailReportKey(reportKey)) {
    if (!canOpenInbuiltReport(user, reportKey)) throw new AccessDeniedError(REPORT_ACCESS_MESSAGE, REPORT_ACCESS_DENIED);
    return;
  }
  assertReportAccess(user, reportKey);
  if (reportKey === "voice_bot_performance") {
    const { requireVoiceBotAccess } = await import("@/lib/server/voice-bot-access");
    try {
      await requireVoiceBotAccess(user as any, "view");
    } catch (error) {
      if (error instanceof Error && error.message === "FORBIDDEN") throw new AccessDeniedError(REPORT_ACCESS_MESSAGE, REPORT_ACCESS_DENIED);
      throw error;
    }
  }
}

// What the screen sent with the export. Unknown names are harmless: each report reads only its own.
export function reportExportParams(value: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (!value || typeof value !== "object" || Array.isArray(value)) return params;
  for (const [key, item] of Object.entries(value)) if (typeof item === "string" && item && item.length <= 200) params.set(key, item);
  return params;
}

export type ReportSheet = { title: string; rows: Record<string, unknown>[] };

const UNITS: Partial<Record<ReportValueType, string>> = { rate: "%", percent: "%", change: "%", minutes: "minutes", seconds: "seconds", days: "days" };
const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

// "data": numbers stay numbers and the unit is in the column's name, for a spreadsheet.
// "words": each value as the screen writes it, for a PDF.
export function reportSheet(table: ReportTable, timeZone: string, mode: "data" | "words"): ReportSheet {
  const used = new Map<string, number>();
  const columns = table.columns.map((column) => {
    // Rows with a unit of their own (a table of different measures) can't share one in the heading.
    const mixed = table.rows.some((row) => row.types?.[column.key] && row.types[column.key] !== column.type);
    const unit = mode === "data" && !mixed ? UNITS[column.type] : undefined;
    const label = unit && !column.label.includes(unit) ? `${column.label} (${unit})` : column.label;
    const seen = (used.get(label) ?? 0) + 1;
    used.set(label, seen);
    return { ...column, mixed, heading: seen > 1 ? `${label} (${seen})` : label };
  });
  const cell = (value: unknown, type: ReportValueType, mixed: boolean) => {
    if (mode === "words") return printedCell(value, type, timeZone);
    if (value === null || value === undefined || value === "") return null;
    if (value === "N/A") return "Not measured";
    const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
    if (NUMERIC_TYPES.has(type) && Number.isFinite(number) && !(mixed && UNITS[type])) return type === "rate" ? round(number * 100, 1) : round(number, 2);
    if (type === "datetime" && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return formatTenantDateTime(value, timeZone) || null;
    if (type === "date" && value instanceof Date) return formatTenantDate(value, timeZone);
    const text = printedCell(value, type, timeZone);
    return text === "—" ? null : text;
  };
  return {
    title: table.title,
    rows: table.rows.map((row) => Object.fromEntries(columns.map((column) => [column.heading, cell(row.cells[column.key], row.types?.[column.key] ?? column.type, column.mixed)]))),
  };
}

/** The report's tables as the person set it up, ready to write to a file. */
export async function reportExportSheets(user: TenantUser, reportKey: string, chosen: unknown, timeZone: string, mode: "data" | "words"): Promise<{ title: string; sheets: ReportSheet[]; cut?: ExportCut | null }> {
  const params = reportExportParams(chosen);
  if (isCampaignDataset(reportKey)) {
    const { analyticsDatasetExportRows, DATASETS } = await import("@/lib/server/comm-analytics-datasets");
    const own = Object.fromEntries(["from", "to", "campaignId", "runId", "windowDays"].map((name) => [name, params.get(name) ?? ""]).filter(([, value]) => /^[A-Za-z0-9_-]{1,64}$/.test(value)));
    const title = (DATASETS as Record<string, { label: string }>)[reportKey]?.label ?? "Email campaigns";
    return { title, sheets: [{ title, rows: await analyticsDatasetExportRows(user as any, reportKey, own) }] };
  }
  // The records opened from a figure (the drill-down), on their own.
  if (params.get("records") === "1" && isCallReportKey(reportKey)) {
    const { title, columns, rows, cut } = await getCallRecordsForFile(user as any, reportKey, params);
    return { title, sheets: [reportSheet({ key: "records", title, columns, rows }, timeZone, mode)], cut };
  }
  let report: unknown;
  if (isEmailReportKey(reportKey)) {
    report = await getEmailReportForTenant(user as any, reportKey, new URLSearchParams([...params].filter(([name]) => ["from", "to", "groupBy"].includes(name))));
  } else {
    if (!Object.hasOwn(LOADERS, reportKey)) throw new Error("INVALID_INBUILT_REPORT");
    report = await LOADERS[reportKey](user, parseReportFilters(params, user.id), params);
  }
  const view = presentReport(reportKey, report);
  const sheets = view.tables.map((table) => reportSheet(table, timeZone, mode));
  // A report that is only headline figures still gives a file with those figures.
  if (!sheets.length && !view.empty && view.figures.length) sheets.push({ title: "Summary", rows: view.figures.map((figure) => ({ Measure: figure.label, Value: formatReportValue(figure.value) })) });
  // A log's own records stop at what one file holds; the file then says so.
  const cut = ((report as { records?: { cut?: ExportCut | null } } | null)?.records?.cut) ?? null;
  return { title: inbuiltReportOption(reportKey)?.label ?? "Report", sheets, cut };
}
