import { z } from "zod";
import { DESIGN_RECORD_LABEL, designOf, presentDesignedReport, type DesignConditions, type DesignRecords, type ReportDesign } from "@/lib/designed-report";
import { minWidgetHeight } from "@/lib/report-widget";
import { createCustomReportForTenant, createDashboardWidgetForTenant, getCustomReportForTenant, listDashboardWidgetsForTenant, updateCustomReportDetailsForTenant, updateCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { createReportScheduleForTenant } from "@/lib/repositories/report-schedules-postgres";
import { listDashboardTabsForTenant } from "@/lib/repositories/dashboard-tabs-postgres";
import { inbuiltReportOption } from "@/lib/report-catalog";
import { savedReportRights } from "@/lib/module-access";
import { appBaseUrlString } from "@/lib/app-url";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { checkedDesign, designedContent, DesignProblemError, designFilters, runDesignFor } from "@/lib/server/designed-reports";
import { OPERATORS } from "@/lib/server/designed-reports/check";
import { closedReason, fieldCatalog } from "@/lib/server/designed-reports/fields";
import { nameLists } from "@/lib/server/designed-reports/names";
import { readDesign } from "@/lib/server/designed-reports/read";
import { reportDesignSchema } from "@/lib/server/designed-reports/schema";
import type { McpCaller } from "@/lib/server/mcp/access";
import { closedCustomFields } from "@/lib/server/mcp/open-fields";
import { reportMenu, reportRefusal, tableAnswer } from "@/lib/server/mcp/reports";
import { tableRoom } from "@/lib/server/mcp/table-answer";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import { ToolError, type ToolContext } from "@/mcp/types";

// Reports an AI app designs and saves (owner decision, 27 Dec 2026; docs/crm/modules/mcp.md). The app sends a
// description; the CRM checks it, works it out for whoever looks and draws it. Reading uses the reader, as
// every tool does. A design is checked with the person's own rights (the writer), so a phone column can be
// saved for the CRM's page while the AI app itself never gets the numbers.

type User = any;
export type ReportChoices = { from?: string; to?: string; owner?: string; team?: string };

const CUSTOM = "customFields.";
const MAX_OPTIONS = 40;
export const savedReportUrl = (id: string) => `${appBaseUrlString()}/dashboard/reports/custom/${encodeURIComponent(id)}`;

/** What the AI app is told a design looks like: the same shape the check uses. */
export function designInput() {
  const { $schema: _, ...shape } = z.toJSONSchema(reportDesignSchema, { io: "input" }) as Record<string, unknown>;
  // The shape is only shown here. checkedDesign reads what is sent, because it can say what is wrong and where.
  return z.record(z.string(), z.unknown()).meta(shape);
}

const testedBy = (list: DesignConditions | undefined): string[] => (list ?? []).flatMap((item) => ("anyOf" in item ? item.anyOf : [item]).map((part) => part.field));
/** Every field a design names, wherever it stands. */
function fieldsOf(design: ReportDesign): string[] {
  const measured = [...(design.figures ?? []), ...(design.charts ?? []).flatMap((chart) => chart.measures), ...(design.tables ?? []).flatMap((table) => table.measures)];
  return [...new Set([
    ...design.sets.flatMap((set) => [...(set.date ? [set.date] : []), ...testedBy(set.conditions)]),
    ...measured.flatMap((measure) => [...(measure.field ? [measure.field] : []), ...testedBy(measure.where)]),
    ...(design.charts ?? []).flatMap((chart) => (chart.groupBy ? [chart.groupBy.field] : [])),
    ...(design.tables ?? []).flatMap((table) => table.groupBy.map((group) => group.field)),
    ...(design.lists ?? []).flatMap((list) => [...list.columns, ...(list.sort ? [list.sort.by] : [])]),
  ])];
}

/**
 * Identity numbers are never given to an AI app, nor contact details while they are hidden: a figure such as
 * "how many have a PAN that starts with A" would give them away as surely as the field itself.
 */
export async function closedFieldsOf(caller: McpCaller, design: ReportDesign): Promise<string[]> {
  const custom = fieldsOf(design).filter((field) => field.startsWith(CUSTOM));
  const closed = await closedCustomFields(caller, custom.map((field) => field.slice(CUSTOM.length)));
  return custom.filter((field) => closed.has(field.slice(CUSTOM.length)));
}

async function sentDesign({ caller, writer }: ToolContext, input: unknown): Promise<ReportDesign> {
  try {
    const design = await checkedDesign(writer as User, input);
    const closed = await closedFieldsOf(caller, design);
    // As for a field that doesn't exist.
    if (closed.length) throw new DesignProblemError(closed.map((field) => `there is no field "${field}" here. describe_report_fields lists them`));
    return design;
  } catch (error) {
    if (error instanceof DesignProblemError) throw new ToolError(error.message);
    throw error;
  }
}

/** The report as it is for this account, without anything the AI app may not have. */
async function answerOf(caller: McpCaller, reader: McpCaller["user"], design: ReportDesign, chosen: ReportChoices) {
  if (chosen.from && chosen.to && chosen.from > chosen.to) throw new ToolError("from must not be after to.");
  const params = new URLSearchParams(Object.entries(chosen).filter((entry): entry is [string, string] => !!entry[1]));
  const [filters, timeZone] = await Promise.all([designFilters(reader as User, design, params), getTenantTimeZone(reader.tenantId)]);
  const result = await runDesignFor(reader as User, design, filters).catch((error) => { throw reportRefusal(error); });
  const view = presentDesignedReport(result);
  const room = tableRoom();
  const lists = result.tables.filter((table) => table.key.startsWith("list"));
  const recordIds = [...new Set(lists.flatMap((table) => table.rows.map((row) => row.id)))];
  return {
    data: {
      dates: filters.from || filters.to ? { from: filters.from, to: filters.to } : "all dates",
      figures: view.figures.map(({ label, value, hint }) => ({ label, value, ...(hint ? { hint } : {}) })),
      tables: view.tables.map((table) => tableAnswer(caller, table, timeZone, room, table.key.startsWith("list"))),
      ...(view.notes.length ? { notes: view.notes } : {}),
      howChosen: result.sets,
    },
    recordIds, recordType: recordIds.length ? "MIXED" : undefined, count: recordIds.length,
  };
}

/** The fields one kind of record offers a design, with what each can be compared with. */
export async function describeFields({ caller, reader, writer }: ToolContext, records: DesignRecords) {
  if (datasetStatus(reader as User, records) !== "open") throw new ToolError(`This account can't open ${datasetName(records)}.`);
  const catalog = await fieldCatalog(reader.tenantId, records);
  const names = nameLists(reader as User);
  const closed = await closedCustomFields(caller, [...catalog.custom.keys()].map((key) => key.slice(CUSTOM.length)));
  const fields: Array<Record<string, unknown>> = [];
  for (const field of catalog.fields.values()) {
    if (closedReason(writer as User, field) || (field.key.startsWith(CUSTOM) && closed.has(field.key.slice(CUSTOM.length)))) continue;
    const pageOnly = !!closedReason(reader as User, field);
    const custom = catalog.custom.get(field.key)?.options;
    const own = field.codes ?? (Array.isArray(custom) ? custom.map((option: any) => String(option?.value ?? option?.label ?? option)) : null);
    // People are named by list_users, which has its own rule; here they are only a kind of value.
    const options = field.type === "person" ? null : field.names ? (await names(field.names)).options.map((option) => option.label) : own;
    fields.push({
      key: field.key, label: field.label, type: field.type, use: field.uses.map((use) => ({ filter: "condition", group: "groupBy", measure: "measure", column: "list column" })[use]),
      ...(field.uses.includes("filter") ? { operators: OPERATORS[field.type] ?? [] } : {}),
      ...(options?.length ? { values: options.slice(0, MAX_OPTIONS), ...(options.length > MAX_OPTIONS ? { moreValues: options.length - MAX_OPTIONS } : {}) } : {}),
      ...(field.type === "person" ? { values: "@me, @myteam, or an id from list_users" } : {}),
      ...(field.help ? { help: field.help } : {}),
      ...(pageOnly ? { note: "Shown on the report's page to people who may see it, never to you" } : {}),
    });
  }
  return { records: DESIGN_RECORD_LABEL[records], fields };
}

export async function tryDesign(context: ToolContext, input: unknown, chosen: ReportChoices) {
  return answerOf(context.caller, context.reader, await sentDesign(context, input), chosen);
}

/** A saved report's design, for running it here; null for a report from the CRM's builder. */
export async function runDesignedReport(caller: McpCaller, reader: McpCaller["user"], report: { id: string; name: string; config: unknown; createdBy?: string | null }, chosen: ReportChoices) {
  const design = readDesign(report.config);
  if (!design) return null;
  if ((await closedFieldsOf(caller, design)).length) throw new ToolError("This report uses a field that isn't given to AI apps. Open it in the CRM.");
  const { data, ...found } = await answerOf(caller, reader, design, chosen);
  // Only for the people who may change it: change_report takes the whole design, so the AI app needs it back.
  const mayChange = caller.kind === "PERSON" && savedReportRights(caller.user as User, report).change;
  return { data: { id: report.id, name: report.name, url: savedReportUrl(report.id), ...data, ...(mayChange ? { design } : {}) }, ...found };
}

export async function saveDesign(context: ToolContext, input: { name: string; description?: string; design: unknown }) {
  const design = await sentDesign(context, input.design);
  const report = await createCustomReportForTenant(context.writer as User, {
    name: input.name, description: input.description ?? null, ...(await designedContent(context.writer as User, design)), isPublic: false, versionNote: `Made with ${context.caller.appName}`,
  });
  return { id: report.id as string, name: report.name as string };
}

/** The saved report, if this person may change it. Somebody else's reads like one that isn't there. */
async function changeable({ writer }: ToolContext, id: string) {
  const report = await getCustomReportForTenant(writer as User, id);
  if (!report) throw new Error("REPORT_NOT_FOUND");
  if (!savedReportRights(writer as User, report).change) throw new ToolError("Only the person who made this report, or an admin, can change it. Save a new one instead.");
  if (!designOf(report.config)) throw new ToolError("This report was made in the CRM's report builder, so it is changed there.");
  return report;
}

export async function changeDesign(context: ToolContext, input: { id: string; name?: string; description?: string; design?: unknown }) {
  const report = await changeable(context, input.id);
  const details = { name: input.name ?? report.name, description: input.description === undefined ? report.description : input.description || null };
  const design = input.design === undefined ? null : await sentDesign(context, input.design);
  const saved = design
    ? await updateCustomReportForTenant(context.writer as User, input.id, { ...details, ...(await designedContent(context.writer as User, design)), versionNote: `Changed with ${context.caller.appName}` })
    : await updateCustomReportDetailsForTenant(context.writer as User, input.id, details);
  if (!saved) throw new Error("REPORT_NOT_FOUND");
  return { id: input.id, name: saved.name as string, shared: saved.isPublic === true };
}

// --- On the person's dashboard ---

const WIDGET_TYPE = { bar: "BAR", line: "AREA", funnel: "BAR" } as const;
/** The parts of a design a dashboard can show, by the name they have on the page. */
const partsOf = (design: ReportDesign) => [
  ...(design.figures ?? []).map((figure) => ({ kind: "figure" as const, title: figure.label, type: "STAT", set: figure.set })),
  ...(design.charts ?? []).map((chart) => ({ kind: "chart" as const, title: chart.title, type: WIDGET_TYPE[chart.kind] as string, set: chart.set })),
  ...(design.tables ?? []).map((table) => ({ kind: "table" as const, title: table.title, type: "TABLE", set: table.set })),
  ...(design.lists ?? []).map((list) => ({ kind: "list" as const, title: list.title, type: "TABLE", set: list.set })),
];

export async function addToDashboard({ reader, writer }: ToolContext, input: { report: string; part: string; dashboard?: string }) {
  const report = await getCustomReportForTenant(reader as User, input.report);
  if (!report) throw new Error("REPORT_NOT_FOUND");
  const design = readDesign(report.config);
  if (!design) throw new ToolError("Only a report saved with save_report can be put on a dashboard this way.");
  const parts = partsOf(design);
  const part = parts.find((item) => item.title.toLowerCase() === input.part.trim().toLowerCase());
  if (!part) throw new ToolError(`This report has no part with that name. It has: ${parts.map((item) => item.title).join(", ")}.`);
  const [tabs, widgets] = await Promise.all([listDashboardTabsForTenant(writer as User), listDashboardWidgetsForTenant(writer as User)]);
  const first = tabs.find((item) => item.isDefault) ?? tabs[0] ?? null;
  const tab = input.dashboard ? tabs.find((item) => item.id === input.dashboard) : first;
  if (input.dashboard && !tab) throw new Error("DASHBOARD_NOT_FOUND");
  const there = widgets.filter((widget: any) => widget.isOwner && (widget.tabId ?? first?.id ?? null) === (tab?.id ?? null));
  if (there.some((widget: any) => widget.config?.savedReportId === input.report && widget.config?.part?.kind === part.kind && widget.config?.part?.title === part.title)) throw new ToolError("It is on that dashboard already.");
  const y = there.reduce((most: number, widget: any) => Math.max(most, Number(widget.layout.y) + Number(widget.layout.h)), 0);
  try {
    await createDashboardWidgetForTenant(writer as User, {
      title: part.title, type: part.type, tabId: tab?.id ?? null, visibility: "PRIVATE",
      config: { savedReportId: input.report, part: { kind: part.kind, title: part.title }, followsDates: !!design.sets.find((set) => set.key === part.set)?.date },
      layout: { x: 0, y, w: part.type === "STAT" ? 4 : 8, h: minWidgetHeight(part.type) },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "DASHBOARD_FULL") throw new ToolError("That dashboard is full. Choose another from get_dashboard_numbers, or remove something in the CRM first.");
    throw error;
  }
  return { part: part.title, dashboard: (tab?.name as string | undefined) ?? "My dashboard" };
}

// --- By email, to the person themselves and nobody else ---

export const WEEKDAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"] as const;
const FREQUENCY = { DAY: "DAILY", WEEK: "WEEKLY", MONTH: "MONTHLY" } as const;

export async function emailToMe({ reader, writer }: ToolContext, input: { report: string; every: keyof typeof FREQUENCY; weekday?: (typeof WEEKDAYS)[number]; dayOfMonth?: number; as: "LINK" | "XLSX" | "PDF" | "CSV" }) {
  if (!writer.email) throw new ToolError("This account has no email address.");
  if ((input.weekday && input.every !== "WEEK") || (input.dayOfMonth && input.every !== "MONTH")) throw new ToolError("weekday goes with WEEK, and dayOfMonth with MONTH.");
  const inbuilt = reportMenu(reader as User).some((report) => report.report === input.report);
  const saved = inbuilt ? null : await getCustomReportForTenant(writer as User, input.report);
  if (!inbuilt && !saved) throw new Error("REPORT_NOT_FOUND");
  if (saved && !(Number(saved.currentVersion) > 0)) throw new ToolError("This report isn't published yet. Publish it in the CRM first.");
  await createReportScheduleForTenant(writer as User, {
    reportKey: saved ? `custom:${saved.id}` : input.report, recipients: [writer.email], format: input.as, frequency: FREQUENCY[input.every],
    dayOfWeek: input.every === "WEEK" ? WEEKDAYS.indexOf(input.weekday ?? "MONDAY") : null, dayOfMonth: input.every === "MONTH" ? input.dayOfMonth ?? 1 : null,
  });
  return { name: (saved?.name as string | undefined) ?? inbuiltReportOption(input.report)?.label ?? input.report, id: saved?.id as string | undefined };
}
