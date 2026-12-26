import { reportStatus } from "@/lib/report-catalog";
import { datasetStatus, widgetDataset } from "@/lib/report-datasets";
import { isLeadStatusWidget, unfilteredNote, widgetLimitNote } from "@/lib/report-widget";
import { listDashboardTabsForTenant } from "@/lib/repositories/dashboard-tabs-postgres";
import { getCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { getDashboardWidgetDataForTenant, leadStatusNames, listDashboardWidgetsForTenant } from "@/lib/server/crm";
import { getDashboardStartingFilter } from "@/lib/server/dashboard-filter-default";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { readDesign } from "@/lib/server/designed-reports/read";
import type { McpCaller } from "@/lib/server/mcp/access";
import { closedFieldsOf } from "@/lib/server/mcp/designed-reports";
import { answerTable, columnRule, customFieldNames, tableRoom } from "@/lib/server/mcp/table-answer";
import { isReportOfHiddenField, LEFT_OUT_REPORTS, reportRefusal } from "@/lib/server/mcp/reports";
import { getMetricForTenant } from "@/lib/server/metrics";
import { AccessDeniedError, ModuleAccessError } from "@/lib/server/module-access-error";
import type { ReportFilters } from "@/lib/server/report-scope";
import { printedWidget } from "@/lib/server/widget-print";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { ToolError } from "@/mcp/types";

// The numbers on a person's dashboard, widget by widget, written as the dashboard's PDF writes them.

type User = any;
type Row = Record<string, any>;
export const SHARED_DASHBOARD = "shared";
const AT_ONCE = 4;

const MONEY_OBJECTS = new Set(["commissionLedger", "partner", "payout"]);
// A two-way table grouped by one of these has a row for each record rather than for each group.
const RECORD_FIELDS = new Set(["id", "name", "title", "notes", "subject"]);

/** Why this account doesn't get a widget, or null. `record`: its rows are single records. */
async function widgetCheck(caller: McpCaller, user: User, widget: Row): Promise<{ closed: string | null; record: boolean }> {
  const open = { closed: null, record: false };
  const config: Row = widget.config ?? {};
  const NOT_FOR_AI = "Left out: partner, commission and payout figures aren't available to AI apps.";
  const DENIED = "This account can't open these figures.";
  if (config.appReportKey) return { ...open, closed: "Left out: this widget comes from an installed app and opens only in the CRM." };
  if (config.savedReportId) {
    const report = await getCustomReportForTenant(user, String(config.savedReportId));
    const design = report ? readDesign(report.config) : null;
    if (!design || (await closedFieldsOf(caller, design)).length) return { ...open, closed: DENIED };
    return { closed: null, record: config.part?.kind === "list" };
  }
  if (config.reportKey) {
    const key = String(config.reportKey);
    if (Object.hasOwn(LEFT_OUT_REPORTS, key)) return { ...open, closed: NOT_FOR_AI };
    if (key === "predictive_scoring") return { ...open, closed: ["recordScore", "lead", "opportunity"].every((object) => datasetStatus(user, object) === "open") ? null : DENIED };
    if (reportStatus(user, key) !== "open" || isReportOfHiddenField(user, key)) return { ...open, closed: DENIED };
    if (/partner|payout|commission/i.test(JSON.stringify([config.metric, config.segment, config.dimension, config.groupBy]))) return { ...open, closed: NOT_FOR_AI };
    return open;
  }
  if (widget.type === "NBA") {
    const isOn = !user.moduleAvailability?.NEXT_BEST_ACTION && !["DISABLED", "SUSPENDED"].includes(user.moduleEntitlements?.NEXT_BEST_ACTION);
    return { closed: isOn ? null : DENIED, record: true };
  }
  if (widget.type === "PIVOT") {
    const metric: Row | null = config.pivot?.metricId ? await getMetricForTenant(user, config.pivot.metricId) : null;
    if (!metric) return open;
    const items = [metric.groupBy, metric.aggregateField, config.pivot.columnGroupBy, ...(Array.isArray(metric.filters) ? metric.filters : [])].filter(Boolean) as Row[];
    if (items.some((item) => (item.object === "lead" && isFieldHidden(user, "leads", String(item.field))) || (item.object === "opportunity" && isFieldHidden(user, "opportunities", String(item.field))))) return { ...open, closed: DENIED };
    if (items.some((item) => MONEY_OBJECTS.has(item.object))) return { ...open, closed: NOT_FOR_AI };
    if ([metric.root, ...items.map((item) => item.object)].some((object) => datasetStatus(user, object) !== "open")) return { ...open, closed: DENIED };
    // The groups are the field's own values, so a field that holds contacts or secrets can't be one.
    const custom = await customFieldNames(user.tenantId, items.filter((item) => item.object === "customField").map((item) => String(item.field)));
    if (items.some((item) => columnRule(caller, { label: String(item.field), names: custom.get(String(item.field)) }) !== "show")) return { ...open, closed: DENIED };
    const groups = [metric.groupBy, config.pivot.columnGroupBy].filter(Boolean) as Row[];
    return { closed: null, record: groups.some((group) => RECORD_FIELDS.has(group.field) && !/Owner|Creator|Type|Status|Priority|stage|Agent/.test(String(group.object))) };
  }
  // The pipeline is made of stages, and the leads' charts of their status: nothing for someone who may not see that field.
  if (["FUNNEL", "SANKEY"].includes(widget.type) && isFieldHidden(user, "opportunities", "stageId")) return { ...open, closed: DENIED };
  if (isLeadStatusWidget(widget as any) && isFieldHidden(user, "leads", "status")) return { ...open, closed: DENIED };
  const dataset = widgetDataset(widget);
  return { ...open, closed: dataset && datasetStatus(user, dataset) !== "open" ? DENIED : null };
}

async function widgetAnswer(caller: McpCaller, user: User, widget: Row, filters: ReportFilters, timeZone: string, statusName: ((value: string) => string) | undefined) {
  const base = { title: widget.title as string };
  let data: any;
  let record = false;
  try {
    const check = await widgetCheck(caller, user, widget);
    if (check.closed) return { ...base, note: check.closed, records: 0 };
    record = check.record;
    data = await getDashboardWidgetDataForTenant(user, widget.id, null, filters);
  } catch (error) {
    if (error instanceof AccessDeniedError || error instanceof ModuleAccessError || (error instanceof Error && /^(FORBIDDEN$|FEATURE_DISABLED|MODULE_DISABLED|METRIC_NOT_FOUND|CALCULATED_METRIC_NOT_FOUND)/.test(error.message))) return { ...base, note: "This account can't open these figures.", records: 0 };
    const refusal = reportRefusal(error);
    if (refusal instanceof ToolError) return { ...base, note: refusal.message, records: 0 };
    throw error;
  }
  // Suggestions are about one lead or opportunity each: only those this account can open.
  if (widget.type === "NBA" && Array.isArray(data)) data = data.filter((item) => item.recordName !== "Unknown record" && datasetStatus(user, item.recordType === "OPPORTUNITY" ? "opportunity" : "lead") === "open");
  const printed = printedWidget({ title: widget.title, type: widget.type, config: widget.config, data }, timeZone, statusName && isLeadStatusWidget(widget as any) ? statusName : undefined);
  const notes = [unfilteredNote(widget as any, { dates: !!(filters.from || filters.to), people: !!(filters.ownerIds || filters.teamId) }), widgetLimitNote(widget.type, data)].filter((note): note is string => !!note);
  if ("text" in printed) return { ...base, value: printed.text, ...(notes.length ? { note: `${notes.join(". ")}.` } : {}), records: 0 };
  // Lists can hold a contact under its column; the other kinds hold counts.
  const table = answerTable(caller, printed.columns.map((label, index) => ({ label, isFigure: !record && widget.type !== "TABLE" && index > 0 })), printed.rows, tableRoom(12_000), 50);
  if (table.note) notes.push(table.note.replace(/\.$/, ""));
  return { ...base, columns: table.columns, rows: table.rows, ...(notes.length ? { note: `${notes.join(". ")}.` } : {}), records: record ? table.rows.length : 0 };
}

export type DashboardAsk = { dashboard?: string; from?: string; to?: string; owner?: string; team?: string };

export async function getDashboardNumbers(caller: McpCaller, reader: McpCaller["user"], input: DashboardAsk) {
  const user = reader as User;
  if (input.from && input.to && input.from > input.to) throw new ToolError("from must not be after to.");
  const [tabs, widgets, starting, timeZone] = await Promise.all([listDashboardTabsForTenant(user), listDashboardWidgetsForTenant(user), getDashboardStartingFilter(user), getTenantTimeZone(reader.tenantId)]);
  const shared = widgets.filter((widget: Row) => widget.isOwner === false);
  const own = widgets.filter((widget: Row) => widget.isOwner !== false);
  const defaultTab = tabs.find((tab) => tab.isDefault) ?? tabs[0] ?? null;
  const dashboards = [
    ...(tabs.length ? tabs.map((tab) => ({ id: tab.id as string, name: tab.name as string, widgets: own.filter((widget: Row) => (widget.tabId ?? defaultTab?.id) === tab.id) })) : own.length ? [{ id: "own", name: "My dashboard", widgets: own }] : []),
    ...(shared.length ? [{ id: SHARED_DASHBOARD, name: "Shared with me", widgets: shared }] : []),
  ];
  const wanted = input.dashboard ? dashboards.find((item) => item.id === input.dashboard) : dashboards.find((item) => item.id === defaultTab?.id) ?? dashboards[0];
  if (input.dashboard && !wanted) throw new Error("DASHBOARD_NOT_FOUND");

  const filters: ReportFilters = { from: input.from ?? null, to: input.to ?? null, ownerIds: input.owner ? [input.owner === "me" ? reader.id : input.owner] : null, teamId: input.team ?? null };
  const statusName = wanted?.widgets.some((widget: Row) => isLeadStatusWidget(widget as any)) ? await leadStatusNames(user) : undefined;
  const answers: Array<Awaited<ReturnType<typeof widgetAnswer>>> = [];
  const list: Row[] = wanted?.widgets ?? [];
  for (let start = 0; start < list.length; start += AT_ONCE) answers.push(...await Promise.all(list.slice(start, start + AT_ONCE).map((widget) => widgetAnswer(caller, user, widget, filters, timeZone, statusName))));

  let characters = 0;
  const shown = answers.map(({ records, ...answer }) => {
    characters += JSON.stringify(answer).length;
    return characters > 80_000 ? { answer: { title: answer.title, note: "Left out: the answer would be too long. Open it in the CRM." }, records: 0 } : { answer, records };
  });
  const isFiltered = !!(filters.from || filters.to || filters.ownerIds || filters.teamId);
  return {
    data: {
      dashboards: dashboards.map(({ id, name, widgets: items }) => ({ id, name, widgets: items.length })),
      dashboard: wanted ? { id: wanted.id, name: wanted.name } : null, timeZone,
      ...(isFiltered ? {} : { note: starting ? "No filter applied. In the CRM, dashboards of this workspace start with a filter, so the numbers there can differ." : "No filter applied: all dates and everyone this account can see." }),
      widgets: shown.map((item) => item.answer),
    },
    count: shown.reduce((total, item) => total + item.records, 0),
  };
}
