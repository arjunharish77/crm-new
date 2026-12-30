import { query } from "@/lib/db/query";
import { EXPORT_ROW_LIMIT, TABLE_EXPORT_LABELS, type ExportCut } from "@/lib/export-labels";
import { TABLE_EXPORTS, tableNeedsLeadExport, type TableExportKey } from "@/lib/table-export-keys";
import { mayExportRecords, templateAllows } from "@/lib/template-actions";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";

// Files of the lists that have no export module of their own (lib/table-export-keys.ts). Each one reads
// its rows through the function its screen uses, so the same record access, filters, search and hidden
// fields apply, and asks the same question before it starts: may this person open that screen?

type ExportUser = { id: string; tenantId: string | null; isPartner?: boolean | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: any; permissionTemplates?: any[] | null };
type Rows = Record<string, unknown>[];
// The records ticked or found on the screen (a tab of a view), or null for every record of the list.
type Chosen = Set<string> | null;
const onlyChosen = <Row extends { id: unknown }>(rows: Row[], chosen: Chosen) => (chosen ? rows.filter((row) => chosen.has(String(row.id))) : rows);
type Table = { module?: string; allowed: (user: ExportUser, params: URLSearchParams) => Promise<boolean> | boolean; rows: (user: any, params: URLSearchParams, chosen: Chosen) => Promise<Rows | { rows: Rows; cut: ExportCut | null }> };

// One more than a file holds, so a list that goes on past the limit is noticed.
const READ_ROWS = EXPORT_ROW_LIMIT + 1;
const PAGE = 200;

export const isTableExport = (value: unknown): value is TableExportKey => TABLE_EXPORTS.includes(value as TableExportKey);

/** The lead details each file carries, for the workspace's export approval rules. */
export const TABLE_EXPORT_CONTACTS: Record<TableExportKey, string[]> = {
  CASES: ["name", "email", "phone"], APPLICATIONS: ["name"], CALL_LOGS: ["phone"], VOICE_BOT_CALLS: ["name", "phone"], METRIC_RECORDS: ["name"], WHATSAPP_MESSAGES: ["name", "phone"], INTERNAL_TICKETS: ["name"], PORTAL_SUBMISSIONS: ["name", "email", "phone"], PORTAL_CHARGES: ["name"], PORTAL_PAYMENTS: ["name"], PORTAL_COLLECTION: [],
};

/** The rows a file holds, and the cut when there were more. */
export function withinRowLimit<Row>(rows: Row[], cut: ExportCut | null = null): { rows: Row[]; cut: ExportCut | null } {
  return rows.length > EXPORT_ROW_LIMIT ? { rows: rows.slice(0, EXPORT_ROW_LIMIT), cut: { kind: "rows", most: EXPORT_ROW_LIMIT } } : { rows, cut };
}

async function everyPage(read: (page: number) => Promise<any[]>): Promise<any[]> {
  const rows = new Map<string, any>();
  for (let page = 1; rows.size < READ_ROWS; page += 1) {
    const batch = await read(page);
    for (const row of batch) rows.set(String(row.id), row);
    if (batch.length < PAGE) break;
  }
  return [...rows.values()].slice(0, READ_ROWS);
}

/** The workspace's own fields as columns after the fixed ones; one with the name of a fixed column says which it is. */
function withOwnFields(row: Record<string, unknown>, fields: Array<{ key: string; label: string; type: string }>, values: Record<string, unknown> | null | undefined) {
  const names = new Set<string>(Object.keys(row));
  for (const { key, label, type } of fields) {
    let name = names.has(label) ? `${label} (${key})` : label;
    while (names.has(name)) name += " ";
    names.add(name);
    const value = values?.[key] ?? null;
    row[name] = type.toUpperCase() === "PHONE" && typeof value === "string" && /^\+\d/.test(value) ? `'${value}` : Array.isArray(value) ? value.join(", ") : typeof value === "boolean" ? (value ? "Yes" : "No") : value;
  }
  return row;
}

