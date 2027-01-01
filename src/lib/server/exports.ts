import { randomUUID } from "crypto";
import { readableNotesSql, TEXT_LEFT_OUT_SQL } from "@/lib/server/merged-fields";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";
import { query, queryOne, execute, jsonbParam, queryAsSystem, queryOneAsSystem, executeAsSystem } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { writePrivateFile, readPrivateFile, deletePrivateFile } from "@/lib/storage/file-storage";
import { enqueueExportJob } from "@/lib/server/job-queue";
import { getActingUserById } from "@/lib/server/acting-user";
import { createAuditLog, exportCustomReportFileForTenant, exportFormSubmissionsForTenant } from "@/lib/server/crm";
import { customReportVisibilityClause, getCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { archiveItemForTenant } from "@/lib/server/archive-items";
import { generateCycleFinanceCsv } from "@/lib/server/partner-invoices";
import { assertReportExportAccess, reportExportParams, reportExportSheets, type ReportSheet } from "@/lib/server/report-export";
import { formatExportDateValue, formatTenantDate, getTenantTimeZone, getTenantTodayRange } from "@/lib/server/date-format";
import { DatabaseError } from "@/lib/db/errors";
import { checkRateLimitWithAlert, RateLimitExceededError } from "@/lib/server/rate-limit";
import { assertAccountActiveForDownload } from "@/lib/server/file-download-guards";
import { generateSignedDownloadToken, verifySignedDownloadToken } from "@/lib/server/signed-urls";
import { withoutClosedNumbers } from "@/lib/server/closed-numbers";
import { leadNameSql, openColumnSql } from "@/lib/server/open-links";
import { applyRecordScopeClause, applyTaskScopeClause } from "@/lib/server/record-scope";
import { neutralizeSpreadsheetFormula } from "@/lib/csv-safe";
import { phonePartsOfStored, phonePartExportText, phoneExportText } from "@/lib/phone";
import { fieldPermissionMap, type FieldPermissionModule } from "@/lib/field-permission-map";
import { stripCallNumberLines } from "@/lib/server/field-permissions";
import { hideContactsInText, hideLeadInText, isFieldHidden } from "@/lib/server/record-privacy";
import { mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { substituteUserTokens } from "@/lib/server/user-token-filters";
import { fetchTableExport, isTableExport, tableExportDenial, TABLE_EXPORT_CONTACTS, withinRowLimit } from "@/lib/server/table-exports";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { MAX_TRANSFER_ATTEMPTS, TRANSFER_LEASE_MS } from "@/lib/server/transfer-limits";
import { designExportRecords } from "@/lib/designed-report";
import { designExportColumns, type ExportField } from "@/lib/server/designed-reports/export-rules";
import { readDesign } from "@/lib/server/designed-reports/read";
import { EXPORT_ROW_LIMIT, exportCutInName, exportCutNote, type ExportCut, exportLabel } from "@/lib/export-labels";
import { createUserNotification } from "@/lib/server/notifications";
import { approveSchedule, pauseRejectedSchedule, scheduleWaitingFor, withdrawScheduleRequest } from "@/lib/server/report-schedule-approvals";
import { canUseModule, workspaceModulesOf } from "@/lib/module-access";
import { deniedTypeIds, mayExportRecords, templateAllows } from "@/lib/template-actions";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { applyActivityScopeClause, applyActivitySearch, buildWhere as activityListWhere } from "@/lib/repositories/activities-postgres";
import { taskListWhere } from "@/lib/repositories/tasks-postgres";
import { leadAudienceForList } from "@/lib/repositories/lead-lists-postgres";
import { applyLeadSearch, leadAudienceWhere, leadListWhere } from "@/lib/repositories/leads-postgres";
import { linkedRecordScope } from "@/lib/server/linked-record-scope";
import { andWhere } from "@/lib/server/report-scope";
import { builderExportColumns } from "@/lib/server/report-hidden-filters";
import { applyOpportunitySearch, opportunityListWhere } from "@/lib/repositories/opportunities-postgres";
import { UserError } from "@/lib/user-error";

// The columns of each file and the field each one shows, so a field a role or template hides is empty in
// the file as it is on screen. Score, audit and SLA columns were never individually configurable.
const EXPORT_FIELD_ALIASES: Record<FieldPermissionModule, Record<string, string>> = {
  leads: {
    "Lead Name": "name", Email: "email", Phone: "phone", "Phone Country Code": "phone", "Phone National Number": "phone", Company: "company",
    Status: "status", Source: "source", Owner: "ownerId", "Score (rules)": "score",
  },
  // Phone and Email follow the Leads setting (maskExportRows).
  opportunities: { Opportunity: "title", Amount: "amount", Priority: "priority", "Expected Close Date": "expectedCloseDate", Stage: "stageId", Owner: "ownerId" },
  activities: { Outcome: "outcome", Notes: "notes", "Due At": "dueAt", "Completed At": "completedAt", "Created By": "createdBy" },
  // The applications file masks its own rows (table-exports.ts).
  applications: {},
};

/**
 * Rows of a file as this person may see them. Opportunity and activity fields are hidden per type: each
 * row's "__typeId" says which; without one, a field hidden for any type is hidden. The linked lead's name
 * and the linked opportunity's title follow the rules of those records.
 */
export function maskExportRows(user: TenantUser, module: FieldPermissionModule, rows: Record<string, unknown>[]) {
  const aliases = Object.entries(EXPORT_FIELD_ALIASES[module]).filter(([, field]) => isFieldHidden(user, module, field));
  const leadHidden = module !== "leads" && isFieldHidden(user, "leads", "name");
  const phoneHidden = isFieldHidden(user, "leads", "phone"), emailHidden = isFieldHidden(user, "leads", "email");
  const titleHidden = module === "activities" && isFieldHidden(user, "opportunities", "title");
  const texts = module === "activities" ? ["Notes", "Lead", "Opportunity"] : module === "opportunities" ? ["Opportunity", "Lead"] : ["Lead Name", "Company"];
  if (!aliases.length && !leadHidden && !titleHidden && !phoneHidden && !emailHidden) return rows;
  return rows.map((row) => {
    const masked = { ...row };
    const typeId = "__typeId" in row ? (row.__typeId ? String(row.__typeId) : null) : undefined;
    for (const [alias, field] of aliases) if (alias in masked && isFieldHidden(user, module, field, module === "leads" ? null : typeId)) masked[alias] = null;
    if (leadHidden && "Lead" in masked) masked.Lead = null;
    if (module === "opportunities") {
      if (phoneHidden && "Phone" in masked) masked.Phone = null;
      if (emailHidden && "Email" in masked) masked.Email = null;
    }
    if (titleHidden && "Opportunity" in masked && isFieldHidden(user, "opportunities", "title", "__opportunityTypeId" in row ? (row.__opportunityTypeId ? String(row.__opportunityTypeId) : null) : undefined)) masked.Opportunity = null;
    for (const column of texts) {
      if (typeof masked[column] !== "string") continue;
      const text = masked[column] as string;
      masked[column] = hideContactsInText(user, phoneHidden && column === "Notes" ? stripCallNumberLines(text) ?? "" : text);
    }
    return masked;
  });
}

const withoutHelpers = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith("__")));

type TenantUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  isPartner?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  moduleEntitlements?: Record<string, string> | null;
};

export type ExportModuleName =
  | "LEADS"
  | "OPPORTUNITIES"
  | "ACTIVITIES"
  | "TASKS"
  | "PARTNERS"
  | "PAYOUTS"
  | "REPORTS"
  | "FORMS"
  | "AUDIT_LOGS"
  | "USERS";

type ExportRequestRow = {
  id: string;
  tenantId: string;
  userId: string;
  moduleName: ExportModuleName;
  exportType: string;
  status: string;
  filters: Record<string, unknown>;
  columns: string[];
  recordCount: number;
  fileObjectId: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  leaseExpiresAt?: string | null;
  attempts?: number;
};

type ExportFilterCondition = {
  field?: string;
  operator?: string;
  value?: unknown;
};

const EXPORT_MODULES = new Set<ExportModuleName>([
  "LEADS",
  "OPPORTUNITIES",
  "ACTIVITIES",
  "TASKS",
  "PARTNERS",
  "PAYOUTS",
  "REPORTS",
  "FORMS",
  "AUDIT_LOGS",
  "USERS",
]);

// Exports only workspace admins may request (checked when queued and again in the worker).
const ADMIN_ONLY_EXPORT_MODULES = new Set<ExportModuleName>(["USERS"]);
export function exportNeedsAdmin(user: TenantUser, moduleName: ExportModuleName) {
  return ADMIN_ONLY_EXPORT_MODULES.has(moduleName) && !user.isTenantAdmin && !user.isPlatformAdmin;
}

function ownerScoped(user: TenantUser) {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  return !!permissions?.isPartnerRole || permissions?.recordAccess === "OWN";
}

function isPartnerUser(user: TenantUser) {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  return !!user.isPartner || !!permissions?.isPartnerRole;
}

// Who may export what: the same rule as each module's own list screen. The partner list, payouts,
// users and the audit log are admin screens; partners may export only leads and opportunities in
// their own scope and their own payouts.
// The workspace modules an export needs are those of its part of the role: the one list in module-access.ts
// (workspaceModulesOf), which the Access check page reads too.
const EXPORT_ACCESS: Record<ExportModuleName, { permissionModule: string | null; adminOnly?: boolean; partnerAllowed?: boolean }> = {
  LEADS: { permissionModule: "leads", partnerAllowed: true },
  OPPORTUNITIES: { permissionModule: "opportunities", partnerAllowed: true },
  ACTIVITIES: { permissionModule: "activities" },
  TASKS: { permissionModule: "tasks" },
  PARTNERS: { permissionModule: "partners", adminOnly: true },
  PAYOUTS: { permissionModule: "payouts", adminOnly: true, partnerAllowed: true },
  REPORTS: { permissionModule: "reports" },
  FORMS: { permissionModule: "forms" },
  AUDIT_LOGS: { permissionModule: null, adminOnly: true },
  USERS: { permissionModule: null, adminOnly: true },
};

/** Why this person may not export this module, or null when they may. */
export function exportAccessDenial(user: TenantUser, moduleName: ExportModuleName): string | null {
  const rule = EXPORT_ACCESS[moduleName];
  const admin = !!(user.isTenantAdmin || user.isPlatformAdmin);
  const partner = isPartnerUser(user);
  if (partner && !rule.partnerAllowed) return "PARTNER";
  if (rule.adminOnly && !admin && !partner) return "ADMIN_ONLY";
  if (!user.isPlatformAdmin) {
    for (const key of workspaceModulesOf(rule.permissionModule)) {
      const status = user.moduleEntitlements?.[key];
      if (status === "DISABLED" || status === "SUSPENDED") return `MODULE_DISABLED:${key}`;
    }
  }
  if (rule.permissionModule && !canUseModule(user, rule.permissionModule, "read")) return `ROLE:${rule.permissionModule}`;
  // Permission template actions (16 Dec 2026): Export for leads. Opportunity and activity types the
  // template doesn't let this person export are left out of the file (fetchExportRows).
  if (moduleName === "LEADS" && !templateAllows(user as any, "leads", "export")) return "TEMPLATE:leads";
  return null;
}

