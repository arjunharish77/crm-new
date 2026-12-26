import { appBaseUrlString } from "@/lib/app-url";
import { CALL_LIST_SHOWS, CALL_REPORT_KEYS, callReportDefinition, isCallReportKey } from "@/lib/call-report-keys";
import { EMAIL_REPORT_DATASETS, EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";
import { MORE_REPORT_KEYS, type MoreReportKey } from "@/lib/more-report-keys";
import { inbuiltReportOption, INBUILT_REPORT_OPTIONS, reportStatus } from "@/lib/report-catalog";
import { datasetStatus } from "@/lib/report-datasets";
import { REPORT_FILTER_SUPPORT } from "@/lib/report-filter-support";
import { NUMERIC_TYPES } from "@/lib/report-format";
import { presentReport, type ReportTable } from "@/lib/report-presentation";
import { EmailReportError, getEmailReportForTenant } from "@/lib/server/comm-email-reports";
import { formatTenantDate, getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import * as inbuilt from "@/lib/server/inbuilt-reports";
import type { McpCaller } from "@/lib/server/mcp/access";
import { answerTable, tableRoom, type AnswerColumn, type TableRoom } from "@/lib/server/mcp/table-answer";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { reportSheet } from "@/lib/server/report-export";
import type { ReportFilters } from "@/lib/server/report-scope";
import { ReportTooLargeError } from "@/lib/server/report-too-large";
import { assertReportAccess } from "@/lib/server/reports/access";
import { getCallReportForTenant, listCallReportRecords } from "@/lib/server/reports/calls";
import { NO_CALL_FILTERS } from "@/lib/server/reports/calls/query";
import { getMoreReportForTenant } from "@/lib/server/reports/more";
import { requireVoiceBotAccess } from "@/lib/server/voice-bot-access";
import { voiceBotPerformanceReport } from "@/lib/server/voice-bot-stats";
import { NO_WHATSAPP_FILTERS } from "@/lib/server/whatsapp/report-scope";
import { getWhatsAppReportForTenant } from "@/lib/server/whatsapp/reports";
import { WHATSAPP_REPORT_KEYS } from "@/lib/whatsapp/reports";
import { ToolError } from "@/mcp/types";

// The inbuilt reports for AI apps: from the catalogue's key to the report's own function, and from its
// answer to plain tables. The tables are the ones the report's screen and files show
// (lib/report-presentation.ts), so an AI app reads the same figures under the same names.
// To add a report: one line in MCP_REPORTS (tests/mcp-reports-map.test.ts fails until it is there or in
// LEFT_OUT_REPORTS).

type User = any;
type Row = Record<string, any>;
export type ReportAsk = { choice?: string; every?: "day" | "week" | "month" };
type McpReport = {
  run(user: User, filters: ReportFilters, ask: ReportAsk): Promise<unknown>;
  /** The report's own choice, first one the default. `values` null: an id, or left out. */
  choice?: { what: string; values: readonly string[] | null };
  every?: ReadonlyArray<"day" | "week" | "month">;
  /** Tables whose rows are single records, by table key: which records they are. */
  records?: Readonly<Record<string, string>>;
};

const CREDIT = ["FIRST_TOUCH", "LAST_TOUCH", "LINEAR", "U_SHAPED", "W_SHAPED", "TIME_DECAY", "CAMPAIGN_SOURCE_OVERRIDE"] as const;
const CREDIT_LINEAR = ["LINEAR", ...CREDIT.filter((rule) => rule !== "LINEAR")] as const;
const SEGMENTS = ["SOURCE", "OWNER", "OPPORTUNITY_TYPE"] as const;
const PRESETS = ["THIS_MONTH_VS_LAST", "THIS_WEEK_VS_LAST", "THIS_QUARTER_VS_LAST"] as const;
const COHORTS = ["CREATED_DATE", "SOURCE", "CAMPAIGN", "OWNER", "SALES_GROUP", "TEAM"] as const;

const MORE_RECORDS: Partial<Record<MoreReportKey, Record<string, string>>> = {
  task_productivity: { overdue: "task" },
  admissions_funnel: { waiting: "opportunity" },
  campaign_influence: { records: "opportunity" },
};

/** Not offered to AI apps, and why. */
export const LEFT_OUT_REPORTS: Readonly<Record<string, string>> = {
  partner_performance: "Partners are not in the first version.",
  commission_payout_summary: "Commission and payouts are never given to AI apps.",
  payout_disputes: "Commission and payouts are never given to AI apps.",
};

export const MCP_REPORTS: Readonly<Record<string, McpReport>> = {
  funnel_conversion_by_stage: { run: (user, filters, ask) => inbuilt.getFunnelByStageReportForTenant(user, filters, ask.choice ?? null), choice: { what: "an opportunity type's id, from list_opportunity_types", values: null } },
  funnel_conversion_by_source_campaign: { run: (user, filters) => inbuilt.getFunnelBySourceCampaignReportForTenant(user, filters) },
  funnel_explorer: { run: (user, filters, ask) => inbuilt.getFunnelExplorerForTenant(user, ask.choice as (typeof SEGMENTS)[number], filters), choice: { what: "how to group", values: SEGMENTS } },
  cohort_funnel_progression: { run: (user, filters, ask) => inbuilt.getCohortReportForTenant(user, ask.every as "month" | "week", ask.choice as (typeof COHORTS)[number], filters), choice: { what: "how to group the leads", values: COHORTS }, every: ["month", "week"] },
  period_comparison: { run: (user, filters, ask) => inbuilt.getPeriodComparisonReportForTenant(user, ask.choice as (typeof PRESETS)[number], filters), choice: { what: "the two periods", values: PRESETS } },
  rep_performance: { run: (user, filters) => inbuilt.getRepPerformanceReportForTenant(user, filters) },
  sla_response_breaches: { run: (user, filters) => inbuilt.getSlaResponseBreachReportForTenant(user, undefined, filters) },
  task_sla_performance: { run: (user, filters) => inbuilt.getTaskSlaPerformanceReportForTenant(user, filters) },
  reassignment_impact: { run: (user, filters) => inbuilt.getReassignmentImpactReportForTenant(user, undefined, filters) },
  distribution_fairness: { run: (user, filters) => inbuilt.getDistributionFairnessReportForTenant(user, filters) },
  next_best_action_performance: { run: (user, filters) => inbuilt.getNextBestActionPerformanceReportForTenant(user, filters) },
  activity_call_volume_trends: { run: (user, filters, ask) => inbuilt.getActivityCallVolumeTrendReportForTenant(user, ask.every ?? "day", null, null, filters), every: ["day", "week", "month"] },
  telephony_call_performance: { run: (user, filters) => inbuilt.getTelephonyCallPerformanceReportForTenant(user, filters) },
  voice_bot_performance: {
    async run(user, filters) {
      await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
      assertReportAccess(user, "voice_bot_performance");
      await requireVoiceBotAccess(user, "view");
      return voiceBotPerformanceReport(user, filters);
    },
  },
  case_analytics: { run: (user, filters) => inbuilt.getCaseAnalyticsReportForTenant(user, filters), records: { ratings: "case" } },
  lead_source_roi: { run: (user, filters) => inbuilt.getLeadSourceRoiReportForTenant(user, filters) },
  campaign_roi: { run: (user, filters) => inbuilt.getCampaignRoiReportForTenant(user, filters) },
  journey_performance: { run: (user, filters) => inbuilt.getJourneyPerformanceReportForTenant(user, filters) },
  marketing_attribution_summary: { run: (user, filters, ask) => inbuilt.getMarketingAttributionSummaryReportForTenant(user, ask.choice as (typeof CREDIT)[number], undefined, filters), choice: { what: "how credit is shared between touches", values: CREDIT } },
  attribution_explorer: { run: (user, filters, ask) => inbuilt.getAttributionExplorerReportForTenant(user, ask.choice as (typeof CREDIT)[number], undefined, filters), choice: { what: "how credit is shared between touches", values: CREDIT_LINEAR }, records: { paths: "lead" } },
  form_drop_off: { run: (user, filters) => inbuilt.getFormDropOffReportForTenant(user, filters) },
  sender_reputation: { run: (user, filters) => inbuilt.getSenderReputationReportForTenant(user, 30, filters) },
  executive_scorecard: { run: (user, filters) => inbuilt.getExecutiveScorecardReportForTenant(user, filters) },
  anomaly_detection: { run: (user, filters) => inbuilt.getAnomalyDetectionReportForTenant(user, filters) },
  forecast: { run: (user, filters) => inbuilt.getForecastReportForTenant(user, filters) },
  data_quality: { run: (user, filters) => inbuilt.getDataQualityReportForTenant(user, 30, filters) },
  data_quality_history: { run: async (user) => ({ rows: await inbuilt.listDataQualityScorecardHistoryForTenant(user, 90) }) },
  automation_performance: { run: (user, filters) => inbuilt.getAutomationPerformanceReportForTenant(user, filters) },
  split_test_performance: { run: (user, filters) => inbuilt.getSplitTestPerformanceReportForTenant(user, filters) },
  ...Object.fromEntries(CALL_REPORT_KEYS.map((key): [string, McpReport] => [key, { run: (user, filters) => getCallReportForTenant(user, key, { ...NO_CALL_FILTERS, ...filters }) }])),
  ...Object.fromEntries(MORE_REPORT_KEYS.filter((key) => !Object.hasOwn(LEFT_OUT_REPORTS, key)).map((key): [string, McpReport] => [key, { run: (user, filters) => getMoreReportForTenant(user, key, filters), records: MORE_RECORDS[key] }])),
  ...Object.fromEntries(WHATSAPP_REPORT_KEYS.map((key): [string, McpReport] => [key, { run: (user, filters) => getWhatsAppReportForTenant(user, key, { ...NO_WHATSAPP_FILTERS, ...filters }) }])),
  ...Object.fromEntries(EMAIL_REPORT_KEYS.map((key): [string, McpReport] => {
    const dimensions = EMAIL_REPORT_DATASETS[key].dimensions as readonly string[] | undefined;
    return [key, {
      run: (user, filters, ask) => getEmailReportForTenant(user, key, new URLSearchParams(Object.entries({ from: filters.from, to: filters.to, groupBy: ask.choice }).filter((entry): entry is [string, string] => !!entry[1]))),
      ...(dimensions?.length ? { choice: { what: "how to group", values: dimensions } } : {}),
    }];
  })),
};

// Words of the catalogue and of a report's screen that name partners or payouts, for reports that are
// offered without them.
const OWN_DESCRIPTION: Record<string, string> = {
  attribution_explorer: "The touches each converted record had, with credit by source and journey.",
  executive_scorecard: "The main figures from sales, calls, cases and marketing in one answer.",
  forecast: "Where the last 30 days suggest tasks, late follow-ups and campaigns are heading.",
};

/** Partner, commission and payout figures taken out of the reports that hold them next to others. */
export function withoutPartnerFigures(key: string, payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const report = payload as Row;
  const rows = (value: unknown): Row[] => (Array.isArray(value) ? value : []);
  if (key === "executive_scorecard") return { ...report, sections: rows(report.sections).filter((section) => section.key !== "partner_performance" && section.key !== "payout_exposure") };
  if (key === "anomaly_detection") return { ...report, domains: rows(report.domains).filter((domain) => domain.domain !== "PAYOUT_AMOUNT") };
  if (key === "forecast") return { ...report, domains: rows(report.domains).filter((domain) => domain.domain !== "PARTNER_PAYOUT_PROJECTION") };
  if (key === "attribution_explorer") return { ...report, byPartner: [], touchPaths: rows(report.touchPaths).map((path) => ({ ...path, partner: null })) };
  return report;
}

// Reports made of one field. They have no place for someone from whom that field is hidden: with a filter
// on one person or day, the totals would say it.
const MADE_OF: Record<string, ["leads" | "opportunities", string]> = {
  funnel_conversion_by_stage: ["opportunities", "stageId"], funnel_explorer: ["opportunities", "stageId"], cohort_funnel_progression: ["opportunities", "stageId"],
  lead_coverage: ["leads", "status"],
};
export const isReportOfHiddenField = (user: User, key: string) => Object.hasOwn(MADE_OF, key) && isFieldHidden(user, ...MADE_OF[key]);
const STAGE_COLUMN = /^stage(?:Name)?$/;

const isOffered = (user: User, key: string) => Object.hasOwn(MCP_REPORTS, key) && reportStatus(user, key) === "open" && !isReportOfHiddenField(user, key);

/** The inbuilt reports this account can open, with what each one accepts. */
export function reportMenu(user: User) {
  return INBUILT_REPORT_OPTIONS.filter((option) => isOffered(user, option.value)).map((option) => {
    const { choice, every } = MCP_REPORTS[option.value];
    const support = REPORT_FILTER_SUPPORT[option.value] ?? { dates: true, owner: true };
    return {
      report: option.value, name: option.label, group: option.category, about: OWN_DESCRIPTION[option.value] ?? option.description,
      filters: [...(support.dates ? ["from", "to"] : []), ...(support.owner ? ["owner", "team"] : [])],
      ...(choice ? { choice: choice.values ? `${choice.what}: ${choice.values.join(", ")}` : choice.what } : {}),
      ...(every ? { every: every.join(", ") } : {}),
      ...(isCallReportKey(option.value) && datasetStatus(user, "lead") === "open" ? { hasRecords: true } : {}),
    };
  });
}

function askOf(report: McpReport, ask: ReportAsk): ReportAsk {
  const result: ReportAsk = {};
  if (ask.choice !== undefined && !report.choice) throw new ToolError("This report has no choice. list_reports shows what each report accepts.");
  if (ask.every !== undefined && !report.every) throw new ToolError("This report can't be split by day, week or month.");
  if (report.choice) {
    const values = report.choice.values;
    if (ask.choice !== undefined && values && !values.includes(ask.choice)) throw new ToolError(`For this report, choice is ${report.choice.what}: ${values.join(", ")}.`);
    result.choice = ask.choice ?? values?.[0];
  }
  if (report.every) {
    if (ask.every && !report.every.includes(ask.every)) throw new ToolError(`For this report, every is ${report.every.join(" or ")}.`);
    result.every = ask.every ?? report.every[0];
  }
  return result;
}

/** A refusal or a report that takes too long, in words; everything else goes on as it is. */
export function reportRefusal(error: unknown): unknown {
  if (error instanceof ReportTooLargeError) return new ToolError(error.message);
  if (error instanceof EmailReportError || (error instanceof AccessDeniedError) || (error instanceof Error && error.message === "FORBIDDEN")) return new Error("REPORT_NOT_FOUND");
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "57014" || (error instanceof Error && /^(REPORT_QUERY|WIDGET)_TIMEOUT$/.test(error.message))) return new ToolError("This took too long, so it was stopped. Try a shorter period, one person or one team.");
  return error;
}

export function tableAnswer(caller: McpCaller, table: ReportTable, timeZone: string, room: TableRoom, isRecords: boolean) {
  const sheet = reportSheet(table, timeZone, "data");
  // reportSheet keeps the columns' order in each row; the headings carry the units.
  const headings = Object.keys(sheet.rows[0] ?? {});
  const columns: AnswerColumn[] = table.columns.map((column, index) => ({ label: headings[index] ?? column.label, names: [column.key, column.label], isFigure: NUMERIC_TYPES.has(column.type) }));
  const rows = sheet.rows.map((row) => headings.map((heading) => row[heading]));
  if (isRecords) {
    const base = appBaseUrlString();
    columns.push({ label: "Link" });
    rows.forEach((row, index) => row.push(table.rows[index].href?.startsWith("/dashboard/") ? `${base}${table.rows[index].href}` : null));
  }
  return { title: table.title, ...answerTable(caller, columns, rows, room, isRecords ? 50 : undefined) };
}

export type RunReportInput = { report: string; from?: string; to?: string; owner?: string; team?: string; choice?: string; every?: ReportAsk["every"]; records?: string; page: number };

const LOGS = new Set(["call_log", "disposition_log"]);

export async function runInbuiltReport(caller: McpCaller, reader: McpCaller["user"], input: RunReportInput) {
  const user = reader as User;
  const { report: key } = input;
  if (Object.hasOwn(LEFT_OUT_REPORTS, key)) throw new ToolError("Partner, commission and payout reports aren't available to AI apps.");
  if (!isOffered(user, key)) throw new Error("REPORT_NOT_FOUND");
  if (input.from && input.to && input.from > input.to) throw new ToolError("from must not be after to.");
  const entry = MCP_REPORTS[key];
  const ask = askOf(entry, input);
  const filters: ReportFilters = { from: input.from ?? null, to: input.to ?? null, ownerIds: input.owner ? [input.owner === "me" ? reader.id : input.owner] : null, teamId: input.team ?? null };

  const isCalls = isCallReportKey(key);
  const lists = isCalls ? callReportDefinition(key).lists : [];
  const leadsOpen = datasetStatus(user, "lead") === "open";
  const shows = lists.flatMap((list) => Object.keys(CALL_LIST_SHOWS[list].shows).map((show) => `${list}:${show}`));
  if (input.records !== undefined && !isCalls) throw new ToolError("Only the call and disposition reports list their records. For others use search_leads and the like.");
  if (input.records !== undefined && !shows.includes(input.records)) throw new ToolError(`For this report, records is one of: ${shows.join(", ")}.`);
  if (input.records !== undefined && !leadsOpen) throw new ToolError("This account can't open leads, so it can't list the records behind this report.");
  const records = input.records ?? (LOGS.has(key) && leadsOpen ? `${lists[0]}:all` : undefined);

  let payload: Row;
  let log: Awaited<ReturnType<typeof listCallReportRecords>> | null = null;
  try {
    payload = withoutPartnerFigures(key, await entry.run(user, filters, ask)) as Row;
    if (records && isCalls) {
      const [list, show] = records.split(":");
      log = await listCallReportRecords(user, key, { ...NO_CALL_FILTERS, ...filters }, { list, show, page: input.page, pageSize: 50 });
    }
  } catch (error) {
    throw reportRefusal(error);
  }

  const timeZone = await getTenantTimeZone(reader.tenantId);
  const view = presentReport(key, payload);
  const room = tableRoom();
  let count = 0;
  const notes = [...view.notes];
  const tables = [];
  if (log) {
    const answer = tableAnswer(caller, { key: "records", title: CALL_LIST_SHOWS[log.list].label, columns: log.columns, rows: log.rows }, timeZone, room, true);
    count += answer.rows.length;
    tables.push({ ...answer, total: log.total, page: log.page, pages: Math.max(1, Math.ceil(log.total / log.pageSize)) });
  }
  for (const table of view.tables) {
    if (table.key === "partners") continue;
    if (table.columns.some((column) => STAGE_COLUMN.test(column.key)) && key !== "lead_coverage" && isFieldHidden(user, "opportunities", "stageId")) continue;
    const kind = entry.records?.[table.key];
    if (kind && datasetStatus(user, kind) !== "open") {
      notes.push(`"${table.title}" is left out: this account can't open those records.`);
      continue;
    }
    const shown = { ...table, columns: table.columns.filter((column) => column.key !== "partner") };
    const answer = tableAnswer(caller, shown, timeZone, room, !!kind);
    if (kind) count += answer.rows.length;
    tables.push(answer);
  }

  const support = REPORT_FILTER_SUPPORT[key];
  const ignored = new Set<string>(payload?.period?.ignoredFilters ?? []);
  if (support && !support.dates && (input.from || input.to)) ignored.add("dates");
  if (support && !support.owner) { if (input.owner) ignored.add("owner"); if (input.team) ignored.add("team"); }
  if (key === "data_quality_history") { if (input.from || input.to) ignored.add("dates"); if (input.owner) ignored.add("owner"); if (input.team) ignored.add("team"); }
  if (ignored.size) notes.push(`This report doesn't use these filters, so they changed nothing: ${[...ignored].join(", ")}.`);

  return {
    data: {
      report: key, name: inbuiltReportOption(key)!.label, timeZone,
      period: periodOf(payload),
      ...(ask.choice ? { choice: ask.choice } : {}), ...(ask.every ? { every: ask.every } : {}),
      ...(view.empty ? { empty: true } : {}),
      figures: view.figures.map(({ label, value, hint }) => ({ label, value, ...(hint ? { hint } : {}) })),
      tables, method: methodOf(key, payload, view.method, timeZone),
      ...(notes.length ? { notes } : {}),
      ...(view.definitions.length ? { definitions: view.definitions } : {}),
    },
    count, isRecords: count > 0,
  };
}

function periodOf(payload: Row) {
  if (payload?.window?.from) return { from: payload.window.from, to: payload.window.to };
  const period = payload?.period;
  if (!period) return undefined;
  return period.basis === "ALL_TIME" ? { covers: "all dates" } : { from: period.from, to: period.to };
}

function methodOf(key: string, payload: Row, method: string, timeZone: string) {
  if (key === "executive_scorecard") return "The dates apply to people, calls, cases and data quality. Marketing figures cover all dates.";
  if (key !== "period_comparison" || !payload.current || !payload.previous) return method;
  const day = (value: unknown) => formatTenantDate(value, timeZone);
  return `This period: ${day(payload.current.start)} to ${day(payload.current.end)}. Last period: ${day(payload.previous.start)} to ${day(payload.previous.end)}${payload.elapsedDays ? ", the same number of days" : ""}.`;
}
