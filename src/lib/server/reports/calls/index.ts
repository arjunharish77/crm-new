import { query } from "@/lib/db/query";
import { CALL_LIST_SHOWS, callReportDefinition, type CallReportKey } from "@/lib/call-report-keys";
import { EXPORT_ROW_LIMIT, type ExportCut } from "@/lib/export-labels";
import { canUseModule } from "@/lib/module-access";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { assertReportAccess } from "@/lib/server/reports/access";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { loadCallEnv, NO_CALL_FILTERS, NO_SOURCE, parseCallReportFilters, type CallEnv, type CallReportFilters, type ReportUser } from "@/lib/server/reports/calls/query";
import { listShow, readRecords, RECORDS_PAGE_SIZE } from "@/lib/server/reports/calls/records";
import { CALL_REPORT_BUILDERS, typeNames } from "@/lib/server/reports/calls/reports";
import { reportPeriod } from "@/lib/server/reports/period";
import { usableReportFilters } from "@/lib/server/report-scope";

// The way in to the reports CP1–CP12: routes, exports, schedules and emails all come through here,
// so the same access checks and the same filters apply everywhere.

export { parseCallReportFilters, NO_CALL_FILTERS };

async function enter(user: ReportUser, key: CallReportKey, filters: CallReportFilters, now?: Date): Promise<CallEnv> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  assertReportAccess(user, key);
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin ?? undefined });
  await assertTenantModule(user as any, "TELEPHONY");
  const env = await loadCallEnv(user, key, usableReportFilters(user, key, filters), now);
  // When do leads pick up is a question about calls made; incoming calls are a separate look.
  if (key === "calls_by_hour" && !env.filters.direction) env.filters.direction = "OUTBOUND";
  return env;
}

export async function getCallReportForTenant(user: ReportUser, key: CallReportKey, filters: CallReportFilters = NO_CALL_FILTERS, now?: Date) {
  const env = await enter(user, key, filters, now);
  const { dates } = callReportDefinition(key);
  const report = await CALL_REPORT_BUILDERS[key](env);
  return {
    key,
    generatedAt: env.now.toISOString(),
    period: reportPeriod(env.filters, { dates, owner: true, team: true }, null, dates ? null : "This report shows how things stand now."),
    filters: env.filters,
    ignored: env.ignored,
    manager: env.manager,
    goodConversationSeconds: env.settings.goodConversationSeconds,
    callbackMinutes: env.settings.callbackMinutes,
    firstResponseMinutes: env.settings.firstResponseMinutes,
    ...report,
  };
}

export async function listCallReportRecords(user: ReportUser, key: CallReportKey, filters: CallReportFilters, options: { list?: string | null; show?: string | null; page?: number; pageSize?: number } = {}, now?: Date) {
  const env = await enter(user, key, filters, now);
  const lists = callReportDefinition(key).lists;
  const list = lists.find((name) => name === options.list) ?? lists[0];
  const page = Number.isInteger(options.page) && options.page! > 0 ? Math.min(options.page!, 1_000_000) : 1;
  return readRecords(env, list, listShow(list, options.show), page, Math.min(options.pageSize ?? RECORDS_PAGE_SIZE, 100));
}

/** What the filter bar offers: outcomes, sources and opportunity types this person may see. */
export async function getCallReportOptions(user: ReportUser) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  assertReportAccess(user, "call_log");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin ?? undefined });
  await assertTenantModule(user as any, "TELEPHONY");
  const [outcomes, sources, types] = await Promise.all([
    query<any>(
      `select outcome.id, outcome.name, parent.name as parent from "DispositionOutcome" outcome left join "DispositionOutcome" parent on parent.id = outcome."parentOutcomeId"
       where outcome."tenantId" = $1 order by coalesce(parent."order", outcome."order"), coalesce(parent.name, outcome.name), outcome."parentOutcomeId" nulls first, outcome."order", outcome.name`,
      [user.tenantId],
    ),
    fieldPermissionMap(user as any, "leads").source === "hidden" || !canUseModule(user as any, "leads", "read") ? null
      : query<any>(`select distinct coalesce(btrim(source), '') as source from "Lead" where "tenantId" = $1 order by 1`, [user.tenantId]),
    typeNames({ tenantId: user.tenantId, user }),
  ]);
  return {
    outcomes: outcomes.map((row) => ({ id: row.id as string, name: row.parent ? `${row.parent}: ${row.name}` : (row.name as string) })),
    sources: sources ? sources.map((row) => ({ id: (row.source as string) || NO_SOURCE, name: (row.source as string) || "No source" })) : null,
    types: [...types].map(([id, name]) => ({ id, name })),
  };
}

// --- Files --------------------------------------------------------------------------------------

/** The report for a file (lib/server/report-export.ts). A log brings its records along, as its own
 *  table; the other reports are written as they are on screen. */
export async function getCallReportForFile(user: ReportUser, key: CallReportKey, params: URLSearchParams, now = new Date()) {
  const filters = parseCallReportFilters(params, user.id);
  const report = await getCallReportForTenant(user, key, filters, now);
  if (key !== "call_log" && key !== "disposition_log") return report;
  return { ...report, records: await readFileRecords(user, key, params, now) };
}

/** The records behind a figure, for the drill-down's own file: the same list and condition as on screen. */
export async function getCallRecordsForFile(user: ReportUser, key: CallReportKey, params: URLSearchParams, now = new Date()) {
  const { list, columns, rows, cut } = await readFileRecords(user, key, params, now);
  return { title: CALL_LIST_SHOWS[list].label, columns, rows, cut };
}

// As many records as a file holds (EXPORT_ROW_LIMIT, like every other export), read once. One more
// is asked for, so a list that goes on past the limit is noticed and the file says it was cut.
async function readFileRecords(user: ReportUser, key: CallReportKey, params: URLSearchParams, now: Date) {
  const env = await enter(user, key, parseCallReportFilters(params, user.id), now);
  const lists = callReportDefinition(key).lists;
  const list = lists.find((name) => name === params.get("list")) ?? lists[0];
  const { columns, rows } = await readRecords(env, list, listShow(list, params.get("show")), 1, EXPORT_ROW_LIMIT + 1);
  const cut: ExportCut | null = rows.length > EXPORT_ROW_LIMIT ? { kind: "rows", most: EXPORT_ROW_LIMIT } : null;
  return { list, columns, rows: cut ? rows.slice(0, EXPORT_ROW_LIMIT) : rows, cut };
}