// Opportunity / activity types whose Export the user's templates don't allow (left out of the file).
function excludeTemplateTypes(user: TenantUser, module: "opportunities" | "activities", clauses: string[], values: unknown[], column: string) {
  const denied = deniedTypeIds(user as any, module, "export");
  if (!denied.length) return;
  values.push(denied);
  clauses.push(`(${column} is null or ${column}::text <> all($${values.length}::text[]))`);
}

/** A drill-down's records, or a log that brings every call or disposition along. */
function listsLeads(filters: Record<string, unknown>) {
  return filters.reportKind === "INBUILT" && (normalizeExportObject(filters.reportFilters).records === "1" || ["call_log", "disposition_log"].includes(String(filters.reportKey)));
}

/** What the page of a designed report sent along: its dates, owner and team, and the figure whose records are wanted. */
function designedChoices(filters: Record<string, unknown>): URLSearchParams {
  const params = reportExportParams(filters.reportFilters);
  // Longer than the other choices may be, and never dropped in silence: the reader refuses one it can't read.
  const { show } = normalizeExportObject(filters.reportFilters);
  if (show !== undefined) params.set("show", String(show));
  return params;
}

/** A design that can't be read makes no file at all, so it is refused here already. `drill`: the records behind one figure. */
function designToExport(config: unknown, filters: Record<string, unknown>) {
  const design = readDesign(config);
  if (!design) throw new Error("EXPORT_NOT_ALLOWED");
  return { design, drill: designedChoices(filters).has("show") };
}

export async function assertExportAllowed(user: TenantUser, moduleName: ExportModuleName, filters: Record<string, unknown> = {}) {
  // A list with no export module of its own (cases, applications, calls) asks its own screen's rule.
  if (moduleName === "REPORTS" && filters.reportKind === "TABLE") {
    if (await tableExportDenial(user as any, filters)) throw new Error("EXPORT_NOT_ALLOWED");
    return;
  }
  if (exportAccessDenial(user, moduleName)) throw new Error("EXPORT_NOT_ALLOWED");
  // Files that list leads one by one need the template's Export for leads, like the leads file.
  if (moduleName === "REPORTS" && listsLeads(filters) && !templateAllows(user as any, "leads", "export")) throw new Error("EXPORT_NOT_ALLOWED");
  if (moduleName === "REPORTS" && filters.reportKind === "CUSTOM" && typeof filters.customReportId === "string") {
    const report = (await getCustomReportForTenant(user as any, filters.customReportId)) as any;
    if (!report) throw new Error("EXPORT_NOT_ALLOWED"); // not theirs to open: refuse now rather than make a file that fails
    // Its lists name records one by one, and so does the file behind one of its figures (`show`).
    const designed = report.config?.design ? designToExport(report.config, filters) : null;
    if (designed && !mayExportRecords(user as any, designExportRecords(designed.design, designed.drill))) throw new Error("EXPORT_NOT_ALLOWED");
    const definition = report.config?.queryDefinition;
    if (definition?.root && !mayExportRecords(user as any, [definition.root, ...(Array.isArray(definition.fields) ? definition.fields : []).map((field: any) => field?.object)])) throw new Error("EXPORT_NOT_ALLOWED");
  }
  // The cycle finance file lists every partner's payout; a partner may only export their own rows.
  if (moduleName === "PAYOUTS" && filters.exportScope === "CYCLE_FINANCE" && isPartnerUser(user)) throw new Error("EXPORT_NOT_ALLOWED");
  if (moduleName === "PAYOUTS" && isPartnerUser(user)) {
    // Loaded on demand: payouts.ts imports this file's neighbours, so a static import would cycle.
    const { canCurrentUserAccessPayoutModule } = await import("@/lib/server/payouts");
    if (!(await canCurrentUserAccessPayoutModule(user as any))) throw new Error("EXPORT_NOT_ALLOWED");
  }
}

function csvValue(value: unknown, timeZone: string) {
  if (value === null || value === undefined) return "";
  const formattedValue = formatExportDateValue(value, timeZone);
  const raw = typeof formattedValue === "object" ? JSON.stringify(formattedValue) : String(formattedValue);
  // Text a spreadsheet would run as a formula is written as text; numbers and phones are untouched.
  const text = typeof value === "string" ? neutralizeSpreadsheetFormula(raw) : raw;
  return text !== raw || /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: Record<string, unknown>[], timeZone: string) {
  if (!rows.length) return "";
  const headers = Object.keys(rows[0]);
  return [headers.map((header) => csvValue(header, timeZone)).join(","), ...rows.map((row) => headers.map((header) => csvValue(row[header], timeZone)).join(","))].join("\n");
}

function csvRowCount(csv: string) {
  const trimmed = csv.trim();
  if (!trimmed) return 0;
  return Math.max(0, trimmed.split(/\r?\n/).length - 1);
}

// A report with several tables is one CSV: each table under its own name, with an empty line between.
export function reportCsv(sheets: ReportSheet[], timeZone: string) {
  if (sheets.length === 1) return toCsv(sheets[0].rows, timeZone);
  return sheets.map((sheet) => `${csvValue(sheet.title, timeZone)}\n${toCsv(sheet.rows, timeZone)}`).join("\n\n");
}

// Gap checklist Module 17, item 19 (scheduled extracts): XLSX export. exceljs is a genuinely
// new dependency (no spreadsheet-writing library existed anywhere in this codebase before this)
// -- added specifically for this, since hand-rolling a correct OOXML/SpreadsheetML writer would
// be a much larger, more error-prone undertaking than using an established library for what is,
// at its core, a flat-table export.
export async function toXlsxBuffer(rows: Record<string, unknown>[], timeZone: string): Promise<Buffer> {
  return sheetsToXlsxBuffer([{ title: "Report", rows }], timeZone);
}

