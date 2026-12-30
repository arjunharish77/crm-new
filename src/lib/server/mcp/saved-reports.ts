import { designFilterSupport, designOf, designRecords } from "@/lib/designed-report";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import { getCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { leadStatusNames, listCustomReportsForTenant } from "@/lib/server/crm";
import type { McpCaller } from "@/lib/server/mcp/access";
import { runDesignedReport, type ReportChoices } from "@/lib/server/mcp/designed-reports";
import { isContactKey } from "@/lib/server/mcp/hide";
import { reportRefusal } from "@/lib/server/mcp/reports";
import { answerTable, customFieldNames, tableRoom } from "@/lib/server/mcp/table-answer";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { CONTACT_OF_OPPORTUNITY, REPORT_USES_HIDDEN_FIELD } from "@/lib/server/report-hidden-filters";
import { executeReportQueryForTenant, type ReportQueryDefinition } from "@/lib/server/reporting-query";
import { ToolError } from "@/mcp/types";

// Reports people built in the CRM's report builder, run for the person or agent that asks: the records are
// always the ones that account can open, whoever built the report.

type User = any;
type Item = { object?: string; field?: string; label?: string };

const MONEY_AND_PARTNERS = new Set(["commissionLedger", "partner", "payout"]);
const ROOTS: Record<string, string> = { lead: "leads", opportunity: "opportunities", activity: "activities", application: "applications" };

const itemsOf = (definition: ReportQueryDefinition): Item[] => [...(definition.fields ?? []), ...(definition.filters ?? []), ...(definition.orderBy ? [definition.orderBy] : [])];

function definitionOf(config: any): ReportQueryDefinition | null {
  const definition = config?.queryDefinition;
  return definition && Object.hasOwn(ROOTS, String(definition.root)) && Array.isArray(definition.fields) ? definition : null;
}

const usesMoney = (definition: ReportQueryDefinition) => itemsOf(definition).some((item) => MONEY_AND_PARTNERS.has(String(item.object)));

/** Which kinds of record the account can't open, of those this report uses. */
const closedDatasets = (reader: User, definition: ReportQueryDefinition) =>
  [...new Set([definition.root, ...itemsOf(definition).map((item) => String(item.object))].filter((object) => datasetStatus(reader, object) !== "open").map(datasetName))];

/** Published reports this account can open and run. */
export async function savedReportMenu(reader: McpCaller["user"]) {
  // With their conditions: a report that uses something closed to this account isn't offered.
  const reports = await listCustomReportsForTenant(reader as User, { whole: true });
  return reports.flatMap((report: any) => {
    const design = designOf(report.config);
    // Made with save_report: what an account can't open is left out of the answer, with a note.
    if (design) return designRecords(design).some((records) => datasetStatus(reader as User, records) === "open") ? [{ id: report.id as string, name: report.name as string, description: (report.description as string | null) ?? null, rowsAre: "figures and tables", takes: designFilterSupport(design).dates ? "from, to, owner, team" : "owner, team" }] : [];
    const definition = definitionOf(report.config);
    if (!definition || !(Number(report.currentVersion) > 0) || usesMoney(definition) || closedDatasets(reader, definition).length) return [];
    return [{ id: report.id as string, name: report.name as string, description: (report.description as string | null) ?? null, rowsAre: ROOTS[definition.root] }];
  });
}

export async function runSavedReport(caller: McpCaller, reader: McpCaller["user"], id: string, page: number, limit: number, choices: ReportChoices = {}) {
  const report = await getCustomReportForTenant(reader as User, id);
  if (!report) throw new Error("REPORT_NOT_FOUND");
  if (!(Number(report.currentVersion) > 0)) throw new ToolError("This report isn't published yet. Publish it in the CRM first.");
  const designed = await runDesignedReport(caller, reader, report as any, choices);
  if (designed) return { data: designed.data, ids: designed.recordIds, count: designed.count };
  if (Object.values(choices).some(Boolean)) throw new ToolError("This report has its own dates and conditions, set in the CRM. Run it without from, to, owner and team.");
  const definition = definitionOf(report.config);
  if (!definition) throw new ToolError("This report opens only in the CRM.");
  if (usesMoney(definition)) throw new ToolError("This report uses partner, commission or payout figures, which aren't available to AI apps.");
  // The builder shows an empty report then; here it would read as "there are none".
  const closed = closedDatasets(reader, definition);
  if (closed.length) throw new ToolError(`This account can't open ${closed.join(", ")}, which this report uses.`);
  // A condition or an order on a hidden field: the CRM sees it as empty, so the result would be wrong.
  const chosen = [...(definition.filters ?? []), ...(definition.orderBy ? [definition.orderBy] : [])];
  const isHidden = (item: Item) => (item.object === "lead" && isFieldHidden(reader as User, "leads", String(item.field)))
    || (item.object === "opportunity" && (isFieldHidden(reader as User, "opportunities", String(item.field)) || (!!CONTACT_OF_OPPORTUNITY[String(item.field)] && isFieldHidden(reader as User, "leads", CONTACT_OF_OPPORTUNITY[String(item.field)]))));
  const custom = await customFieldNames(reader.tenantId, itemsOf(definition).filter((item) => item.object === "customField").map((item) => String(item.field)));
  const isHiddenContact = (item: Item) => item.object === "customField" && !caller.showContacts && (custom.get(String(item.field)) ?? ["phone"]).some(isContactKey);
  const hiddenField = "This report is filtered or sorted by a field that is hidden here, so its result would be wrong.";
  if (chosen.some((item) => isHidden(item) || isHiddenContact(item))) throw new ToolError(hiddenField);

  let result: Awaited<ReturnType<typeof executeReportQueryForTenant>>;
  try {
    result = await executeReportQueryForTenant(reader as User, definition);
  } catch (error) {
    // Also a field that only the report's view filters by.
    if (error instanceof Error && error.message === REPORT_USES_HIDDEN_FIELD) throw new ToolError(hiddenField);
    if (error instanceof Error && error.message.startsWith("REPORT_SOURCE_VIEW_")) throw new ToolError("The view this report draws from was deleted, or has a filter that a report can't use. Open the report in the CRM to change it.");
    if (error instanceof Error && /Unsupported|required|definition/i.test(error.message)) throw new ToolError("This report has to be changed in the CRM before it can run.");
    throw reportRefusal(error);
  }

  const statusName = result.columns.some((column) => column.object === "lead" && column.field === "status") ? await leadStatusNames(reader as User) : null;
  const columns = result.columns.map((column) => ({ label: column.label, names: [column.field, ...(column.object === "customField" ? custom.get(column.field) ?? [] : [])] }));
  const start = (page - 1) * limit;
  const rows = result.rows.slice(start, start + limit).map((row, index) => {
    const link = result.links[start + index];
    return [
      ...result.columns.map((column) => (statusName && column.object === "lead" && column.field === "status" && typeof row[column.key] === "string" ? statusName(row[column.key] as string) : row[column.key])),
      link ? `${link.type}:${link.id}` : null,
    ];
  });
  const table = answerTable(caller, [...columns, { label: "Record" }], rows, tableRoom(), limit);
  const { totalRows, returnedRows, partial } = result.meta;
  const notes = [
    ...(table.note ? [`Only the first ${table.rows.length} rows of this page fit. Ask again with a lower limit.`] : []),
    ...(totalRows > returnedRows ? [`The report is set to show ${returnedRows} rows; ${totalRows} match.`] : []),
    ...(partial ? ["There were more records than a report reads, so it covers the newest ones only."] : []),
  ];
  return {
    data: {
      id: report.id, name: report.name, rowsAre: ROOTS[definition.root], total: returnedRows, page, pages: Math.max(1, Math.ceil(returnedRows / limit)),
      columns: table.columns, rows: table.rows, ...(notes.length ? { notes } : {}),
    },
    ids: rows.slice(0, table.rows.length).flatMap((row) => { const link = row[row.length - 1] as string | null; return link ? [link.slice(link.indexOf(":") + 1)] : []; }),
    count: table.rows.length,
  };
}
