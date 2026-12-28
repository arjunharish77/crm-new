/**
 * Local-only real-database check of custom reports, metrics and dashboards (backlog #174, #288, #289,
 * #291, #292, #294):
 *   - a record with several related records counts once, and can be one row or a row for each;
 *   - the records behind a metric's figure and group are the ones it counted, and links open them;
 *   - changing how a metric is worked out is remembered, and "Checked" no longer applies;
 *   - starred reports follow the person, and an admin sets the filter dashboards start with;
 *   - every kind of widget follows the dashboard's dates, owner and team, inside the person's own access;
 *   - a dashboard holds 30 widgets; a switched-off module's records can't be used;
 *   - a report over more than 20,000 records says it covers the newest ones.
 * A temporary tenant, removed afterwards.
 * Run: tsx scripts/report-builder-smoke.ts
 */
import { processExportRequest, sensitiveColumnsForExport } from "../src/lib/server/exports";
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createDashboardTabForTenant } from "../src/lib/repositories/dashboard-tabs-postgres";
import { createDashboardWidgetForTenant } from "../src/lib/repositories/reports-dashboards-postgres";
import { exportDashboardTabPdfForTenant, getDashboardWidgetDataForTenant } from "../src/lib/server/crm";
import { getUserPreferencesForTenant, updateUserPreferencesForTenant } from "../src/lib/repositories/user-preferences-postgres";
import { MAX_SAVED_FILTERS } from "../src/lib/saved-filters";
import { changeSavedFiltersForUser, getSavedFiltersForUser } from "../src/lib/server/saved-filters";
import { getDashboardStartingFilter, setDashboardStartingFilter } from "../src/lib/server/dashboard-filter-default";
import { changeReportFavouritesForUser, getReportFavouritesForUser, MAX_FAVOURITE_REPORTS } from "../src/lib/server/report-favourites";
import { createMetricForTenant, deleteMetricForTenant, getMetricHistoryForTenant, getMetricRecordsForTenant, getMetricValueForTenant, setMetricGovernanceForTenant, updateMetricDefinitionForTenant } from "../src/lib/server/metrics";
import { executeReportQueryForTenant, getReportQueryCatalog, REPORT_ROW_CAP } from "../src/lib/server/reporting-query";
import { NO_REPORT_FILTERS, type ReportFilters } from "../src/lib/server/report-scope";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const tenantId = randomUUID();

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, reason: RegExp, label: string) => { await assert.rejects(work, (error: any) => reason.test(`${error.message} ${error.userMessage ?? ""}`), label); checks++; };
  const filters = (patch: Partial<ReportFilters>): ReportFilters => ({ ...NO_REPORT_FILTERS, ...patch });
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Report builder smoke', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject, activityObject] = [await object("lead"), await object("opportunity"), await object("activity")];
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke team')`, [teamId, tenantId]);
    const person = async (name: string, recordAccess: string, team: string | null, modules: Record<string, unknown> = {}) => {
      const [roleId, id] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, name, { recordAccess, modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", reports: "read", metrics: "full", ...modules } }]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenantId, `builder.${id.slice(0, 8)}@smoke.invalid`, name, roleId, team]);
      return id;
    };
    const load = async (id: string) => (await getCurrentUserById(id)) as any; // as a request loads them
    const [adminId, repAId, repBId, noDealsId] = [await person("Smoke admin", "ALL", null, { admin: "full" }), await person("Rep A", "OWN", teamId), await person("Rep B", "OWN", null), await person("No deals", "ALL", null, { opportunities: "none" })];
    const [admin, repA, noDeals] = [await load(adminId), await load(repAId), await load(noDealsId)];

    const [typeId, openStage, wonStage, activityType] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke programme', now())`, [typeId, tenantId, opportunityObject]);
    for (const [id, name, order, closed] of [[openStage, "Open", 0, false], [wonStage, "Won", 1, true]] as const)
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $6, now())`, [id, tenantId, typeId, name, order, closed]);
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [activityType, tenantId, activityObject]);
    // Rep A: 2 leads on 10 Oct 2026 and 1 at 20:00 UTC that day (11 Oct in India); rep B: 4 in September.
    const leads: Record<string, string[]> = { [repAId]: [], [repBId]: [] };
    const add = async (ownerId: string, createdAt: string, source: string | null, amount: number) => {
      const [leadId, dealId] = [randomUUID(), randomUUID()];
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", source, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [leadId, tenantId, leadObject, `Lead ${leads[ownerId].length + 1}`, ownerId, source, createdAt]);
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Smoke deal', $7, $8, $9, now())`, [dealId, tenantId, opportunityObject, leadId, typeId, openStage, amount, ownerId, createdAt]);
      await q(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [randomUUID(), tenantId, activityObject, activityType, leadId, ownerId, createdAt]);
      leads[ownerId].push(leadId);
    };
    await add(repAId, "2026-10-10T06:00:00Z", "Website", 100);
    await add(repAId, "2026-10-10T07:00:00Z", "Referral", 200);
    await add(repAId, "2026-10-10T20:00:00Z", null, 400);
    for (let n = 0; n < 4; n++) await add(repBId, `2026-09-0${n + 1}T06:00:00Z`, "Website", 1000);
    // Three tasks on rep A's first lead, the newest called "Third".
    for (const [n, title] of ["First", "Second", "Third"].entries())
      await q(`insert into "Task" (id, "tenantId", title, "ownerId", "leadId", status, priority, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, 'OPEN', 'MEDIUM', $6, now())`, [randomUUID(), tenantId, title, repAId, leads[repAId][0], `2026-10-1${n + 1}T06:00:00Z`]);

    // --- #288: related records, and the record behind each row.
    const withTasks = { root: "lead", fields: [{ object: "lead", field: "name" }, { object: "task", field: "title" }], filters: [{ object: "task", field: "title", operator: "is_not_empty" }] } as any;
    const all = await executeReportQueryForTenant(admin, withTasks);
    equal([all.rows.length, all.meta.partial], [3, false], "a row for each task");
    const newest = await executeReportQueryForTenant(admin, { ...withTasks, relatedRows: "LATEST" });
    equal([newest.rows.map((row) => row["task.title"]), newest.links], [["Third"], [{ type: "lead", id: leads[repAId][0] }]], "one row, with the newest task and a link to the lead");
    equal((await executeReportQueryForTenant(admin, { root: "activity", fields: [{ object: "activity", field: "createdAt" }], filters: [{ object: "lead", field: "id", operator: "equals", value: leads[repAId][1] }] } as any)).links, [{ type: "lead", id: leads[repAId][1] }], "an activity's row opens its lead");

    // --- An opportunity's own name, phone and email (28 Dec 2026).
    await q(`update "Lead" set phone = '+919800000001', email = 'asha@smoke.invalid', name = 'Asha' where id = $1`, [leads[repAId][0]]);
    const contacts = { root: "opportunity", fields: ["title", "leadName", "phone", "email"].map((field) => ({ object: "opportunity", field })), orderBy: { object: "opportunity", field: "leadName", direction: "asc" } } as any;
    const asha = { "opportunity.title": "Smoke deal", "opportunity.leadName": "Asha", "opportunity.phone": "+919800000001", "opportunity.email": "asha@smoke.invalid" };
    const noLeads = await load(await person("No leads", "ALL", null, { leads: "none" }));
    for (const [who, count, label] of [[admin, 7, "an admin"], [noLeads, 7, "a role without leads"], [repA, 3, "a counsellor, only of theirs"]] as const) {
      const found = await executeReportQueryForTenant(who, contacts);
      equal([found.rows.length, found.rows[0]], [count, asha], `the student's name, phone and email of an opportunity: ${label}`);
    }
    equal((await executeReportQueryForTenant(noLeads, { ...contacts, fields: [...contacts.fields, { object: "lead", field: "name" }, { object: "lead", field: "source" }] })).rows[0], { ...asha, "lead.name": null, "lead.source": null }, "the lead itself stays closed");
    equal((await executeReportQueryForTenant(noLeads, { ...contacts, filters: [{ object: "opportunity", field: "phone", operator: "equals", value: "98000 00001" }] })).rows.length, 1, "a typed number is found however it is written");
    equal((await executeReportQueryForTenant(noLeads, { root: "activity", fields: [{ object: "opportunity", field: "leadName" }] } as any)).rows.every((row) => row["opportunity.leadName"] === null), true, "an activity without an opportunity has none");
    const hidden = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No numbers', $3, now())`, [hidden, tenantId, { fieldPermissions: { lead: { phone: "hidden", email: "hidden" } } }]);
    const shyId = await person("No numbers", "ALL", null);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [shyId, hidden]);
    const shy = await load(shyId);
    const shyRow = (await executeReportQueryForTenant(shy, contacts)).rows[0];
    equal([shyRow["opportunity.leadName"], /98000|asha@/.test(JSON.stringify(shyRow))], ["Asha", false], "the Leads field rules hide the phone and email here too");
    await refused(executeReportQueryForTenant(shy, { ...contacts, filters: [{ object: "opportunity", field: "phone", operator: "contains", value: "98" }] }), /REPORT_USES_HIDDEN_FIELD|can't see/, "nor can a filter find them out");
    await q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdAt") values ($1, $2, 'LEADS', 'phone', now())`, [randomUUID(), tenantId]);
    const fileOf = async (fields: Array<[string, string]>) => {
      const id = randomUUID();
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'File', 'OPPORTUNITIES', $3, 'TABLE', false, 1, $4, now(), now())`, [id, tenantId, { queryDefinition: { root: "opportunity", fields: fields.map(([object, field]) => ({ object, field })) } }, adminId]);
      const asked = await sensitiveColumnsForExport(tenantId, "REPORTS", { reportKind: "CUSTOM", customReportId: id });
      await q(`delete from "CustomReport" where id = $1`, [id]);
      return asked;
    };
    equal([await fileOf([["opportunity", "title"]]), await fileOf([["opportunity", "phone"]]), await fileOf([["lead", "phone"]])], [[], ["phone"], ["phone"]], "a file with the number asks for approval where an admin set that");
    // The report gets the number after the file was asked for (28 Dec 2026).
    const changed = async (approved: string[]) => {
      const [report, file] = [randomUUID(), randomUUID()];
      const design = (field: string) => ({ queryDefinition: { root: "opportunity", fields: [{ object: "opportunity", field }] } });
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'Changed', 'OPPORTUNITIES', $3, 'TABLE', false, 1, $4, now(), now())`, [report, tenantId, design("title"), adminId]);
      await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", "exportType", status, filters, columns, metadata, "queuedAt", "updatedAt") values ($1, $2, $3, 'REPORTS', 'CSV', 'QUEUED', $4, '[]', $5, now(), now())`,
        [file, tenantId, adminId, { reportKind: "CUSTOM", customReportId: report }, approved.length ? { sensitiveColumns: approved } : {}]);
      await q(`update "CustomReport" set config = $2 where id = $1`, [report, design("phone")]);
      const answer = await processExportRequest(file).then((done: any) => done.status, (error: Error) => error.message);
      await q(`delete from "CustomReport" where id = $1`, [report]);
      return answer;
    };
    equal([/changed after the file was asked for/.test(await changed([])), await changed(["phone"])], [true, "COMPLETED"], "a report that gets the number after the file was asked for gives no file without approval");

    const metric = async (input: any) => (await createMetricForTenant(admin, { visibility: "TENANT", ...input })).id;
    const taskLeads = await metric({ name: "Leads with a task", root: "lead", aggregation: "COUNT", filters: withTasks.filters });
    equal(await getMetricValueForTenant(admin, taskLeads), { value: 1 }, "a lead with three tasks is one lead");
    const bySource = await metric({ name: "Leads by source", root: "lead", aggregation: "COUNT", groupBy: { object: "lead", field: "source" } });
    const groups = (await getMetricValueForTenant(admin, bySource)).groups!;
    equal(Object.fromEntries(groups.map((group) => [group.key, group.value])), { Website: 5, Referral: 1, "(none)": 1 }, "leads by source");
    for (const group of groups) equal((await getMetricRecordsForTenant(admin, bySource, group.key)).meta.totalRows, group.value, `the records behind "${group.key}" are the ones counted`);
    equal((await getMetricRecordsForTenant(repA, bySource)).rows.length, 3, "a counsellor sees only their own records behind a shared metric");
    equal((await getMetricValueForTenant(repA, bySource)).groups!.reduce((sum, group) => sum + group.value, 0), 3, "and counts only those");

    // --- #292: how a metric was worked out before.
    const value = await metric({ name: "Deal value", root: "opportunity", aggregation: "SUM", aggregateField: { object: "opportunity", field: "amount" } });
    equal(await getMetricValueForTenant(admin, value), { value: 4700 }, "the total of every deal");
    await setMetricGovernanceForTenant(admin, value, { certificationStatus: "CERTIFIED" });
    equal((await updateMetricDefinitionForTenant(admin, value, { name: "Value of deals", aggregation: "SUM" })).certificationStatus, "CERTIFIED", "a new name leaves it checked");
    equal((await getMetricHistoryForTenant(admin, value)).changes.length, 0, "and isn't a change of the calculation");
    equal((await updateMetricDefinitionForTenant(admin, value, { aggregation: "MAX" })).certificationStatus, "UNCERTIFIED", "another calculation isn't checked yet");
    const history = await getMetricHistoryForTenant(admin, value);
    equal([history.now.aggregation, history.changes.map((change) => [change.before.aggregation, change.changedBy])], ["MAX", [["SUM", "Smoke admin"]]], "what it was before, and who changed it");
    await updateMetricDefinitionForTenant(admin, value, history.changes[0].before);
    equal([await getMetricValueForTenant(admin, value), (await getMetricHistoryForTenant(admin, value)).changes.map((change) => change.before.aggregation)], [{ value: 4700 }, ["MAX", "SUM"]], "using it again brings the figure back and is itself remembered");
    await refused(updateMetricDefinitionForTenant(repA, value, { aggregation: "MIN" }), /METRIC_NOT_FOUND/, "someone else can't change it");
    const versions = async () => Number((await q(`select count(*)::int as n from "MetricVersion" where "metricId" = $1`, [value])).rows[0].n);
    equal([await versions(), (await getMetricHistoryForTenant(repA, value)).changes.length], [2, 2], "a refused change leaves no version, and whoever sees the metric sees its history");
    equal(Number((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'METRIC_CALCULATION_CHANGED'`, [tenantId, value])).rows[0].n), 2, "the audit log records each change too");
    const short = await metric({ name: "Short-lived", root: "lead", aggregation: "COUNT" });
    await updateMetricDefinitionForTenant(admin, short, { filters: withTasks.filters as any });
    await deleteMetricForTenant(admin, short);
    equal((await q(`select 1 from "MetricVersion" where "metricId" = $1`, [short])).rowCount, 0, "a deleted metric takes its history along");

    // --- Starred reports: the person's own, on the server.
    const savedReport = async (name: string, createdBy: string, isPublic: boolean) => {
      const id = randomUUID();
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, 'LEADS', '{}', 'TABLE', $4, 1, $5, now(), now())`, [id, tenantId, name, isPublic, createdBy]);
      return id;
    };
    const [shared, privateToAdmin] = [await savedReport("Shared report", adminId, true), await savedReport("Admin's own", adminId, false)];
    equal(await getReportFavouritesForUser(repA), { standard: [], saved: [] }, "nothing is starred to start with");
    equal(await changeReportFavouritesForUser(repA, { add: ["rep_performance", `custom:${shared}`, `custom:${privateToAdmin}`, "not a key", 7] }), { standard: ["rep_performance"], saved: [{ id: shared, name: "Shared report" }] }, "a star on a report they can't open shows no name");
    await updateUserPreferencesForTenant(repA, { density: "compact", favouriteReports: [] });
    equal([(await getReportFavouritesForUser(repA)).standard, (await getReportFavouritesForUser(admin)).standard], [["rep_performance"], []], "other preferences leave stars alone, and stars are personal");
    await Promise.all(["forecast", "data_quality", "case_analytics"].map((key) => changeReportFavouritesForUser(repA, { add: [key] })));
    equal((await getReportFavouritesForUser(repA)).standard.sort(), ["case_analytics", "data_quality", "forecast", "rep_performance"], "stars added at the same moment are all kept");
    equal((await q(`select preferences ->> 'density' as density from "User" where id = $1`, [repAId])).rows[0].density, "compact", "and other preferences too");
    equal(await changeReportFavouritesForUser(repA, { remove: ["forecast", "data_quality", "case_analytics", `custom:${shared}`] }), { standard: ["rep_performance"], saved: [] }, "stars come off");
    await refused(changeReportFavouritesForUser(repA, { add: Array.from({ length: MAX_FAVOURITE_REPORTS }, (_, n) => `report_${n}`) }), /FAVOURITES_LIMIT/, "there is a limit");
    await refused(changeReportFavouritesForUser(repA, null), /NOTHING_TO_CHANGE/, "an empty change is refused");

    // --- Saved filters: also the person's own, one set per list, beside the stars.
    const city = (value: string) => ({ name: "My city", groups: [{ id: "g1", logic: "AND", conditions: [{ id: "c1", field: "source", operator: "equals", value }] }] });
    equal(await getSavedFiltersForUser(repA, "leads"), [], "no saved filters to start with");
    await changeSavedFiltersForUser(repA, { list: "leads", save: city("Pune") });
    await changeSavedFiltersForUser(repA, { list: "leads", import: [city("Pune")] });
    equal((await changeSavedFiltersForUser(repA, { list: "leads", import: [city("Delhi")] })).map((filter) => filter.name), ["My city", "My city (2)"], "a browser's filters are added once, and never over another");
    await Promise.all(["A", "B", "C"].map((name) => changeSavedFiltersForUser(repA, { list: "leads", save: { ...city(name), name } })));
    equal((await getSavedFiltersForUser(repA, "leads")).map((filter) => filter.name).sort(), ["A", "B", "C", "My city", "My city (2)"], "filters saved at the same moment are all kept");
    equal([await getSavedFiltersForUser(repA, "opportunities"), await getSavedFiltersForUser(admin, "leads")], [[], []], "each list has its own, and they are personal");
    const otherPreferences = await updateUserPreferencesForTenant(repA, { density: "comfortable", savedFilters: {} } as any);
    equal(["savedFilters" in otherPreferences, "savedFilters" in (await getUserPreferencesForTenant(repA)), (await getSavedFiltersForUser(repA, "leads")).length, (await getReportFavouritesForUser(repA)).standard], [false, false, 5, ["rep_performance"]], "other preferences leave filters and stars alone and don't carry the filters");
    equal((await changeSavedFiltersForUser(repA, { list: "leads", remove: "My city" })).length, 4, "a filter can be deleted");
    await refused(changeSavedFiltersForUser(repA, { list: "leads", import: Array.from({ length: MAX_SAVED_FILTERS }, (_, n) => ({ ...city("x"), name: `Filter ${n}` })) }), /SAVED_FILTER_LIMIT/, "there is a limit");
    await refused(changeSavedFiltersForUser(repA, { list: "payouts", save: city("x") }), /LIST_UNKNOWN/, "only the four lists");

    // --- The filter dashboards start with.
    equal(await getDashboardStartingFilter(repA), null, "dashboards start on everything");
    const lastMonth = { range: "LAST_MONTH", from: "", to: "", owner: "me" };
    await setDashboardStartingFilter(admin, lastMonth);
    equal([await getDashboardStartingFilter(repA), (await q(`select "featureFlags" -> 'generalSettings' ->> 'timezone' as zone from "TenantConfig" where "tenantId" = $1`, [tenantId])).rows[0].zone], [lastMonth, "Asia/Kolkata"], "everyone gets it, and other settings stay");
    await refused(setDashboardStartingFilter(admin, { range: "LAST_MONTH", owner: repAId }), /DASHBOARD_FILTER_INVALID/, "one person can't be the start for everyone");
    equal([await setDashboardStartingFilter(admin, null), await getDashboardStartingFilter(repA)], [null, null], "and it can be taken away");

    // --- #289: each kind of widget, with the dashboard's filters.
    const widget = async (type: string, config: object = {}, tabId: string | null = null) => (await createDashboardWidgetForTenant(admin, { title: `${type} widget`, type, config, visibility: "TENANT", tabId } as any)).id;
    const read = (id: string, applied?: ReportFilters, user = admin) => getDashboardWidgetDataForTenant(user, id, null, applied) as Promise<any>;
    const october = filters({ from: "2026-10-10", to: "2026-10-10" });
    const ofRepA = filters({ ownerIds: [repAId] });
    const ofTeam = filters({ teamId });
    const sum = (rows: any[], key = "value") => rows.reduce((total, row) => total + Number(row[key] ?? 0), 0);
    const kinds: Array<[string, string, object, (data: any) => number]> = [
      ["number of leads", "STAT", { module: "LEADS" }, Number], ["number of opportunities", "STAT", { module: "OPPORTUNITIES" }, Number], ["number of activities", "STAT", { module: "ACTIVITIES" }, Number],
      ["open opportunities", "STAT", { module: "OPPORTUNITIES", filters: { stage: { isWon: false, isLost: false } } }, Number],
      ["leads by status", "BAR", { module: "LEADS", groupBy: "status" }, sum], ["leads by source", "BAR", { module: "LEADS", groupBy: "source" }, sum], ["opportunities by stage", "BAR", { module: "OPPORTUNITIES" }, sum], ["activities by type", "BAR", { module: "ACTIVITIES" }, sum],
      ["funnel", "FUNNEL", {}, (rows) => sum(rows, "count")], ["flow", "SANKEY", {}, (data) => sum(data.links)],
      ["two-way table", "PIVOT", { pivot: { metricId: bySource, columnGroupBy: { object: "leadOwner", field: "name" } } }, (data) => Object.values(data.cells as Record<string, Record<string, number>>).flatMap((row) => Object.values(row)).reduce((a, b) => a + b, 0)],
      ["rep performance", "STAT", { reportKey: "rep_performance", metric: "leadsOwned" }, Number],
    ];
    for (const [name, type, config, count] of kinds) {
      const id = await widget(type, config);
      const figures = [];
      for (const applied of [undefined, october, ofRepA, ofTeam, filters({ from: "2020-01-01", to: "2020-01-31" })]) figures.push(count(await read(id, applied)));
      equal(figures, [7, 2, 3, 3, 0], `${name}: everything, one day, one owner, one team, an empty range`);
      equal(count(await read(id, filters({ ownerIds: [repBId] }), repA)), 0, `${name}: a filter can't widen a counsellor's access`);
    }
    for (const records of ["LEADS", "OPPORTUNITIES", "ACTIVITIES"]) {
      const id = await widget("TREND", { module: records });
      equal((await read(id)).length, 7, `${records} trend: the last 7 days`);
      equal(await read(id, filters({ from: "2026-10-09", to: "2026-10-11" })), [{ group: "09/10/2026", value: 0 }, { group: "10/10/2026", value: 2 }, { group: "11/10/2026", value: 1 }], `${records} trend: the chosen days, in the workspace's time zone`);
      const [weeks, months] = [await read(id, filters({ from: "2026-06-01", to: "2026-10-31" })), await read(id, filters({ from: "2024-01-01", to: "2026-10-31" }))];
      equal([sum(weeks), weeks.length, sum(months), months.length], [7, 22, 7, 34], `${records} trend: by week, then by month, with every record`);
    }

    // --- #174: a switched-off module, and one a role can't open.
    const deals = await widget("STAT", { module: "OPPORTUNITIES" });
    await refused(read(deals, undefined, noDeals), /Your role can't open opportunities/, "a role without opportunities can't read them in a widget");
    assert.ok(getReportQueryCatalog(admin).opportunity && !getReportQueryCatalog(noDeals).opportunity, "nor pick them in the builder"); checks++;
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'TASKS', 'DISABLED', now()) on conflict ("tenantId", "moduleKey") do update set status = 'DISABLED'`, [randomUUID(), tenantId]);
    const withoutTasks = await load(adminId);
    assert.ok(!getReportQueryCatalog(withoutTasks).task && getReportQueryCatalog(withoutTasks).lead, "tasks can't be picked once the module is off"); checks++;
    await refused(executeReportQueryForTenant(withoutTasks, withTasks), /tasks are switched off/, "nor read by a report saved before");
    await refused(getMetricValueForTenant(withoutTasks, taskLeads), /tasks are switched off/, "nor by a metric");

    // --- #294: 30 widgets for each dashboard; the PDF follows the filters.
    const tab = await createDashboardTabForTenant(admin, "Smoke tab");
    for (let n = 0; n < 30; n++) await widget("STAT", { module: "LEADS" }, tab.id);
    await refused(widget("STAT", { module: "LEADS" }, tab.id), /DASHBOARD_FULL/, "the 31st widget is refused");
    const other = await createDashboardTabForTenant(admin, "Second tab");
    await widget("BAR", { module: "LEADS", groupBy: "source" }, other.id);
    const pdf = await exportDashboardTabPdfForTenant(admin, other.id, october);
    equal(pdf.buffer.subarray(0, 5).toString("latin1"), "%PDF-", "another dashboard still takes widgets, and prints with filters");

    // --- #291: past the cap a report says so.
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", source, "createdAt", "updatedAt") select gen_random_uuid()::text, $1, $2, 'Many', $3, 'Bulk', '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second', now() from generate_series(1, $4) n`, [tenantId, leadObject, repBId, REPORT_ROW_CAP]);
    const started = Date.now();
    const many = await getMetricValueForTenant(admin, bySource);
    equal([many.partial, many.groups!.reduce((total, group) => total + group.value, 0), many.groups!.find((group) => group.key === "Referral")?.value], [true, REPORT_ROW_CAP, 1], "the newest 20,000, and it says so");
    equal(await read(await widget("STAT", { module: "LEADS" })), REPORT_ROW_CAP + 7, "a widget on leads still counts every one");
    console.log(`report-builder-smoke: ${checks} checks passed (20,000 leads in ${Date.now() - started} ms)`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

// With the tenant context a request has, so it also runs with ENFORCE_TENANT_RLS=true.
runWithTenantContext({ tenantId, userId: null, roleId: null }, main)
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