// Excel allows 31 characters in a sheet's name, none of []:*?/\\, and no two sheets with one name.
function sheetNames(sheets: ReportSheet[]) {
  const used = new Set<string>();
  return sheets.map(({ title }) => {
    const given = title.replace(/[[\]:*?/\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31).replace(/^'+|'+$/g, "").trim() || "Report";
    // Excel keeps the name History for itself.
    const base = given.toLowerCase() === "history" ? "History list" : given;
    let name = base;
    for (let copy = 2; used.has(name.toLowerCase()); copy += 1) name = `${base.slice(0, 27)} (${copy})`;
    used.add(name.toLowerCase());
    return name;
  });
}

export async function sheetsToXlsxBuffer(sheets: ReportSheet[], timeZone: string): Promise<Buffer> {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  const names = sheetNames(sheets.length ? sheets : [{ title: "Report", rows: [] }]);
  for (const [index, name] of names.entries()) {
    const rows = sheets[index]?.rows ?? [];
    const sheet = workbook.addWorksheet(name);
    if (!rows.length) continue;
    const headers = Object.keys(rows[0]);
    sheet.addRow(headers);
    for (const row of rows) {
      sheet.addRow(headers.map((header) => {
        const value = row[header];
        if (value === null || value === undefined) return "";
        const formatted = formatExportDateValue(value, timeZone);
        return typeof formatted === "object" ? JSON.stringify(formatted) : formatted;
      }));
    }
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer as ArrayBuffer);
}

function tenantClause(user: TenantUser, values: unknown[], alias = "") {
  if (!user.tenantId) return "false";
  values.push(String(user.tenantId));
  return `${alias ? `${alias}.` : ""}"tenantId"::text = $${values.length}`;
}

type ExportFilterGroup = { logic: "AND" | "OR"; conditions: ExportFilterCondition[] };

// WP09 (F12): returns GROUPS, each with its own AND/OR logic intact -- previously this flattened
// every group's conditions into one flat array and the caller ANDed all of them together
// unconditionally, silently discarding any group the user configured as "Match ANY (OR)". A
// nested export filter now compiles with the exact same group structure the list/view surface
// already respects (see buildGroupedFilterClause in query-filters.ts), so "exporting a view
// exports the actual view" holds for group logic too, not just which fields/values are present.
export function filterGroups(filters: Record<string, unknown> | unknown[] | null | undefined): ExportFilterGroup[] {
  const urlFilters = !Array.isArray(filters) ? filters?.urlFilters : undefined;
  const parsed = urlFilters && typeof urlFilters === "string" ? (() => {
    try {
      return JSON.parse(urlFilters);
    } catch {
      return null;
    }
  })() : null;
  const source: any = Array.isArray(parsed) ? parsed : filters;
  const rawGroups: any[] = Array.isArray(source) ? source : Array.isArray(source?.conditions) ? [source] : [];
  return rawGroups
    .map((group) => ({
      logic: group?.logic === "OR" ? ("OR" as const) : ("AND" as const),
      conditions: Array.isArray(group?.conditions) ? (group.conditions as ExportFilterCondition[]) : [],
    }))
    .filter((group) => group.conditions.length > 0);
}

function addMappedCondition(
  clauses: string[],
  values: unknown[],
  condition: ExportFilterCondition,
  columnMap: Map<string, string>,
) {
  if (!condition.field) return;
  const column = columnMap.get(condition.field);
  if (!column) return;
  const operator = condition.operator || "equals";
  if (operator === "equals") {
    if (Array.isArray(condition.value)) {
      values.push(condition.value.map(String));
      clauses.push(`${column}::text = any($${values.length}::text[])`);
      return;
    }
    values.push(condition.value);
    clauses.push(`${column} = $${values.length}`);
  } else if (operator === "not_equals") {
    if (Array.isArray(condition.value)) {
      values.push(condition.value.map(String));
      clauses.push(`${column}::text <> all($${values.length}::text[])`);
      return;
    }
    values.push(condition.value);
    clauses.push(`${column} <> $${values.length}`);
  } else if (operator === "in" && Array.isArray(condition.value)) {
    values.push(condition.value.map(String));
    clauses.push(`${column}::text = any($${values.length}::text[])`);
  } else if (operator === "not_in" && Array.isArray(condition.value)) {
    values.push(condition.value.map(String));
    clauses.push(`${column}::text <> all($${values.length}::text[])`);
  } else if (operator === "contains" && typeof condition.value === "string") {
    values.push(`%${condition.value}%`);
    clauses.push(`${column} ilike $${values.length}`);
  } else if (operator === "greater_than") {
    values.push(condition.value);
    clauses.push(`${column} > $${values.length}`);
  } else if (operator === "less_than") {
    values.push(condition.value);
    clauses.push(`${column} < $${values.length}`);
  } else if (operator === "gte") {
    values.push(condition.value);
    clauses.push(`${column} >= $${values.length}`);
  } else if (operator === "lte") {
    values.push(condition.value);
    clauses.push(`${column} <= $${values.length}`);
  }
}

export function applyMappedConditions(
  clauses: string[],
  values: unknown[],
  filters: Record<string, unknown> | unknown[] | null | undefined,
  columnMap: Map<string, string>,
) {
  for (const group of filterGroups(filters)) {
    const groupClauses: string[] = [];
    for (const condition of group.conditions) {
      addMappedCondition(groupClauses, values, condition, columnMap);
    }
    if (!groupClauses.length) continue;
    clauses.push(groupClauses.length === 1 ? groupClauses[0] : `(${groupClauses.join(` ${group.logic} `)})`);
  }
}

// The lead and opportunity files use the lists' own filters, so the file holds the rows the list
// showed. A second set of field names here had missed several (stage outcome, tags, closed date,
// owner's team), and a condition it didn't know was left out, which widened the file.
async function applyListFilters(
  clauses: string[],
  values: unknown[],
  filters: Record<string, unknown>,
  alias: string,
  table: string,
  listWhere: (groups: ExportFilterGroup[], search: string) => Promise<{ sql: string; values: unknown[] }>,
) {
  const groups = filterGroups(filters);
  const search = typeof filters.q === "string" ? filters.q.trim() : "";
  if (!groups.length && !search) return;
  const where = await listWhere(groups, search);
  const offset = values.length;
  values.push(...where.values);
  clauses.push(`${alias}.id in (select id from ${table} ${where.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`)})`);
}

function normalizeExportObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function selectedExportIds(filters: Record<string, unknown> | null | undefined) {
  const normalized = normalizeExportObject(filters);
  if (!Array.isArray(normalized.selectedIds)) return [];
  return Array.from(new Set(normalized.selectedIds.map((id) => String(id)).filter(Boolean))).slice(0, EXPORT_ROW_LIMIT);
}

function applySelectedExportIds(
  clauses: string[],
  values: unknown[],
  filters: Record<string, unknown> | null | undefined,
  alias: string,
) {
  const ids = selectedExportIds(filters);
  if (!ids.length) return;
  values.push(ids);
  clauses.push(`${alias}.id::text = any($${values.length}::text[])`);
}

// Custom fields as extra export columns, headed by their labels, after the built-in ones. Rows
// carry their record id (and opportunity type) as "__id"/"__typeId" until here; values hidden
// from this user by a permission template are left empty.
async function appendCustomFieldColumns(user: TenantUser, object: "LEAD" | "OPPORTUNITY", rows: Record<string, unknown>[]) {
  const strip = (row: Record<string, unknown>) => {
    const { __id, __typeId, ...rest } = row;
    void __id; void __typeId;
    return rest;
  };
  if (!user.tenantId || !rows.length) return rows.map(strip);
  const definitions = await query<{ key: string; label: string; type: string | null; entityTypeId: string | null }>(
    `select fd.key, fd.label, fd.type, fd."entityTypeId" from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."isActive" = true and fd."deletedAt" is null
      order by fd."order" asc, fd."createdAt" asc`,
    [user.tenantId, object === "LEAD" ? "lead" : "opportunity"],
  );
  if (!definitions.length) return rows.map(strip);
  const values = await loadCustomFieldValues(user.tenantId, object, rows.map((row) => String(row.__id)));
  const existing = new Set(Object.keys(strip(rows[0])));
  const header = (label: string) => (existing.has(label) ? `${label} (custom)` : label);
  const permissionModule = object === "LEAD" ? "leads" : "opportunities";
  return rows.map((row) => {
    const permissions = fieldPermissionMap(user, permissionModule, row.__typeId ? String(row.__typeId) : null);
    const own = values.get(String(row.__id)) ?? {};
    const extra: Record<string, unknown> = {};
    for (const field of definitions) {
      const value = permissions[field.key] === "hidden" ? null : own[field.key];
      extra[header(field.label)] = Array.isArray(value) ? value.join(", ") : String(field.type).toUpperCase() === "PHONE" ? phoneExportText(value) : value ?? null;
      if (String(field.type).toUpperCase() === "PHONE") {
        const parts = value == null ? null : phonePartsOfStored(value);
        extra[header(`${field.label} Country Code`)] = phonePartExportText(parts?.phoneCountryCode);
        extra[header(`${field.label} National Number`)] = phonePartExportText(parts?.phoneNational);
      }
    }
    return { ...strip(row), ...extra };
  });
}

// Exported for scripts/custom-fields-smoke.ts; the export job is the only other caller.
export async function fetchExportRows(user: TenantUser, moduleName: ExportModuleName, filters: Record<string, unknown> = {}, limit = EXPORT_ROW_LIMIT) {
  filters = normalizeExportObject(filters);
  const values: unknown[] = [];
  const own = ownerScoped(user);

  if (moduleName === "LEADS") {
    const clauses = [tenantClause(user, values, "l")];
    // F03 fix (WP04): the export path had its own separate OWN-vs-everything-else check,
    // exactly like leads-postgres.ts did before that fix -- "TEAM Records" fell through to an
    // unrestricted tenant-wide export. Reuses the same shared record-scope.ts module (aliased
    // to "l" since this query joins User/RecordScore, which would make an unqualified
    // "ownerId"/"tenantId" reference ambiguous).
    // Stored model scores are kept but not exported while model scoring is off.
    const modelScores = isModelScoringEnabled();
    const leadsTenantIdParam = user.tenantId ? values.length : null;
    applyRecordScopeClause(clauses, values, user, "LEAD", leadsTenantIdParam, "l");
    applySelectedExportIds(clauses, values, filters, "l");
    await applyListFilters(clauses, values, filters, "l", '"Lead"', async (groups, search) => applyLeadSearch(await leadListWhere(user as any, groups), search, user as any));
    // A lead list's page: its members (or, for a smart list, the leads its filters match).
    const leadListId = typeof filters.leadListId === "string" ? filters.leadListId : "";
    if (leadListId) {
      const audience = await leadAudienceForList(user as any, leadListId);
      if (!audience) throw new Error("LEAD_LIST_NOT_FOUND");
      const where = await leadAudienceWhere(user as any, audience);
      const offset = values.length;
      values.push(...where.values);
      clauses.push(`l.id in (select id from "Lead" ${where.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`)})`);
    }
    values.push(limit);
    const leadScoreColumns = modelScores
      ? `rs."scoreBand" as "Predictive Score Band", rs."conversionProbability" as "Conversion Probability",
              rs.confidence as "Score Confidence", rs."stallRisk" as "Stall Risk",
              rs."expectedResponseLikelihood" as "Response Likelihood", rs."duplicateRisk" as "Duplicate Risk",
              rs."staleRisk" as "Stale Risk", rs."nextBestAction" as "Recommended Next Action",`
      : "";
    const leadScoreJoin = modelScores ? `left join "RecordScore" rs on rs."tenantId" = l."tenantId" and rs."recordType" = 'LEAD' and rs."recordId" = l.id` : "";
    const leadRows = await query<Record<string, unknown>>(
      `select l.name as "Lead Name", l.email as "Email", l.phone as "Phone", l."phoneCountryCode" as "Phone Country Code", l."phoneNational" as "Phone National Number", l.company as "Company",
              l.status as "Status", l.source as "Source", owner.name as "Owner", l.score as "Score (rules)",
              ${leadScoreColumns}
              l."createdAt" as "Created At", l.id as "__id"
       from "Lead" l
       left join "User" owner on owner.id = l."ownerId"
       ${leadScoreJoin}
       where ${clauses.join(" and ")}
       order by l."createdAt" desc
       limit $${values.length}`,
      values,
    );
    const textLeadRows = leadRows.map((row) => ({
      ...row,
      Phone: phoneExportText(row.Phone),
      "Phone Country Code": phonePartExportText(row["Phone Country Code"] as string | null),
      "Phone National Number": phonePartExportText(row["Phone National Number"] as string | null),
    }));
    return appendCustomFieldColumns(user, "LEAD", maskExportRows(user, "leads", textLeadRows));
  }

  if (moduleName === "OPPORTUNITIES") {
    const clauses = [tenantClause(user, values, "o")];
    // F03 fix (WP04): same reasoning as the LEADS branch above.
    const modelScores = isModelScoringEnabled();
    const oppsTenantIdParam = user.tenantId ? values.length : null;
    applyRecordScopeClause(clauses, values, user, "OPPORTUNITY", oppsTenantIdParam, "o");
    excludeTemplateTypes(user, "opportunities", clauses, values, 'o."opportunityTypeId"');
    applySelectedExportIds(clauses, values, filters, "o");
    const opportunityTypeId = typeof filters.opportunityTypeId === "string" ? filters.opportunityTypeId : null;
    if (opportunityTypeId) {
      values.push(opportunityTypeId);
      clauses.push(`o."opportunityTypeId" = $${values.length}`);
    }
    await applyListFilters(clauses, values, filters, "o", '"Opportunity"', async (groups, search) => applyOpportunitySearch(await opportunityListWhere(user as any, groups), search, user as any));
    values.push(limit);
    const opportunityScoreColumns = modelScores
      ? `rs."scoreBand" as "Predictive Score Band", rs."winProbability" as "Win Probability",
              rs.confidence as "Score Confidence", rs."stallRisk" as "Stall Risk",
              rs."expectedCloseRisk" as "Expected Close Risk", rs."nextBestAction" as "Recommended Next Action",
              rs."suggestedCloseDate" as "Suggested Close Date",`
      : "";
    const opportunityScoreJoin = modelScores ? `left join "RecordScore" rs on rs."tenantId" = o."tenantId" and rs."recordType" = 'OPPORTUNITY' and rs."recordId" = o.id` : "";
    const opportunityRows = await query<Record<string, unknown>>(
      `select o.title as "Opportunity", l.name as "Lead", l.phone as "Phone", l.email as "Email", ot.name as "Opportunity Type",
              sd.name as "Stage", o.amount as "Amount", o.priority as "Priority",
              owner.name as "Owner", o."expectedCloseDate" as "Expected Close Date",
              ${opportunityScoreColumns}
              o."createdAt" as "Created At",
              o.id as "__id", o."opportunityTypeId" as "__typeId"
       from "Opportunity" o
       left join "Lead" l on l.id = o."leadId" and l."deletedAt" is null
       left join "OpportunityType" ot on ot.id = o."opportunityTypeId"
       left join "StageDefinition" sd on sd.id = o."stageId"
       left join "User" owner on owner.id = o."ownerId"
       ${opportunityScoreJoin}
       where ${clauses.join(" and ")}
       order by o."createdAt" desc
       limit $${values.length}`,
      values,
    );
    return appendCustomFieldColumns(user, "OPPORTUNITY", maskExportRows(user, "opportunities", opportunityRows));
  }

  if (moduleName === "ACTIVITIES") {
    const clauses = [tenantClause(user, values, "a")];
    // Same rule as the Activities list: OWN/TEAM users see an activity only when its linked lead
    // or opportunity is one they can see.
    applyActivityScopeClause(clauses, values, user as any, user.tenantId ? values.length : null, "a");
    excludeTemplateTypes(user, "activities", clauses, values, 'a."typeId"');
    applySelectedExportIds(clauses, values, filters, "a");
    const selectedActivityTypeId = typeof filters.selectedActivityTypeId === "string" ? filters.selectedActivityTypeId : null;
    if (selectedActivityTypeId) {
      values.push(selectedActivityTypeId);
      clauses.push(`a."typeId" = $${values.length}`);
    }
    await applyListFilters(clauses, values, filters, "a", '"Activity"', async (groups, search) => applyActivitySearch(activityListWhere(user as any, await substituteUserTokens(groups as any, user as any)), search, user as any));
    const [activityLeadName, activityDealTitle] = [leadNameSql(user as any, values, "l"), openColumnSql(user as any, values, "OPPORTUNITY", "o", "title")];
    values.push(limit);
    const activityRows = await query<Record<string, unknown>>(
      `select at.name as "Activity Type", ${activityLeadName} as "Lead", ${activityDealTitle} as "Opportunity",
              a.outcome as "Outcome", ${readableNotesSql(user as any, "a.notes", "a", TEXT_LEFT_OUT_SQL)} as "Notes", a."dueAt" as "Due At",
              a."completedAt" as "Completed At", a."slaStatus" as "SLA Status",
              creator.name as "Created By", a."createdAt" as "Created At",
              a."typeId" as "__typeId", o."opportunityTypeId" as "__opportunityTypeId", a."leadId" as "__leadId", a."opportunityId" as "__opportunityId"
       from "Activity" a
       left join "ActivityType" at on at.id = a."typeId"
       left join "Lead" l on l.id = a."leadId"
       left join "Opportunity" o on o.id = a."opportunityId"
       left join "User" creator on creator.id = a."createdBy"
       where ${clauses.join(" and ")}
       order by a."createdAt" desc
       limit $${values.length}`,
      values,
    );
    // A call's numbers stay out of the notes when its lead can't be opened, as in the list.
    const readable = await withoutClosedNumbers(user as any, activityRows.map((row) => ({ leadId: row.__leadId, opportunityId: row.__opportunityId, notes: row.Notes })));
    const activitiesShown = activityRows.map((row, index) => ({ ...row, Notes: readable[index].notes }));
    return maskExportRows(user, "activities", activitiesShown).map(withoutHelpers);
  }

  if (moduleName === "TASKS") {
    const clauses = [tenantClause(user, values, "t")];
    // Own / Team / All, the same rule as the Tasks list (it was Own-or-everything here too).
    applyTaskScopeClause(clauses, values, user, user.tenantId ? values.length : null, "t");
    applySelectedExportIds(clauses, values, filters, "t");
    for (const [field, column] of [
      ["status", "status"],
      ["priority", "priority"],
      ["ownerId", "ownerId"],
      ["leadId", "leadId"],
      ["opportunityId", "opportunityId"],
      ["activityId", "activityId"],
    ] as const) {
      const value = filters[field];
      if (typeof value === "string" && value) {
        values.push(value);
        clauses.push(`t."${column}" = $${values.length}`);
      }
    }
    // A view of tasks sends its filters as groups; its search is handled below, as for the Tasks page.
    await applyListFilters(clauses, values, { urlFilters: filters.urlFilters }, "t", '"Task"', (groups) => taskListWhere(user as any, groups));
    const due = typeof filters.due === "string" ? filters.due : null;
    const now = new Date();
    if (due === "overdue") {
      values.push(now.toISOString());
      clauses.push(`t."dueAt" < $${values.length} and t.status not in ('COMPLETED', 'CANCELLED')`);
    } else if (due === "today") {
      // The workspace's today, as on the Tasks page.
      const today = await getTenantTodayRange(user.tenantId);
      values.push(today.start, today.end);
      clauses.push(`t."dueAt" >= $${values.length - 1} and t."dueAt" < $${values.length} and t.status not in ('COMPLETED', 'CANCELLED')`);
    } else if (due === "upcoming") {
      values.push(now.toISOString());
      clauses.push(`t."dueAt" >= $${values.length} and t.status not in ('COMPLETED', 'CANCELLED')`);
    } else if (due === "completed") {
      clauses.push("t.status = 'COMPLETED'");
    }
    // The Tasks page's "Open" view and search, so the export matches what is on screen.
    if (filters.open === true) clauses.push("t.status in ('OPEN', 'IN_PROGRESS')");
    const search = typeof filters.q === "string" ? filters.q.trim() : "";
    if (search && mayBeHiddenNumber(user, search)) clauses.push("false");
    else if (search) {
      values.push(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
      clauses.push(`(${searchableText(user, "t.title", 't."leadId"')} ilike $${values.length} or ${searchableText(user, "coalesce(t.description, '')", 't."leadId"')} ilike $${values.length})`);
    }
    const [taskLeadName, taskDealTitle] = [leadNameSql(user as any, values, "l"), openColumnSql(user as any, values, "OPPORTUNITY", "o", "title")];
    values.push(limit);
    const taskRows = await query<Record<string, unknown>>(
      `select t.title as "Task", t.status as "Status", t.priority as "Priority",
              owner.name as "Owner", ${taskLeadName} as "Lead", ${taskDealTitle} as "Opportunity",
              t."dueAt" as "Due At", t."completedAt" as "Completed At", t."createdAt" as "Created At",
              o."opportunityTypeId" as "__opportunityTypeId", l.name as "__leadName"
       from "Task" t
       left join "User" owner on owner.id = t."ownerId"
       left join "Lead" l on l.id = t."leadId"
       left join "Opportunity" o on o.id = t."opportunityId"
       where ${clauses.join(" and ")}
       order by t."createdAt" desc
       limit $${values.length}`,
      values,
    );
    const leadNameHidden = isFieldHidden(user, "leads", "name");
    return taskRows.map((row) => {
      const opportunityHidden = isFieldHidden(user, "opportunities", "title", row.__opportunityTypeId ? String(row.__opportunityTypeId) : null);
      return withoutHelpers({ ...row, Task: hideLeadInText(user, row.Task as string | null, row.__leadName as string | null), Lead: leadNameHidden ? null : hideContactsInText(user, row.Lead as string | null), Opportunity: opportunityHidden ? null : hideContactsInText(user, row.Opportunity as string | null) });
    });
  }

  if (moduleName === "PARTNERS") {
    const clauses = [tenantClause(user, values, "p")];
    applySelectedExportIds(clauses, values, filters, "p");
    values.push(limit);
    return query<Record<string, unknown>>(
      `select u.name as "Partner User", u.email as "Email", po.name as "Partner Organization",
              p.status as "Status", p."partnerLoginRole" as "Login Role",
              p."canAccessPayouts" as "Payout Access", p."createdAt" as "Created At"
       from "PartnerProfile" p
       left join "User" u on u.id = p."userId"
       left join "PartnerOrganization" po on po.id = p."partnerOrganizationId"
       where ${clauses.join(" and ")}
       order by p."createdAt" desc
       limit $${values.length}`,
      values,
    );
  }

  if (moduleName === "USERS") {
    // Admin-only (exportNeedsAdmin). The two phone parts appear in exports only.
    const clauses = [tenantClause(user, values, "u"), 'u."deletedAt" is null'];
    applySelectedExportIds(clauses, values, filters, "u");
    values.push(limit);
    const userRows = await query<Record<string, unknown>>(
      `select u.name as "Name", u.email as "Email", r.name as "Role", t.name as "Team", m.name as "Manager",
              case when u.status = 'ACTIVE' then 'Active' else 'Deactivated' end as "Status",
              (select max(s."createdAt") from "UserSession" s where s."userId" = u.id and s."isImpersonation" = false) as "Last Sign-in",
              u."createdAt" as "Created At",
              u.phone as "Phone", u."phoneCountryCode" as "Phone Country Code", u."phoneNational" as "Phone National Number",
              case when coalesce((r.permissions->>'isPartnerRole')::boolean, false)
                     or exists (select 1 from "PartnerProfile" pp where pp."userId" = u.id) then 'Yes' else 'No' end as "Partner"
       from "User" u
       left join "Role" r on r.id = u."roleId"
       left join "Team" t on t.id::text = u."teamId"::text
       left join "User" m on m.id = u."managerId" and m."tenantId" = u."tenantId"
       where ${clauses.join(" and ")}
       order by u."createdAt" desc
       limit $${values.length}`,
      values,
    );
    return userRows.map((row): Record<string, unknown> => ({
      ...row,
      Phone: phoneExportText(row.Phone),
      "Phone Country Code": phonePartExportText(row["Phone Country Code"] as string | null),
      "Phone National Number": phonePartExportText(row["Phone National Number"] as string | null),
    }));
  }

  if (moduleName === "PAYOUTS") {
    const clauses = [tenantClause(user, values, "p")];
    applySelectedExportIds(clauses, values, filters, "p");
    if (own) {
      values.push(user.id);
      clauses.push(`(
        pp."userId" = $${values.length}
        or pp."partnerOrganizationId" in (
          select "partnerOrganizationId"
          from "PartnerProfile"
          where "userId" = $${values.length}
            and "partnerOrganizationId" is not null
        )
      )`);
    }
    values.push(limit);
    return query<Record<string, unknown>>(
      `select po.name as "Partner Organization", u.name as "Partner User", p.status as "Status",
              p."totalCommissionAmount" as "Amount", p."isHeld" as "Held",
              p."holdReason" as "Hold Reason", p."createdAt" as "Created At"
       from "Payout" p
       left join "PartnerProfile" pp on pp."userId" = p."partnerId"
       left join "User" u on u.id = pp."userId"
       left join "PartnerOrganization" po on po.id = p."partnerOrganizationId"
       where ${clauses.join(" and ")}
       order by p."createdAt" desc
       limit $${values.length}`,
      values,
    );
  }

  if (moduleName === "AUDIT_LOGS") {
    // "Evidence export" (gap checklist: "audit review workflows") -- routes through the same
    // ExportRequest/QUEUED/CSV pipeline as every other module, so an audit-log export is
    // itself tracked (who exported what, when) exactly as rigorously as a lead/opportunity
    // export -- compliance evidence shouldn't be less accountable than ordinary record data.
    const clauses = [tenantClause(user, values, "a")];
    applySelectedExportIds(clauses, values, filters, "a");
    applyMappedConditions(clauses, values, filters, new Map([
      ["action", "a.action"],
      ["userId", `a."userId"`],
      ["entityType", `a."entityType"`],
      ["reviewStatus", `a."reviewStatus"`],
      ["createdAt", `a."createdAt"`],
    ]));
    if (filters.flagged === true) clauses.push("a.flagged = true");
    if (filters.legalHold === true) clauses.push(`a."legalHold" = true`);
    values.push(limit);
    return query<Record<string, unknown>>(
      `select a."createdAt" as "Timestamp", u.name as "User", u.email as "User Email",
              a.action as "Action", a."entityType" as "Entity Type", a."entityId" as "Entity ID",
              a."reviewStatus" as "Review Status", a.flagged as "Flagged", a."flagReason" as "Flag Reason",
              a."legalHold" as "Legal Hold"
       from "AuditLog" a
       left join "User" u on u.id = a."userId"
       where ${clauses.join(" and ")}
       order by a."createdAt" desc
       limit $${values.length}`,
      values,
    );
  }

  if (moduleName === "REPORTS") {
    // Only reports this person can see (decided 2026-10-03); this list also selected two columns
    // that don't exist ("reportType", "isShared"), so it failed every time.
    const clauses = [tenantClause(user, values, "r"), `r."chartType" is distinct from 'SAVED_VIEW'`, `r."deletedAt" is null`];
    clauses.push(customReportVisibilityClause(user as any, values, "r"));
    applySelectedExportIds(clauses, values, filters, "r");
    values.push(limit);
    return query<Record<string, unknown>>(
      `select r.name as "Report", r.description as "Description", r.module as "Type",
              r."chartType" as "Chart", case when r."isPublic" then 'Everyone' else 'Only owner' end as "Shared with",
              r."createdAt" as "Created At"
       from "CustomReport" r
       where ${clauses.join(" and ")}
       order by r."createdAt" desc
       limit $${values.length}`,
      values,
    );
  }

  // The forms list, as its page shows it (forms-postgres.ts formatFormRecord): archived forms are left out.
  const clauses = [tenantClause(user, values, "f"), `f."deletedAt" is null`];
  applySelectedExportIds(clauses, values, filters, "f");
  const search = typeof filters.search === "string" ? filters.search.trim() : "";
  if (search) {
    values.push(`%${search}%`);
    clauses.push(`f.name ilike $${values.length}`);
  }
  const submissionScope = andWhere(values, linkedRecordScope(user as any, "s")); // the count its page shows this person
  values.push(limit);
  return query<Record<string, unknown>>(
    `select f.name as "Form", f.description as "Description",
            case when coalesce(f."publishedVersion", 0) = 0 then 'Draft' when f."isActive" then 'Live' else 'Off' end as "Status",
            (select string_agg(initcap(replace(place, '_', ' ')), ', ')
               from jsonb_array_elements_text(case when jsonb_typeof(f.config::jsonb -> 'placements') = 'array' then f.config::jsonb -> 'placements' else '[]'::jsonb end) place) as "Shown on",
            (select count(*)::int from "FormSubmission" s where s."tenantId" = f."tenantId" and s."formId" = f.id${submissionScope}) as "Submissions",
            f."createdAt" as "Created At"
     from "Form" f
     where ${clauses.join(" and ")}
     order by f."createdAt" desc
     limit $${values.length}`,
    values,
  );
}

