import { query } from "@/lib/db/query";
import { canUseApplications } from "@/lib/application-access";
import { canUseModule } from "@/lib/module-access";
import { isOwnerFilterHidden } from "@/lib/report-filter-support";
import { appScope } from "@/lib/repositories/applications-postgres";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere, listOpportunityTypesForTenant } from "@/lib/repositories/opportunities-postgres";
import { buildWhere as buildActivityWhere } from "@/lib/repositories/activities-postgres";
import { buildWhere as buildTaskWhere } from "@/lib/repositories/tasks-postgres";
import { buildCaseWhere } from "@/lib/server/case-access";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { fieldPermissionMap, maskFieldsForUser } from "@/lib/server/field-permissions";
import { REPORT_ROW_LIMIT, ReportTooLargeError } from "@/lib/server/report-too-large";
import { isSystemReportCaller } from "@/lib/server/reports/access";

// Round-2 plan wave 3 (B1, B19, C9; decisions 2026-10-26). One place that says which records a
// report may count: the same tenant, record-access (own / team / all, RecordShare) and merge rules
// as the record lists -- by reusing their where-builders -- plus the report filter bar's date range,
// owner and team. Reports select from these scoped rows and count in SQL, so there is no row cap.
//
// Dates are calendar days in the workspace's time zone. Won and lost deals count by the day they
// closed ("closedAt", migration 0138), open deals by the day they were created. Activities have
// no owner of their own, so the owner filter matches whoever logged them ("createdBy"). Cases
// follow case-access.ts, like the case list (owner decision, 23 Dec 2026).

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

export type ReportFilters = {
  from: string | null; // YYYY-MM-DD, inclusive, workspace time zone
  to: string | null; // YYYY-MM-DD, inclusive
  ownerIds: string[] | null;
  teamId: string | null;
  /** Chosen, but not for this person to use (usableReportFilters). */
  ignored?: Array<"owner" | "team">;
};

export const NO_REPORT_FILTERS: ReportFilters = { from: null, to: null, ownerIds: null, teamId: null };

export type ReportRecordKind = "lead" | "opportunity" | "activity" | "task" | "case" | "application";