async function namesOf(tenantId: string, table: "CaseStatus" | "CasePriority" | "CaseType" | "CaseQueue" | "User", ids: unknown[]) {
  const wanted = [...new Set(ids.filter(Boolean).map(String))];
  if (!wanted.length) return new Map<string, string>();
  const name = table === "User" ? "coalesce(nullif(btrim(name), ''), 'No name')" : "name";
  const rows = await query<{ id: string; name: string }>(`select id::text as id, ${name} as name from "${table}" where "tenantId" = $1 and id::text = any($2::text[])`, [tenantId, wanted]);
  return new Map(rows.map((row) => [row.id, row.name]));
}

const mayReadPortals = async (user: ExportUser) => (await import("@/lib/server/portals/access")).mayUsePortals(user as any, "read");
const TABLES: Record<TableExportKey, Table> = {
  CASES: {
    module: "SERVICE_DESK",
    allowed: () => true,
    async rows(user, params, chosen) {
      const { listCasesForTenant } = await import("@/lib/repositories/cases-postgres");
      const sort = params.get("sort");
      // The ticked ones are asked for by themselves, also when one has left the filters since.
      const which = chosen ? { ids: [...chosen] } : {
        ...Object.fromEntries(["statusId", "priorityId", "queueId", "ownerId", "typeId", "teamId", "state", "leadId", "opportunityId", "q"].map((name) => [name, params.get(name)])),
        createdFrom: params.get("from"), createdTo: params.get("to"),
      };
      const cases = await everyPage(async (page) => (await listCasesForTenant(user, {
        ...which,
        sort: sort ? { id: sort, desc: params.get("dir") !== "asc" } : null, page, limit: PAGE,
      })).data);
      const [statuses, priorities, types, queues, owners] = await Promise.all([
        namesOf(user.tenantId, "CaseStatus", cases.map((row) => row.statusId)), namesOf(user.tenantId, "CasePriority", cases.map((row) => row.priorityId)),
        namesOf(user.tenantId, "CaseType", cases.map((row) => row.typeId)), namesOf(user.tenantId, "CaseQueue", cases.map((row) => row.queueId)),
        namesOf(user.tenantId, "User", cases.map((row) => row.ownerId)),
      ]);
      return cases.map((row) => ({
        Case: `#${row.caseNumber}`, Subject: row.subject, Status: statuses.get(row.statusId) ?? null, Priority: priorities.get(row.priorityId) ?? null, Type: types.get(row.typeId) ?? null,
        Queue: queues.get(row.queueId) ?? null, Owner: owners.get(row.ownerId) ?? null, Requester: row.requesterName ?? null, "Requester email": row.requesterEmail ?? null, "Requester phone": row.requesterPhone ?? null,
        "First response due": row.firstResponseDueAt, "First responded": row.firstRespondedAt, "Resolution due": row.resolutionDueAt, Resolved: row.resolvedAt, Closed: row.closedAt, Created: row.createdAt,
      }));
    },
  },
  APPLICATIONS: {
    module: "PRODUCT_CATALOG",
    allowed: async (user) => templateAllows(user as any, "applications", "export") && (await import("@/lib/application-access")).canUseApplications(user as any, "read"),
    async rows(user, params, chosen) {
      const { listApplications } = await import("@/lib/repositories/applications-postgres");
      const filters = (await import("@/lib/application-list")).applicationListFilters(params, user.id);
      const rows = onlyChosen(await everyPage(async (page) => (await listApplications(user, params.get("search") ?? "", page, { ...filters, strictFields: !chosen, limit: PAGE })).data), chosen);
      const fields = await (await import("@/lib/server/application-fields")).applicationFieldLabels(user as any);
      return rows.map((row) => withOwnFields({
        Application: row.applicationNumber, Applicant: row.applicantName ?? null, University: row.universityName, Program: row.programName, Course: row.courseName ?? null, Intake: row.intakeName ?? null,
        Stage: row.stageName, Owner: row.ownerName ?? null, Opportunity: row.opportunityTitle ?? null, Created: row.createdAt,
      }, fields, row.customFields));
    },
  },
  CALL_LOGS: {
    module: "TELEPHONY",
    allowed: async (user) => (await import("@/lib/server/integrations-access")).hasIntegrationsAccess(user),
    async rows(user) {
      const { listTelephonyCallLogsForFile } = await import("@/lib/server/telephony-settings");
      const { phoneExportText } = await import("@/lib/phone");
      const calls = await listTelephonyCallLogsForFile(user, READ_ROWS);
      return calls.map((row: any) => ({
        Direction: row.direction, From: phoneExportText(row.fromNumber), To: phoneExportText(row.toNumber), Status: row.status, "Duration (seconds)": row.duration ?? null, "Ring time (seconds)": row.ringSeconds ?? null, Started: row.startedAt, Ended: row.endedAt ?? null, Provider: row.provider,
      }));
    },
  },
  VOICE_BOT_CALLS: {
    module: "VOICE_BOT",
    allowed: async (user, params) => {
      const { requireVoiceBotAccess } = await import("@/lib/server/voice-bot-access");
      return !!params.get("botId") && requireVoiceBotAccess(user as any, "view").then(() => true, () => false);
    },
    async rows(user, params) {
      const { listVoiceBotCalls } = await import("@/lib/server/voice-bot-calls");
      const { phoneExportText } = await import("@/lib/phone");
      const calls = await listVoiceBotCalls(user, params.get("botId")!, { toListen: params.get("toListen") === "1", limit: READ_ROWS, file: true });
      return calls.map((row: any) => ({
        Lead: row.leadName ?? null, Phone: phoneExportText(row.phone), Status: row.status, "Not called because": row.blockedReason, Result: row.outcomeLabel, "Duration (seconds)": row.durationSeconds ?? null,
        Summary: row.summary, "Review score": row.review?.score ?? null, "Review note": row.review?.reason ?? null, Called: row.dialedAt, Answered: row.answeredAt, Ended: row.endedAt, Added: row.createdAt,
      }));
    },
  },
  METRIC_RECORDS: {
    allowed: async (user, params) => {
      const { getMetricForTenant } = await import("@/lib/server/metrics");
      const { exportAccessDenial } = await import("@/lib/server/exports");
      const metric = exportAccessDenial(user as any, "REPORTS") ? null : await getMetricForTenant(user as any, params.get("metricId") ?? "");
      return !!metric && mayExportRecords(user as any, metric.root === "activity" ? ["activity", "lead"] : [metric.root]);
    },
    async rows(user, params) {
      const { getMetricRecordsForTenant } = await import("@/lib/server/metrics");
      const { leadStatusNames } = await import("@/lib/server/crm");
      const result = await getMetricRecordsForTenant(user, params.get("metricId")!, params.get("group"), true);
      const status = await leadStatusNames(user);
      const rows = result.rows.map((row) => Object.fromEntries(result.columns.map((column) => {
        const value = row[column.key];
        return [column.label, column.object === "lead" && column.field === "status" && typeof value === "string" && value ? status(value) : value];
      })));
      const { REPORT_ROW_CAP } = await import("@/lib/server/reporting-query");
      return { rows, cut: result.meta.partial ? { kind: "records", most: REPORT_ROW_CAP } : null };
    },
  },
  // Communications › WhatsApp log (W17): the filtered log, read through the page's own query, so the same
  // chats, hidden numbers and names apply. WhatsApp must be on and the person able to read chats.
  WHATSAPP_MESSAGES: {
    allowed: async (user) => {
      const { inTenant, requireWhatsApp } = await import("@/lib/server/whatsapp/access");
      return inTenant(user as any, (tx) => requireWhatsApp(tx, user as any, "read")).then(() => true, () => false);
    },
    async rows(user, params, chosen) {
      const { messageLogFileRows } = await import("@/lib/server/whatsapp/message-log");
      return messageLogFileRows(user, params, READ_ROWS, chosen);
    },
  },
  // The list only: no chat, no team notes, no answers.
  INTERNAL_TICKETS: {
    module: "INTERNAL_TICKETS",
    allowed: async (user) => (await import("@/lib/module-access")).canUseModule(user as any, "internalTickets", "read"),
    async rows(user, params, chosen) {
      const [{ allTickets }, { ticketFilters }, { LINK_TYPE_LABELS, STATUS_LABELS }, { PRIORITY_LABELS }] = await Promise.all([
        import("@/lib/server/internal-tickets/list"), import("@/lib/server/internal-tickets/filters"), import("@/lib/internal-tickets/types"), import("@/lib/internal-tickets/category"),
      ]);
      const day = (value: string | null) => (value ? new Date(value) : null);
      // By id: a ticket that moved to another page while the file was being read is in it once.
      const filters = ticketFilters(params);
      const tickets = new Map((await allTickets(user, chosen ? { ids: [...chosen], sort: filters.sort } : filters, READ_ROWS)).map((ticket) => [ticket.id, ticket]));
      return [...tickets.values()].map((ticket) => ({
        Number: ticket.code, Subject: ticket.subject, Category: ticket.category.name, Status: STATUS_LABELS[ticket.status], Priority: PRIORITY_LABELS[ticket.priority],
        "Raised by": ticket.raiser?.name ?? null, "Raised for": ticket.raisedFor?.name ?? null, "Handled by": ticket.handler?.name ?? null, "Assigned team": ticket.team,
        "Linked to": ticket.link ? [LINK_TYPE_LABELS[ticket.link.type], ticket.link.label].filter(Boolean).join(": ") : null,
        "Time to solve ends": day(ticket.solveDueAt), Late: ticket.late ? "Yes" : "No", "Times reopened": ticket.reopenCount, Raised: day(ticket.createdAt), Resolved: day(ticket.resolvedAt), Closed: day(ticket.closedAt),
      }));
    },
  },
  // Portal money: what is owed, what came in, and the collection report, each as its screen shows it.
  PORTAL_SUBMISSIONS: { module: "PORTALS", allowed: mayReadPortals, rows: async (user, params, chosen) => (await import("@/lib/server/portals/exports")).submissionRows(user, params, READ_ROWS, chosen) },
  PORTAL_CHARGES: { module: "PORTALS", allowed: mayReadPortals, rows: async (user, params, chosen) => (await import("@/lib/server/portals/payments/files")).chargeRows(user, params, READ_ROWS, chosen) },
  PORTAL_PAYMENTS: { module: "PORTALS", allowed: mayReadPortals, rows: async (user, params, chosen) => (await import("@/lib/server/portals/payments/files")).paymentRows(user, params, READ_ROWS, chosen) },
  PORTAL_COLLECTION: { module: "PORTALS", allowed: mayReadPortals, rows: async (user, params) => (await import("@/lib/server/portals/payments/files")).collectionRows(user, params) },
};