/** A report's sheets as the kind of file that was asked for. */
async function reportFile({ title, sheets, cut = null }: { title: string; sheets: ReportSheet[]; cut?: ExportCut | null }, exportType: string, filenamePrefix: string, timeZone: string) {
  const recordCount = sheets.reduce((count, sheet) => count + sheet.rows.length, 0);
  if (exportType === "XLSX") {
    const buffer = await sheetsToXlsxBuffer(sheets, timeZone);
    return { buffer, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: "xlsx", recordCount, filenamePrefix, cut };
  }
  if (exportType === "PDF") {
    const { renderReportPdf } = await import("@/lib/server/report-pdf");
    const buffer = await renderReportPdf({ title, generatedAt: new Date().toISOString(), timeZone, sheets });
    return { buffer, contentType: "application/pdf", extension: "pdf", recordCount, filenamePrefix, cut };
  }
  return { csv: reportCsv(sheets, timeZone), recordCount, filenamePrefix, cut };
}

async function fetchExportContent(
  user: TenantUser,
  moduleName: ExportModuleName,
  rawFilters: Record<string, unknown> = {},
  rawMetadata: Record<string, unknown> = {},
) {
  const filters = normalizeExportObject(rawFilters);
  const metadata = normalizeExportObject(rawMetadata);
  const exportScope = typeof metadata.exportScope === "string" ? metadata.exportScope : "FULL_VIEW";
  if ((exportScope === "SELECTED" || exportScope === "CURRENT_PAGE") && selectedExportIds(filters).length === 0) {
    throw new Error("EXPORT_SCOPE_SELECTION_EMPTY");
  }
  const timeZone = await getTenantTimeZone(user.tenantId);
  if (moduleName === "REPORTS" && filters.reportKind === "CUSTOM" && typeof filters.customReportId === "string") {
    const { designedReportSheets } = await import("@/lib/server/designed-reports");
    const exportType = String(metadata.exportType ?? "CSV").toUpperCase();
    const designed = await designedReportSheets(user as any, filters.customReportId, designedChoices(filters), timeZone, exportType === "PDF" ? "words" : "data");
    const built = designed ? null : await exportCustomReportFileForTenant(user as any, filters.customReportId);
    // The report may have been changed since the file was asked for: one that now has a column that needs
    // approval waits for it. Looked at after the rows were read, so a change in between is seen too.
    const known = new Set(Array.isArray(metadata.sensitiveColumns) ? metadata.sensitiveColumns : []);
    if ((await sensitiveColumnsForExport(user.tenantId!, "REPORTS", filters)).some((column) => !known.has(column))) throw new Error("This report was changed after the file was asked for, and it now has information that needs approval. Export it again.");
    if (designed) return reportFile(designed, exportType, "saved-report", timeZone);
    const { csv, partial } = built!;
    const { REPORT_ROW_CAP } = await import("@/lib/server/reporting-query");
    return { csv, recordCount: csvRowCount(csv), filenamePrefix: "custom-report", cut: partial ? { kind: "records" as const, most: REPORT_ROW_CAP } : null };
  }
  if (moduleName === "REPORTS" && filters.reportKind === "INBUILT" && typeof filters.reportKey === "string") {
    const filenamePrefix = filters.reportKey.replace(/[^a-z0-9_-]/gi, "-").toLowerCase();
    // XLSX/PDF (gap checklist Module 17, item 19) are only wired up for inbuilt reports --
    // every other export path below stays CSV-only, unchanged from before this.
    const exportType = String(metadata.exportType ?? "CSV").toUpperCase();
    // `cut`: a list of call records that went on past what one file holds.
    const report = await reportExportSheets(user as any, filters.reportKey, filters.reportFilters, timeZone, exportType === "PDF" ? "words" : "data");
    return reportFile(report, exportType, filenamePrefix, timeZone);
  }
  if (moduleName === "REPORTS" && filters.reportKind === "TABLE") {
    const { title, rows, cut } = await fetchTableExport(user as any, filters, timeZone);
    const filenamePrefix = title.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    if (String(metadata.exportType ?? "CSV").toUpperCase() === "XLSX") {
      return { buffer: await sheetsToXlsxBuffer([{ title, rows }], timeZone), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: "xlsx", recordCount: rows.length, filenamePrefix, cut };
    }
    return { csv: toCsv(rows, timeZone), recordCount: rows.length, filenamePrefix, cut };
  }
  if (moduleName === "FORMS" && filters.exportScope === "SUBMISSIONS" && typeof filters.formId === "string") {
    const csv = await exportFormSubmissionsForTenant(user as any, filters.formId);
    return { csv, recordCount: csvRowCount(csv), filenamePrefix: "form-submissions" };
  }
  if (moduleName === "PAYOUTS" && filters.exportScope === "CYCLE_FINANCE" && typeof filters.payoutCycleId === "string") {
    if (isPartnerUser(user)) throw new Error("EXPORT_NOT_ALLOWED");
    const csv = await generateCycleFinanceCsv(user as any, filters.payoutCycleId);
    return { csv, recordCount: csvRowCount(csv), filenamePrefix: "payout-cycle" };
  }

  // One row more than a file holds shows whether anything was left out.
  const { rows, cut } = withinRowLimit(await fetchExportRows(user, moduleName, filters, EXPORT_ROW_LIMIT + 1));
  return { csv: toCsv(rows, timeZone), recordCount: rows.length, filenamePrefix: moduleName.toLowerCase(), cut };
}