const TABLE: Record<ReportRecordKind, string> = { lead: "Lead", opportunity: "Opportunity", activity: "Activity", task: "Task", case: "Case", application: "Application" };
const OWNER_COLUMN: Record<ReportRecordKind, string> = { lead: '"ownerId"', opportunity: '"ownerId"', activity: '"createdBy"', task: '"ownerId"', case: '"ownerId"', application: '"ownerId"' };
const DATE_EXPRESSION: Record<ReportRecordKind, string> = {
  lead: '"createdAt"',
  opportunity: 'coalesce("closedAt", "createdAt")',
  activity: '"createdAt"',
  task: '"createdAt"',
  case: '"createdAt"',
  application: '"createdAt"',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

function validDay(value: string | null): string | null {
  if (!value || !DAY.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
}

// Reads the filter bar's parameters (from, to, owner, team). "owner=me" is the signed-in user;
// otherwise a comma list of user ids. Anything malformed is ignored rather than rejected, so an
// old bookmarked link still opens the report.
export function parseReportFilters(params: URLSearchParams, userId: string): ReportFilters {
  let from = validDay(params.get("from"));
  let to = validDay(params.get("to"));
  if (from && to && from > to) [from, to] = [to, from];
  const owner = params.get("owner")?.trim();
  const ownerIds = owner
    ? [...new Set(owner.split(",").map((id) => (id.trim() === "me" ? userId : id.trim())).filter((id) => ID.test(id)))].slice(0, 50)
    : [];
  const team = params.get("team")?.trim() ?? "";
  return { from, to, ownerIds: ownerIds.length ? ownerIds : null, teamId: ID.test(team) ? team : null };
}

/** The filters without the person and team, for somebody who can't see who owns the records of this report. */
export function usableReportFilters<T extends ReportFilters>(user: ReportUser, reportKey: string, filters: T): T {
  if ((!filters.ownerIds && !filters.teamId) || !isOwnerFilterHidden(user, reportKey)) return filters;
  return { ...filters, ownerIds: null, teamId: null, ignored: [...(filters.ownerIds ? ["owner" as const] : []), ...(filters.teamId ? ["team" as const] : [])] };
}

export function hasReportFilters(filters: ReportFilters) {
  return Boolean(filters.from || filters.to || filters.ownerIds || filters.teamId);
}

// The role's level for each kind of record. A report's route only asks for the Reports module, so without this a
// role with no access to leads still got their names and numbers in the call log (27 Dec 2026). Cases have case-access.ts.
const ROLE_MODULE: Partial<Record<ReportRecordKind, string>> = { lead: "leads", opportunity: "opportunities", activity: "activities", task: "tasks" };

// Applications have a permission of their own and the rule of their list (applications-postgres.ts); the workspace's own
// count (a target) asks for nobody's.
function applicationWhere(user: ReportUser): { sql: string; values: unknown[] } {
  const system = isSystemReportCaller(user);
  if (!user.tenantId || (!system && !canUseApplications(user, "read"))) return { sql: "where false", values: [] };
  const values: unknown[] = [user.tenantId], clauses = ['a."tenantId" = $1'];
  if (!system) appScope(user, values, clauses);
  return { sql: `where ${clauses.join(" and ")}`, values };
}

function baseWhere(user: ReportUser, kind: ReportRecordKind): { sql: string; values: unknown[] } {
  const roleModule = ROLE_MODULE[kind];
  if (roleModule && !canUseModule(user as any, roleModule, "read")) return { sql: "where false", values: [] };
  if (kind === "lead") return buildLeadWhere(user as any, null);
  if (kind === "opportunity") return buildOpportunityWhere(user as any, null, null);
  if (kind === "activity") return buildActivityWhere(user as any, null);
  if (kind === "task") return buildTaskWhere(user as any, {});
  if (kind === "application") return applicationWhere(user);
  if (!isSystemReportCaller(user)) return buildCaseWhere(user);
  return user.tenantId ? { sql: 'where "tenantId" = $1', values: [user.tenantId] } : { sql: "where false", values: [] };
}

// Just the filter bar's conditions for one record type (no scope), placeholders from $1. Null when
// nothing is filtered.
export async function reportFilterWhere(
  user: ReportUser,
  kind: ReportRecordKind,
  filters: ReportFilters,
  options: { dateExpression?: string; timeZone?: string } = {},
): Promise<{ sql: string; values: unknown[] } | null> {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const date = options.dateExpression ?? DATE_EXPRESSION[kind];
  if (filters.from || filters.to) {
    values.push(options.timeZone ?? (await getTenantTimeZone(user.tenantId)));
    const tz = values.length;
    if (filters.from) {
      values.push(filters.from);
      clauses.push(`${date} >= ($${values.length}::date::timestamp at time zone $${tz})`);
    }
    if (filters.to) {
      values.push(filters.to);
      clauses.push(`${date} < (($${values.length}::date + 1)::timestamp at time zone $${tz})`);
    }
  }
  if (filters.ownerIds) {
    values.push(filters.ownerIds);
    clauses.push(`${OWNER_COLUMN[kind]} = any($${values.length}::text[])`);
  }
  if (filters.teamId) {
    values.push(filters.teamId);
    const team = values.length;
    values.push(user.tenantId);
    clauses.push(`${OWNER_COLUMN[kind]} in (select id from "User" where "tenantId" = $${values.length} and "teamId"::text = $${team})`);
  }
  return clauses.length ? { sql: clauses.join(" and "), values } : null;
}

// The filter bar's date range on any timestamp column (automation runs, form events, calls), for
// tables that aren't records with an owner. Placeholders from $1; null without dates.
export async function dateRangeWhere(user: ReportUser, filters: ReportFilters, column: string): Promise<{ sql: string; values: unknown[] } | null> {
  if (!filters.from && !filters.to) return null;
  const values: unknown[] = [await getTenantTimeZone(user.tenantId)];
  const clauses: string[] = [];
  if (filters.from) {
    values.push(filters.from);
    clauses.push(`${column} >= ($${values.length}::date::timestamp at time zone $1)`);
  }
  if (filters.to) {
    values.push(filters.to);
    clauses.push(`${column} < (($${values.length}::date + 1)::timestamp at time zone $1)`);
  }
  return { sql: clauses.join(" and "), values };
}

// Appends an optional condition (placeholders from $1) to a query that already binds `values`.
export function andWhere(values: unknown[], extra: { sql: string; values: unknown[] } | null) {
  if (!extra) return "";
  const offset = values.length;
  values.push(...extra.values);
  return ` and ${extra.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`)}`;
}

// `select <columns> from "<Table>" where <scope and filters>`, to use as a CTE. Column names are
// unqualified in the generated where clause, so callers alias the CTE, not the table inside it
// (applications alone are read as `a`, which is how their list's rules name them).
// `startIndex` shifts the placeholders when the caller already has bound values ($1..$n).
export async function scopedRecordsSql(
  user: ReportUser,
  kind: ReportRecordKind,
  filters: ReportFilters,
  columns: string,
  options: { startIndex?: number; dateExpression?: string; timeZone?: string } = {},
): Promise<{ sql: string; values: unknown[] }> {
  const where = baseWhere(user, kind);
  const extra = await reportFilterWhere(user, kind, filters, options);
  const values = [...where.values];
  let condition = where.sql.replace(/^where\s+/i, "");
  if (extra) {
    condition += ` and ${extra.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + values.length}`)}`;
    values.push(...extra.values);
  }
  let sql = `select ${columns} from "${TABLE[kind]}"${kind === "application" ? " a" : ""} where ${condition}`;
  const offset = options.startIndex ?? 0;
  if (offset) sql = sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`);
  return { sql, values };
}

// Runs a report's query and refuses one that returns more records than a report may hold.
export async function reportRows<T extends Record<string, any>>(sql: string, values: readonly unknown[]): Promise<T[]> {
  const rows = await query<T>(`select * from (${sql}) report_rows limit ${REPORT_ROW_LIMIT + 1}`, values);
  if (rows.length > REPORT_ROW_LIMIT) throw new ReportTooLargeError();
  return rows;
}

// Every matching lead or opportunity, newest first, with the columns the reports use and the same
// field masking as the record lists. For reports whose calculation needs the individual records
// (stage ageing, duplicate detection).
//
// `stored`: the values as they are saved, for a report that only counts them (Data quality: how many
// leads have no phone, how many share one). A field this person may not see is empty once masked, so
// counting masked rows called every lead "missing" it. Whoever asks for stored values must return
// counts and record ids only, never the values.
export async function listAllLeadsForReport(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS, options: { stored?: boolean } = {}): Promise<any[]> {
  if (!user.tenantId) return [];
  const leads = await scopedRecordsSql(user, "lead", filters, 'id, name, email, phone, "ownerId", "createdAt", "updatedAt"');
  const rows = await reportRows<any>(`${leads.sql} order by "createdAt" desc`, leads.values);
  const hides = !options.stored && Object.values(fieldPermissionMap(user as any, "leads")).includes("hidden");
  return hides ? rows.map((row) => maskFieldsForUser(user as any, "leads", row)) : rows;
}

export async function listAllOpportunitiesForReport(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS, options: { stored?: boolean } = {}): Promise<any[]> {
  if (!user.tenantId) return [];
  const opportunities = await scopedRecordsSql(user, "opportunity", filters, 'id, title, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "createdAt"');
  const [rows, types] = await Promise.all([
    reportRows<any>(`${opportunities.sql} order by "createdAt" desc`, opportunities.values),
    listOpportunityTypesForTenant(user as any),
  ]);
  const stages = new Map(types.flatMap((type: any) => [...(type.stages ?? []), ...(type.archivedStages ?? [])].map((stage: any) => [stage.id, stage])));
  const hides = new Map<string | null, boolean>();
  return rows.map((row) => {
    row.stage = stages.get(row.stageId);
    const typeId = row.opportunityTypeId;
    if (!hides.has(typeId)) hides.set(typeId, !options.stored && Object.values(fieldPermissionMap(user as any, "opportunities", typeId)).includes("hidden"));
    return hides.get(typeId) ? maskFieldsForUser(user as any, "opportunities", row, typeId) : row;
  });
}

// Day/week/month bucket of a timestamp column in the workspace's time zone, as 'YYYY-MM-DD'
// (the bucket's first day). `tzParam` is the placeholder holding the zone name.
export function timeZoneBucketSql(column: string, grain: "day" | "week" | "month", tzParam: string) {
  return `to_char(date_trunc('${grain}', ${column} at time zone ${tzParam}), 'YYYY-MM-DD')`;
}