function paramsOf(filters: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams();
  const given = filters.params;
  if (!given || typeof given !== "object" || Array.isArray(given)) return params;
  for (const [key, value] of Object.entries(given)) if (typeof value === "string" && value && value.length <= 200) params.set(key, value);
  return params;
}

/** The records a file is limited to; an empty choice is no choice, as in every other export. */
export function chosenIds(filters: Record<string, unknown>): Chosen {
  const ids = Array.isArray(filters.selectedIds) ? filters.selectedIds.map(String).filter(Boolean) : [];
  return ids.length ? new Set(ids) : null;
}

/** Why this person may not export this list, or null when they may. */
export async function tableExportDenial(user: ExportUser, filters: Record<string, unknown>): Promise<string | null> {
  if (!isTableExport(filters.table)) return "UNKNOWN_TABLE";
  if (!user.tenantId || user.isPartner || user.role?.permissions?.isPartnerRole) return "PARTNER";
  const table = TABLES[filters.table];
  if (table.module && !(await isModuleEnabledForTenant(user.tenantId, table.module as any))) return `MODULE_DISABLED:${table.module}`;
  if (tableNeedsLeadExport(filters.table) && !templateAllows(user as any, "leads", "export")) return "TEMPLATE:leads";
  return (await table.allowed(user, paramsOf(filters))) ? null : "ROLE";
}

export async function fetchTableExport(user: ExportUser, filters: Record<string, unknown>, _timeZone: string): Promise<{ title: string; rows: Rows; cut: ExportCut | null }> {
  if (!isTableExport(filters.table)) throw new Error("INVALID_EXPORT_MODULE");
  const read = await TABLES[filters.table].rows(user, paramsOf(filters), chosenIds(filters));
  const { rows, cut } = Array.isArray(read) ? { rows: read, cut: null } : read;
  return { title: TABLE_EXPORT_LABELS[filters.table], ...withinRowLimit(rows, cut) };
}