export async function listExportRequestsForUser(user: TenantUser) {
  if (!user.tenantId) return [];
  const timeZone = await getTenantTimeZone(user.tenantId);
  const rows = await query<ExportRequestRow & { originalFilename?: string | null; byteSize?: number | null }>(
    `select er.*, fo."originalFilename", fo."byteSize",
            exists (select 1 from "ReportSchedule" s where s."tenantId" = er."tenantId" and s."fileApproval" -> 'waiting' ->> 'exportRequestId' = er.id) as "forSchedule"
     from "ExportRequest" er
     left join "FileObject" fo on fo.id = er."fileObjectId"
     where er."tenantId" = $1 and er."userId" = $2
     order by er."queuedAt" desc
     limit 100`,
    [user.tenantId, user.id],
  );
  return rows.map((row) => ({
    ...row,
    metadata: normalizeExportObject(row.metadata),
    queuedAtDisplay: formatExportDateValue(row.queuedAt, timeZone),
    completedAtDisplay: row.completedAt ? formatExportDateValue(row.completedAt, timeZone) : null,
  }));
}

// Approval is decided from what the file will contain, not from the `columns` the browser
// sent -- fetchExportRows always writes every column, so `columns: []` used to skip approval.
const EXPORT_FIELD_KEYS: Record<Exclude<ExportModuleName, "REPORTS" | "FORMS">, string[]> = {
  LEADS: ["name", "email", "phone", "company", "status", "source", "ownerId", "score", "createdAt"],
  OPPORTUNITIES: ["title", "leadId", "phone", "email", "opportunityTypeId", "stageId", "amount", "priority", "ownerId", "expectedCloseDate", "createdAt"],
  ACTIVITIES: ["typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "createdBy", "createdAt"],
  TASKS: ["title", "status", "priority", "ownerId", "leadId", "opportunityId", "dueAt", "completedAt", "createdAt"],
  PARTNERS: ["name", "email", "partnerOrganizationId", "status", "partnerLoginRole", "canAccessPayouts", "createdAt"],
  PAYOUTS: ["partnerOrganizationId", "partnerId", "status", "totalCommissionAmount", "isHeld", "holdReason", "createdAt"],
  USERS: ["name", "email", "role", "team", "manager", "status", "lastSignIn", "createdAt", "phone", "phoneCountryCode", "phoneNationalNumber", "partner"],
  AUDIT_LOGS: ["createdAt", "userId", "email", "action", "entityType", "entityId", "reviewStatus", "flagged", "flagReason", "legalHold"],
};

const normalizeFieldKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

// The contact details a list or drill-down file carries: the approval rules an admin set for leads count for them
// too, and for a designed report those of every kind of record it has fields of.
// The whole Call log and Disposition log list every record too (listsLeads), so they wait for the same
// approval as their drill-down, whether someone asked for the file or a schedule did.
async function contactColumnsOf(tenantId: string, filters: Record<string, unknown>): Promise<ExportField[]> {
  const ofLeads = (keys: string[]) => keys.map((key) => ({ module: "LEADS", key }));
  if (filters.reportKind === "CUSTOM" && typeof filters.customReportId === "string") {
    const [report] = await query<{ config: any }>(`select config from "CustomReport" where "tenantId" = $1 and id = $2`, [tenantId, filters.customReportId]);
    if (!report?.config?.design) return builderExportColumns(tenantId, report?.config?.queryDefinition);
    const { design, drill } = designToExport(report.config, filters);
    return designExportColumns(tenantId, design, drill);
  }
  if (filters.reportKind === "TABLE") return isTableExport(filters.table) ? [...ofLeads(TABLE_EXPORT_CONTACTS[filters.table]), ...(filters.table === "PORTAL_SUBMISSIONS" ? await portalAnswerColumns(tenantId) : [])] : [];
  return listsLeads(filters) ? ofLeads(["name", "phone"]) : [];
}

/** The lead and opportunity fields that the questions of the workspace's portals ask for: the file of submissions has every answer. */
async function portalAnswerColumns(tenantId: string): Promise<ExportField[]> {
  const rows = await query<{ record: string; key: string; label: string | null }>(
    `select t.record, t.key, fd.label from (
        select distinct split_part(m.target, '.', 1) as record, regexp_replace(m.target, '^[a-z]+\\.(custom\\.)?', '') as key
          from (select draft as document from "Portal" where "tenantId" = $1 union all select document from "PortalVersion" where "tenantId" = $1) d
          cross join lateral (select value #>> '{}' as target from jsonb_path_query(d.document, 'strict $.**.mapTo') as value) m where m.target ~ '^(lead|opportunity)\\.') t
       left join "ObjectDefinition" od on od."tenantId" = $1 and od.name = t.record
       left join "FieldDefinition" fd on fd."tenantId" = $1 and fd."objectId" = od.id and fd.key = t.key and fd."isCustom" and fd."deletedAt" is null`, [tenantId]);
  return rows.flatMap(({ record, key, label }) => [key, ...(label ? [label] : [])].map((name) => ({ module: record === "lead" ? "LEADS" : "OPPORTUNITIES", key: name })));
}

export async function sensitiveColumnsForExport(tenantId: string, moduleName: ExportModuleName, filters: Record<string, unknown> = {}): Promise<string[]> {
  if (moduleName === "REPORTS") {
    const contacts = new Set((await contactColumnsOf(tenantId, filters)).map((field) => `${field.module}:${normalizeFieldKey(field.key)}`));
    const rules = await query<{ fieldKey: string; moduleName: string }>(
      `select "fieldKey", "moduleName" from "ExportSensitiveFieldRule" where "tenantId" = $1 and "moduleName" = any($2)`,
      [tenantId, ["REPORTS", "LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS"]],
    );
    return [...new Set(rules.filter((rule) => rule.moduleName === "REPORTS" || contacts.has(`${rule.moduleName}:${normalizeFieldKey(rule.fieldKey)}`)).map((rule) => rule.fieldKey))];
  }
  // An opportunity's name, phone and email are the student's: what an admin set for leads' counts for them too.
  const rules = await query<{ fieldKey: string }>(
    `select distinct "fieldKey" from "ExportSensitiveFieldRule" where "tenantId" = $1 and ("moduleName" = $2 or ($2 = 'OPPORTUNITIES' and "moduleName" = 'LEADS' and lower("fieldKey") in ('name', 'phone', 'email')))`,
    [tenantId, moduleName],
  );
  if (!rules.length) return [];
  // A report or form-submission file's columns depend on the report/form, so every rule applies.
  if (moduleName === "FORMS") return rules.map((rule) => rule.fieldKey);
  const emitted = new Set(EXPORT_FIELD_KEYS[moduleName].map(normalizeFieldKey));
  if (moduleName === "OPPORTUNITIES") emitted.add("name"); // the "Lead" column
  if (moduleName === "LEADS" || moduleName === "OPPORTUNITIES") {
    const customFields = await query<{ key: string; label: string }>(
      `select fd.key, fd.label from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."isActive" = true and fd."deletedAt" is null`,
      [tenantId, moduleName === "LEADS" ? "lead" : "opportunity"],
    );
    for (const field of customFields) {
      emitted.add(normalizeFieldKey(field.key));
      emitted.add(normalizeFieldKey(field.label));
    }
  }
  return rules.map((rule) => rule.fieldKey).filter((key) => emitted.has(normalizeFieldKey(key)));
}

// duplicateMode=UPDATE was the destructive shape for imports; here it's including an
// admin-flagged sensitive field (e.g. SSN, bank details, DOB) in the export columns -- an
// admin builds the flagged-field list per module (ExportSensitiveFieldRule), and any export
// that would include one starts life gated behind approval instead of running immediately.
const EXPORT_USER_LIMIT_PER_HOUR = 10;

// `approval` comes from the worker for a scheduled report whose schedule an admin approved
// (report-schedule-approvals.ts), never from the request: those columns don't need asking again.
export async function createExportRequestForUser(user: TenantUser, input: Record<string, unknown>, approval?: { scheduleId: string; columns: string[] }) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const moduleName = String(input.moduleName || "").toUpperCase() as ExportModuleName;
  if (!EXPORT_MODULES.has(moduleName)) throw new Error("INVALID_EXPORT_MODULE");
  const requested = normalizeExportObject(input.filters);
  await assertExportAllowed(user, moduleName, requested);
  // A report this person can't open is refused now, before it uses up one of their exports.
  if (moduleName === "REPORTS" && requested.reportKind === "INBUILT") await assertReportExportAccess(user as any, String(requested.reportKey ?? ""));

  // "Export throttling" -- per-user rather than per-tenant, since bulk-data exfiltration abuse
  // is an individual-actor concern (one compromised or malicious account spamming exports),
  // not a shared-team-usage one. 10/hour is generous for a real workflow (running a report a
  // few times while refining filters) but catches a scripted loop.
  const throttle = await checkRateLimitWithAlert({
    key: `export:user:${user.id}`,
    limit: EXPORT_USER_LIMIT_PER_HOUR,
    windowSeconds: 60 * 60,
    tenantId: user.tenantId,
    category: "EXPORT",
    detail: `user ${user.id}`,
  });
  if (!throttle.allowed) throw new RateLimitExceededError(throttle.resetSeconds);
  const id = randomUUID();
  const now = new Date().toISOString();
  const sensitiveColumns = await sensitiveColumnsForExport(user.tenantId, moduleName, requested);
  const initialStatus = sensitiveColumns.some((column) => !approval?.columns.includes(column)) ? "PENDING_APPROVAL" : "QUEUED";

  // XLSX/PDF (gap checklist Module 17, item 19) are only rendered for inbuilt-report exports
  // (see fetchExportContent) -- requesting either for any other module/scope silently falls
  // back to CSV rather than producing a request whose processing step has no renderer for it.
  const filters = input.filters && typeof input.filters === "object" ? (input.filters as Record<string, unknown>) : {};
  const requestedExportType = String(input.exportType ?? "CSV").toUpperCase();
  const designed = moduleName === "REPORTS" && filters.reportKind === "CUSTOM" && !!((await getCustomReportForTenant(user as any, String(filters.customReportId ?? ""))) as any)?.config?.design;
  const supportsAlternateFormat = designed || (moduleName === "REPORTS" && filters.reportKind === "INBUILT");
  const supportsXlsx = supportsAlternateFormat || (moduleName === "REPORTS" && filters.reportKind === "TABLE");
  const exportType = (requestedExportType === "XLSX" && supportsXlsx) || (requestedExportType === "PDF" && supportsAlternateFormat) ? requestedExportType : "CSV";

  await execute(
    `insert into "ExportRequest"
       (id, "tenantId", "userId", "moduleName", "exportType", status, filters, columns, metadata, "queuedAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
    [
      id,
      user.tenantId,
      user.id,
      moduleName,
      exportType,
      initialStatus,
      JSON.stringify(filters),
      JSON.stringify(Array.isArray(input.columns) ? input.columns : []),
      JSON.stringify({
        ...(input.metadata && typeof input.metadata === "object" ? input.metadata : {}),
        exportType,
        ...(sensitiveColumns.length ? { sensitiveColumns } : {}),
        ...(sensitiveColumns.length && initialStatus === "QUEUED" ? { approvedWithSchedule: approval?.scheduleId } : {}),
      }),
      now,
    ],
  );

  if (initialStatus === "QUEUED") {
    try {
      await enqueueExportJob(id, user.tenantId);
    } catch (error) {
      await execute(`update "ExportRequest" set status = 'FAILED', error = $1, "updatedAt" = $2 where id = $3`, [
        error instanceof Error ? error.message : "Export queue unavailable",
        new Date().toISOString(),
        id,
      ]);
      throw error;
    }
  }
  const created = await queryOne<ExportRequestRow>(`select * from "ExportRequest" where id = $1`, [id]);
  await createAuditLog(user, "CREATE", "EXPORT_REQUEST", id, null, { moduleName, filters: input.filters ?? {}, status: initialStatus }, null).catch(() => undefined);
  return created;
}

// The file of a scheduled report: approving it approves the schedule (owner, 24 Dec 2026: "B").
export async function approveExportRequest(user: TenantUser, exportRequestId: string) {
  const waiting = await scheduleWaitingFor(user.tenantId, exportRequestId);
  if (waiting && !waiting.current) {
    await withdrawScheduleRequest(waiting.schedule.tenantId, waiting.schedule.fileApproval);
    throw new Error("REPORT_SCHEDULE_CHANGED");
  }
  const request = await queryOne<ExportRequestRow>(
    `update "ExportRequest" set status = 'QUEUED', "updatedAt" = $1 where id = $2 and "tenantId" = $3 and status = 'PENDING_APPROVAL' returning *`,
    [new Date().toISOString(), exportRequestId, user.tenantId],
  );
  if (!request) throw new Error("EXPORT_REQUEST_NOT_PENDING_APPROVAL");
  await createAuditLog(user, "UPDATE", "EXPORT_REQUEST", exportRequestId, null, null, { status: { before: "PENDING_APPROVAL", after: "QUEUED" } });
  if (waiting) {
    const columns = normalizeExportObject(request.metadata).sensitiveColumns;
    await approveSchedule(user, waiting.schedule, exportRequestId, Array.isArray(columns) ? columns.map(String) : []);
  }
  await enqueueExportJob(exportRequestId, user.tenantId).catch(() => undefined);
  return request;
}

export async function rejectExportRequest(user: TenantUser, exportRequestId: string) {
  const request = await queryOne<ExportRequestRow>(
    `update "ExportRequest" set status = 'REJECTED', "updatedAt" = $1 where id = $2 and "tenantId" = $3 and status = 'PENDING_APPROVAL' returning *`,
    [new Date().toISOString(), exportRequestId, user.tenantId],
  );
  if (!request) throw new Error("EXPORT_REQUEST_NOT_PENDING_APPROVAL");
  await createAuditLog(user, "UPDATE", "EXPORT_REQUEST", exportRequestId, null, null, { status: { before: "PENDING_APPROVAL", after: "REJECTED" } });
  await pauseRejectedSchedule(user, exportRequestId);
  return request;
}

export async function listExportSensitiveFieldRulesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  return query<any>(
    `select id, "moduleName", "fieldKey", "createdAt" from "ExportSensitiveFieldRule" where "tenantId" = $1 order by "moduleName" asc, "fieldKey" asc`,
    [user.tenantId],
  );
}

export async function createExportSensitiveFieldRuleForTenant(user: TenantUser, input: { moduleName?: string; fieldKey?: string }) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const moduleName = String(input.moduleName || "").toUpperCase();
  const fieldKey = String(input.fieldKey || "").trim();
  if (!EXPORT_MODULES.has(moduleName as ExportModuleName)) throw new Error("INVALID_EXPORT_MODULE");
  if (!fieldKey) throw new UserError("FIELD_KEY_REQUIRED", "Choose a field.");
  try {
    const rule = await queryOne<any>(
      `insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdBy", "createdAt")
       values ($1, $2, $3, $4, $5, $6)
       returning id, "moduleName", "fieldKey", "createdAt"`,
      [randomUUID(), user.tenantId, moduleName, fieldKey, user.id, new Date().toISOString()],
    );
    if (!rule) throw new Error("SENSITIVE_FIELD_RULE_INSERT_FAILED");
    return rule;
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505") throw new Error("DUPLICATE_SENSITIVE_FIELD_RULE");
    throw error;
  }
}

export async function deleteExportSensitiveFieldRuleForTenant(user: TenantUser, ruleId: string) {
  await execute(`delete from "ExportSensitiveFieldRule" where id = $1 and "tenantId" = $2`, [ruleId, user.tenantId]);
}

export async function listExportTemplatesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  return query<any>(
    `select id, name, "moduleName", filters, columns, "createdAt" from "ExportTemplate" where "tenantId" = $1 and "deletedAt" is null order by name asc`,
    [user.tenantId],
  );
}

export async function createExportTemplateForTenant(
  user: TenantUser,
  input: { name?: string; moduleName?: string; filters?: Record<string, unknown>; columns?: string[] }
) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const name = String(input.name || "").trim();
  const moduleName = String(input.moduleName || "").toUpperCase();
  if (!name) throw new UserError("EXPORT_TEMPLATE_NAME_REQUIRED", "Give the export template a name.");
  if (!EXPORT_MODULES.has(moduleName as ExportModuleName)) throw new Error("INVALID_EXPORT_MODULE");
  try {
    const template = await queryOne<any>(
      `insert into "ExportTemplate" (id, "tenantId", name, "moduleName", filters, columns, "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $8)
       returning id, name, "moduleName", filters, columns, "createdAt"`,
      [randomUUID(), user.tenantId, name, moduleName, input.filters ?? {}, jsonbParam(input.columns ?? []), user.id, new Date().toISOString()],
    );
    if (!template) throw new Error("EXPORT_TEMPLATE_INSERT_FAILED");
    return template;
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505") throw new Error("DUPLICATE_EXPORT_TEMPLATE_NAME");
    throw error;
  }
}

// Templates are shared with the workspace; only the person who saved one, or an admin, can
// delete it (anyone signed in could delete anyone's before).
// Delete archives it (decision 31; the owner or an admin, as before); restore within 30 days.
export async function deleteExportTemplateForTenant(user: TenantUser, templateId: string) {
  try {
    return await archiveItemForTenant(user as any, "export-template", templateId);
  } catch (error) {
    if (error instanceof Error && error.message === "ARCHIVE_ITEM_NOT_FOUND") throw new Error("EXPORT_TEMPLATE_NOT_FOUND");
    throw error;
  }
}

const DEFAULT_EXPORT_RETENTION_DAYS = 7;

function exportRetentionDays() {
  const value = Number(process.env.EXPORT_FILE_RETENTION_DAYS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_EXPORT_RETENTION_DAYS;
}

// Scheduled cleanup: an export file kept forever is a real, quiet data-exposure liability
// (a link/file that stays downloadable indefinitely long after anyone remembers it exists).
// Deletes the underlying stored file and marks the request EXPIRED; the ExportRequest row
// itself (and its audit trail) survives so "someone exported X on date Y" stays answerable.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers expired
// export files across every tenant at once.
export async function processExpiredExportFiles(limit = 50) {
  const due = await queryAsSystem<{ id: string; fileObjectId: string | null; storageKey: string | null }>(
    `select er.id, er."fileObjectId", fo."storageKey"
     from "ExportRequest" er
     join "FileObject" fo on fo.id = er."fileObjectId"
     where er.status = 'COMPLETED' and er."expiresAt" is not null and er."expiresAt" <= $1
     limit $2`,
    [new Date().toISOString(), limit],
  );
  let processed = 0;
  for (const row of due) {
    if (row.storageKey) await deletePrivateFile(row.storageKey).catch(() => undefined);
    await executeAsSystem(`update "ExportRequest" set status = 'EXPIRED', "fileObjectId" = null, "updatedAt" = $1 where id = $2`, [
      new Date().toISOString(),
      row.id,
    ]);
    processed += 1;
  }
  return { processed };
}

// WP07 (F04): BACKGROUND_JOB, disposition B -- both callers of this function (the worker's own
// "exports.process" dynamic job, and processDueReportSchedules/retryFailedReportSchedules'
// createDelivery, themselves already-converted background jobs) run with no ambient tenant
// context; the exportRequestId is looked up by id alone, tenant unknown until the row resolves it.
export async function processExportRequest(exportRequestId: string) {
  let request = await queryOneAsSystem<ExportRequestRow>(`select * from "ExportRequest" where id = $1 limit 1`, [exportRequestId]);
  if (!request) throw new Error("EXPORT_REQUEST_NOT_FOUND");
  // A RUNNING export whose lease has run out (the worker stopped part-way) is taken over and run
  // again from the start (round-2 plan wave 3, B4); a live one is left alone.
  if (request.status === "COMPLETED") return request;
  if (request.status === "RUNNING" && (!request.leaseExpiresAt || new Date(request.leaseExpiresAt).getTime() > Date.now())) return request;

  const requester = await getActingUserById(request.userId);
  if (!requester) {
    await rejectUnstartedExport(request, "EXPORT_REQUEST_USER_NOT_FOUND", false);
    throw new Error("EXPORT_REQUEST_USER_NOT_FOUND");
  }
  const user = requester as TenantUser;
  // Checked again when the file is built: the person's role may have changed since they asked,
  // and scheduled report deliveries run long after the schedule was saved.
  try {
    await assertExportAllowed(user, request.moduleName, normalizeExportObject(request.filters));
  } catch {
    await rejectUnstartedExport(request, "EXPORT_NOT_ALLOWED", true);
    throw new Error("EXPORT_NOT_ALLOWED");
  }
  const startedAt = new Date().toISOString();

  const claimedRequest = await queryOneAsSystem<ExportRequestRow>(
    `update "ExportRequest"
     set status = 'RUNNING', "startedAt" = $1, "updatedAt" = $1, error = null, attempts = attempts + 1,
         "leaseExpiresAt" = now() + ($3 || ' milliseconds')::interval
     where id = $2 and (status not in ('COMPLETED', 'RUNNING') or (status = 'RUNNING' and "leaseExpiresAt" < now()))
     returning *`,
    [startedAt, exportRequestId, String(TRANSFER_LEASE_MS)],
  );
  if (!claimedRequest) {
    const latest = await queryOneAsSystem<ExportRequestRow>(`select * from "ExportRequest" where id = $1 limit 1`, [exportRequestId]);
    if (!latest) throw new Error("EXPORT_REQUEST_NOT_FOUND");
    return latest;
  }
  request = claimedRequest;
  const attempt = Number(request.attempts ?? 1);
  if (attempt > MAX_TRANSFER_ATTEMPTS) {
    await failStaleExportRequest(exportRequestId, attempt);
    return queryOneAsSystem<ExportRequestRow>(`select * from "ExportRequest" where id = $1 limit 1`, [exportRequestId]);
  }
  // Keep the claim while the export is being built (it has no row-by-row checkpoints).
  const leaseRenewal = setInterval(() => {
    executeAsSystem(
      `update "ExportRequest" set "leaseExpiresAt" = now() + ($3 || ' milliseconds')::interval where id = $1 and status = 'RUNNING' and attempts = $2`,
      [exportRequestId, attempt, String(TRANSFER_LEASE_MS)],
    ).catch(() => undefined);
  }, 60_000);

  // Set while the file is in storage and no row points at it yet.
  let writtenStorageKey: string | null = null;
  try {
    const content = await fetchExportContent(user, request.moduleName, request.filters ?? {}, request.metadata ?? {});
    const timeZone = await getTenantTimeZone(user.tenantId);
    const contentAny = content as any;
    const isBufferContent = "buffer" in contentAny;
    const extension: string = isBufferContent ? contentAny.extension : "csv";
    const contentType: string = isBufferContent ? contentAny.contentType : "text/csv; charset=utf-8";
    const bodyBuffer: Buffer = isBufferContent ? contentAny.buffer : Buffer.from(contentAny.csv, "utf8");
    const cut: ExportCut | null = contentAny.cut ?? null;
    const filename = `${content.filenamePrefix}${exportCutInName(cut)}-${formatTenantDate(new Date(), timeZone).replace(/\//g, "-")}-${request.id}.${extension}`;
    const storageKey = `exports/${request.tenantId}/${request.userId}/${filename}`;
    const stored = await writePrivateFile(storageKey, bodyBuffer, {
      bucket: "exports",
      contentType,
    });
    writtenStorageKey = stored.storageKey;
    const completedAt = new Date().toISOString();

    await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
      const fileObjectId = randomUUID();
      await tx.query(
        `insert into "FileObject"
          (id, "tenantId", "storageDriver", bucket, "storageKey", "originalFilename", "contentType", "byteSize", checksum, "entityType", "entityId", visibility, metadata, "createdBy", "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'EXPORT_REQUEST', $10, 'PRIVATE', $11, $12, $13, $13)`,
        [
          fileObjectId,
          request.tenantId,
          stored.driver,
          stored.bucket,
          stored.storageKey,
          filename,
          stored.contentType,
          stored.byteSize,
          stored.checksum,
          request.id,
          { moduleName: request.moduleName, exportType: request.exportType },
          request.userId,
          completedAt,
        ],
      );
      const expiresAt = new Date(new Date(completedAt).getTime() + exportRetentionDays() * 24 * 60 * 60 * 1000).toISOString();
      await tx.query(
        `update "ExportRequest"
         set status = 'COMPLETED', "recordCount" = $1, "fileObjectId" = $2, "completedAt" = $3, "updatedAt" = $3, "expiresAt" = $5, "leaseExpiresAt" = null, metadata = $6
         where id = $4`,
        // `cut`: what the file leaves out, for the Exports page.
        [content.recordCount, fileObjectId, completedAt, request.id, expiresAt, { ...normalizeExportObject(request.metadata), cut }],
      );
      await tx.query(
        `insert into "Notification" (id, "tenantId", "userId", title, message, data, "isRead", "createdAt", "readAt")
         values ($1, $2, $3, $4, $5, $6, false, $7, null)`,
        [
          randomUUID(),
          request.tenantId,
          request.userId,
          "Export ready",
          [`${exportName(request)} export is ready to download.`, exportCutNote(cut)].filter(Boolean).join(" "),
          { type: "EXPORT_READY", exportRequestId: request.id, moduleName: request.moduleName },
          completedAt,
        ],
      );
    });
    // The rows that point at the file are committed: it is the export's file from here on.
    writtenStorageKey = null;

    return queryOne<ExportRequestRow>(`select * from "ExportRequest" where id = $1`, [request.id]);
  } catch (error) {
    // The file was written but its rows were not saved: nothing points at it, so it is removed
    // (it would otherwise stay in storage with no row for the expiry job to find it by).
    if (writtenStorageKey) await removeUnreferencedExportFile(request.tenantId, writtenStorageKey).catch(() => undefined);
    const failedAt = new Date().toISOString();
    await execute(`update "ExportRequest" set status = 'FAILED', error = $1, "updatedAt" = $2, "leaseExpiresAt" = null where id = $3`, [
      // The Exports page shows this as it is.
      error instanceof AccessDeniedError ? error.userMessage : error instanceof Error ? error.message : "Export failed",
      failedAt,
      request.id,
    ]);
    throw error;
  } finally {
    clearInterval(leaseRenewal);
  }
}

// Kept when a row points at it after all (another run of the same export finished with the same name).
async function removeUnreferencedExportFile(tenantId: string, storageKey: string) {
  const referenced = await queryOneAsSystem<{ id: string }>(`select id from "FileObject" where "tenantId" = $1 and "storageKey" = $2 limit 1`, [tenantId, storageKey]);
  if (!referenced) await deletePrivateFile(storageKey);
}

/** What the file is of, for messages: "Leads", or the list's own name for one exported as a table. */
function exportName(request: { moduleName: string; filters?: unknown }) {
  return exportLabel(request.moduleName, normalizeExportObject(request.filters));
}

// An export that stopped part-way on every attempt: failed, and the requester told.
// A request the worker refuses before building anything is marked FAILED, not left QUEUED forever.
async function rejectUnstartedExport(request: ExportRequestRow, error: string, notify: boolean) {
  await executeAsSystem(
    `update "ExportRequest" set status = 'FAILED', error = $2, "leaseExpiresAt" = null, "updatedAt" = now()
     where id = $1 and status not in ('COMPLETED', 'RUNNING')`,
    [request.id, error],
  );
  if (!notify) return;
  await createUserNotification({
    tenantId: request.tenantId,
    userId: request.userId,
    title: "Export failed",
    message: `${exportName(request)} export could not be created with your current access.`,
    data: { type: "EXPORT_FAILED", exportRequestId: request.id },
  }).catch(() => undefined);
}

// `neverStarted`: one that waited too long in the queue.
export async function failStaleExportRequest(exportRequestId: string, attempts: number, neverStarted = false) {
  const request = await queryOneAsSystem<{ tenantId: string; userId: string; moduleName: string; filters?: unknown }>(
    `update "ExportRequest"
     set status = 'FAILED', error = $2, "leaseExpiresAt" = null, "updatedAt" = now()
     where id = $1 and status = $3
     returning "tenantId", "userId", "moduleName", filters`,
    [exportRequestId, neverStarted ? "The export never started. Please request it again." : `The export stopped ${attempts - 1} times part-way and was not finished. Please request it again.`, neverStarted ? "QUEUED" : "RUNNING"],
  );
  if (!request) return;
  await createUserNotification({
    tenantId: request.tenantId,
    userId: request.userId,
    title: "Export failed",
    message: `${exportName(request)} export ${neverStarted ? "never started" : "stopped part-way and could not be finished"}. Please request it again.`,
    data: { type: "EXPORT_FAILED", exportRequestId },
  }).catch(() => undefined);
}

// A file that is already built is handed out only to someone who could still ask for it: the role,
// template or module may have changed since (the same rule as when it was asked for and when it was built).
async function assertExportStillAllowed(user: TenantUser, request: { moduleName: ExportModuleName; filters: unknown }) {
  if (!EXPORT_ACCESS[request.moduleName]) throw new Error("EXPORT_NOT_ALLOWED");
  await assertExportAllowed(user, request.moduleName, normalizeExportObject(request.filters));
}

export async function getExportDownloadForUser(user: TenantUser, exportRequestId: string) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertAccountActiveForDownload(user as any);
  const row = await queryOne<{
    id: string;
    status: string;
    moduleName: ExportModuleName;
    filters: unknown;
    fileObjectId: string | null;
    storageKey: string | null;
    originalFilename: string | null;
    contentType: string | null;
    expiresAt: string | null;
  }>(
    `select er.id, er.status, er."moduleName", er.filters, er."fileObjectId", er."expiresAt", fo."storageKey", fo."originalFilename", fo."contentType"
     from "ExportRequest" er
     left join "FileObject" fo on fo.id = er."fileObjectId"
     where er.id = $1 and er."tenantId" = $2 and er."userId" = $3
     limit 1`,
    [exportRequestId, user.tenantId, user.id],
  );
  if (!row) throw new Error("EXPORT_REQUEST_NOT_FOUND");
  await assertExportStillAllowed(user, row);
  if (row.status === "EXPIRED" || (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())) throw new Error("EXPORT_EXPIRED");
  if (row.status !== "COMPLETED" || !row.storageKey) throw new Error("EXPORT_NOT_READY");
  const buffer = await readPrivateFile(row.storageKey);
  await createAuditLog(user, "DOWNLOAD", "EXPORT_REQUEST", exportRequestId, null, { filename: row.originalFilename }, null).catch(() => undefined);
  return {
    filename: row.originalFilename || `${exportRequestId}.csv`,
    contentType: row.contentType || "text/csv; charset=utf-8",
    buffer,
  };
}

// Same additive "shareable expiring link" pattern as mintPartnerInvoiceDownloadToken -- the
// existing authenticated route above is unchanged; this is a new capability for a user who
// wants to hand someone else (or a script, or a different device without re-logging in) a
// link that itself works for a limited time, without sharing their session.
export async function mintExportDownloadToken(user: TenantUser, exportRequestId: string, expiresInSeconds = 3600) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertAccountActiveForDownload(user as any);
  const row = await queryOne<{ id: string; status: string; moduleName: ExportModuleName; filters: unknown }>(
    `select id, status, "moduleName", filters from "ExportRequest" where id = $1 and "tenantId" = $2 and "userId" = $3 limit 1`,
    [exportRequestId, user.tenantId, user.id],
  );
  if (!row) throw new Error("EXPORT_REQUEST_NOT_FOUND");
  await assertExportStillAllowed(user, row);
  if (row.status !== "COMPLETED") throw new Error("EXPORT_NOT_READY");
  return generateSignedDownloadToken("export-request", exportRequestId, expiresInSeconds);
}

export async function getExportDownloadByToken(exportRequestId: string, token: string | null) {
  const verification = verifySignedDownloadToken("export-request", exportRequestId, token);
  if (!verification.valid) throw new Error(`INVALID_TOKEN:${verification.reason}`);

  // No one is signed in here, so there is no workspace to read in yet: the row is found by the id the
  // token was signed for, and everything after it runs in that row's workspace.
  const row = await queryOneAsSystem<{
    id: string;
    tenantId: string;
    userId: string;
    status: string;
    moduleName: ExportModuleName;
    filters: unknown;
    storageKey: string | null;
    originalFilename: string | null;
    contentType: string | null;
    expiresAt: string | null;
  }>(
    `select er.id, er."tenantId", er."userId", er.status, er."moduleName", er.filters, er."expiresAt", fo."storageKey", fo."originalFilename", fo."contentType"
     from "ExportRequest" er
     left join "FileObject" fo on fo.id = er."fileObjectId" and fo."tenantId" = er."tenantId"
     where er.id = $1
     limit 1`,
    [exportRequestId],
  );
  if (!row) throw new Error("EXPORT_REQUEST_NOT_FOUND");
  // The link is the requester's own access handed on: it stops working when they could no longer
  // download the file themselves (account switched off, workspace suspended, export right removed).
  const requester = (await getActingUserById(row.userId)) as (TenantUser & { roleId?: string | null }) | null;
  if (!requester || requester.tenantId !== row.tenantId) throw new Error("EXPORT_NOT_ALLOWED");
  return runWithTenantContext({ tenantId: row.tenantId, userId: row.userId, roleId: requester.roleId ?? null, requestId: null }, async () => {
    try {
      await assertAccountActiveForDownload(requester as any);
      await assertExportStillAllowed(requester, row);
    } catch {
      throw new Error("EXPORT_NOT_ALLOWED");
    }
    if (row.status === "EXPIRED" || (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())) throw new Error("EXPORT_EXPIRED");
    if (row.status !== "COMPLETED" || !row.storageKey) throw new Error("EXPORT_NOT_READY");
    const buffer = await readPrivateFile(row.storageKey);
    await createAuditLog({ id: row.userId, tenantId: row.tenantId }, "DOWNLOAD", "EXPORT_REQUEST", exportRequestId, null, { filename: row.originalFilename, viaSignedUrl: true }, null).catch(() => undefined);
    return {
      filename: row.originalFilename || `${exportRequestId}.csv`,
      contentType: row.contentType || "text/csv; charset=utf-8",
      buffer,
    };
  });
}
