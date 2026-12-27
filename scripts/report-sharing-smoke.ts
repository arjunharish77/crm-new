/**
 * Local-only real-database check for custom report sharing (decided 2026-10-03):
 *   - a report shared with Everyone is listed to the workspace; an "Only the owner" report is
 *     listed only to its owner and admins, and others can't export or clone it;
 *   - saving without saying who can see it keeps the current choice (the builder used to reset
 *     it on every save); a report created without a choice is shared, as before;
 *   - the governed "Reports" list export works (it selected columns that don't exist) and lists
 *     only reports the person can see;
 *   - someone who can only view a report gets its records and columns, never its filters, and still
 *     sees the filtered rows on its page, in the preview and in a schedule (27 Dec 2026).
 * Temporary tenant and export files (in a temporary folder), removed afterwards.
 * Run: tsx scripts/report-sharing-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import assert from "node:assert/strict";

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "report-sharing-smoke-"));
process.env.FILE_STORAGE_ROOT = storageRoot;
process.env.FILE_STORAGE_DRIVER = "local";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  const { getPool } = await import("../src/lib/db/pool");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const reports = await import("../src/lib/repositories/reports-dashboards-postgres");
  const { exportCustomReportForTenant, getCustomReportForTenant, listCustomReportsForTenant, runCustomReportForTenant } = await import("../src/lib/server/crm");
  const { createReportScheduleForTenant, listReportSchedulesForTenant, processDueReportSchedules } = await import("../src/lib/server/report-schedules");
  const { getExportDownloadForUser, processExportRequest } = await import("../src/lib/server/exports");
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, code: string, label: string) => {
    await assert.rejects(run, (error: any) => error?.message === code, `${label} (expected ${code})`);
    checks++;
  };
  const tenantId = randomUUID();
  // As a request does: with database isolation on, nothing runs without a workspace.
  try { await runWithTenantContext({ tenantId, userId: null, roleId: null }, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Report sharing smoke', now())`, [tenantId]);
    // All record access makes a role a workspace admin in this app, so reps get Own access.
    const roles: Record<string, string> = { OWN: randomUUID(), ALL: randomUUID() };
    for (const [recordAccess, id] of Object.entries(roles)) {
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Smoke ${recordAccess}`, { recordAccess }]);
    }
    const person = async (isTenantAdmin = false) => {
      const id = randomUUID();
      const recordAccess = isTenantAdmin ? "ALL" : "OWN";
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`,
        [id, tenantId, `reports.${id.slice(0, 8)}@smoke.invalid`, roles[recordAccess]]);
      return { id, tenantId, isTenantAdmin, role: { permissions: { recordAccess } } } as any;
    };
    const owner = await person();
    const colleague = await person();
    const admin = await person(true);
    const definition = { queryDefinition: { root: "lead", fields: [{ object: "lead", field: "name", label: "Lead Name" }], filters: [], limit: 10 } };
    const listed = async (user: any) => (await reports.listCustomReportsForTenant(user)).map((row: any) => row.name).sort();

    const shared = await reports.createCustomReportForTenant(owner, { name: "Shared report", module: "LEADS", config: definition } as any);
    check(shared.isPublic === true, "a report created without a choice is shared with everyone, as before");
    const mine = await reports.createCustomReportForTenant(owner, { name: "My report", module: "LEADS", config: definition, isPublic: false } as any);

    check((await listed(owner)).join() === "My report,Shared report", "the owner sees both reports");
    check((await listed(colleague)).join() === "Shared report", "a colleague doesn't see the owner-only report");
    check((await listed(admin)).join() === "My report,Shared report", "an admin sees every report");
    await rejects(() => exportCustomReportForTenant(colleague, mine.id), "CUSTOM_REPORT_NOT_FOUND", "a colleague can't export it");
    check(typeof (await exportCustomReportForTenant(owner, mine.id)) === "string", "the owner can export it");
    await rejects(() => reports.cloneCustomReportForTenant(colleague, mine.id, "Copy"), "CUSTOM_REPORT_NOT_FOUND", "a colleague can't clone it");

    const resaved = await reports.updateCustomReportForTenant(owner, mine.id, { name: "My report", module: "LEADS", config: definition } as any);
    check(resaved?.isPublic === false, "saving without a choice keeps it owner-only");
    await reports.updateCustomReportForTenant(owner, mine.id, { name: "My report", module: "LEADS", config: definition, isPublic: true } as any);
    check((await listed(colleague)).join() === "My report,Shared report", "sharing it with everyone lists it to the colleague");
    await reports.updateCustomReportForTenant(owner, mine.id, { name: "My report", module: "LEADS", config: definition, isPublic: false } as any);

    // The request row is written directly rather than through createExportRequestForUser, which
    // also queues a job that a running worker could pick up first (writing elsewhere).
    const request = { id: randomUUID() };
    await q(`insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", status) values ($1, $2, $3, 'REPORTS', 'QUEUED')`, [request.id, tenantId, colleague.id]);
    const done: any = await processExportRequest(request.id);
    check(done.status === "COMPLETED", `the Reports list export completes (status ${done.status}${done.error ? `: ${done.error}` : ""})`);
    const csv = (await getExportDownloadForUser(colleague, request.id)).buffer.toString("utf8");
    check(csv.includes("Shared report") && !csv.includes("My report"), "and lists only the reports the colleague can see");

    // ---- What someone who can only view the report is sent ----
    await q(`insert into "TenantFeature" (id, "tenantId", "advancedReporting", "updatedAt") values ($1, $2, true, now()) on conflict do nothing`, [randomUUID(), tenantId]);
    const leadObject = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [leadObject, tenantId]);
    for (const [name, source] of [["Asha", "Referral"], ["Bala", "Walk-in"], ["Chitra", "Walk-in"]]) {
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`, [randomUUID(), tenantId, leadObject, name, source, colleague.id]);
    }
    const nameColumn = { object: "lead", field: "name", label: "Lead Name" };
    const filtered = { queryDefinition: { root: "lead", savedViewId: null, fields: [nameColumn], filters: [{ object: "lead", field: "source", operator: "equals", value: "Walk-in" }], orderBy: { object: "lead", field: "name", direction: "desc" }, limit: 50, relatedRows: "ALL" } };
    const walkIns = await reports.createCustomReportForTenant(owner, { name: "Walk-ins", module: "LEADS", config: filtered } as any);
    const old = await reports.createCustomReportForTenant(owner, { name: "Old kind", module: "LEADS", config: { filters: { source: "Walk-in" }, columns: ["name"] } } as any);
    const sentTo = async (user: any, id: string) => [(await listCustomReportsForTenant(user)).find((row: any) => row.id === id)?.config, (await getCustomReportForTenant(user, id))?.config];
    assert.deepEqual(await sentTo(colleague, walkIns.id), Array(2).fill({ queryDefinition: { root: "lead", fields: [nameColumn] } }), "a colleague gets its records and columns, not its filters"); checks++;
    assert.deepEqual(await sentTo(colleague, old.id), [{}, {}], "nor the filters of a report from before the builder"); checks++;
    for (const user of [owner, admin]) { assert.deepEqual(await sentTo(user, walkIns.id), [filtered, filtered], "its owner and an admin get all of it"); checks++; }
    const rowsFor = async (user: any, id: string, limit?: number) => (await runCustomReportForTenant(user, id, limit)).rows.map((row: any) => row["lead.name"]).join();
    check((await rowsFor(colleague, walkIns.id)) === "Chitra,Bala" && (await rowsFor(colleague, walkIns.id, 1)) === "Chitra", "the colleague's page still has the filtered rows, in its order");
    check((await rowsFor(owner, walkIns.id)) === "", "each person's own records, as before");
    await reports.updateCustomReportForTenant(owner, walkIns.id, { name: "Walk-ins", module: "LEADS", config: { queryDefinition: { ...filtered.queryDefinition, filters: [] } }, draft: true } as any);
    check((await rowsFor(colleague, walkIns.id)) === "Chitra,Bala" && !(await getCustomReportForTenant(colleague, walkIns.id))?.draft, "an unpublished change isn't used or sent");
    await rejects(() => runCustomReportForTenant(colleague, mine.id), "CUSTOM_REPORT_NOT_FOUND", "a report that isn't shared can't be run");
    // A copy shows its new owner the filters, so it is refused when one is on a field hidden from them.
    const hiding = (field: string) => ({ ...colleague, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { [field]: "hidden" } } } }] });
    for (const id of [walkIns.id, old.id]) await rejects(() => reports.cloneCustomReportForTenant(hiding("source"), id, "Copy"), "ACCESS_DENIED", "a filter on a hidden field isn't read in a copy");
    // Hidden values are taken out before the filters run, so its rows would be wrong: a message instead.
    await rejects(() => rowsFor(hiding("source"), walkIns.id), "REPORT_USES_HIDDEN_FIELD", "nor is the shared report shown with wrong rows");
    await rejects(() => exportCustomReportForTenant(hiding("source"), walkIns.id), "REPORT_USES_HIDDEN_FIELD", "nor its file");
    check((await rowsFor(hiding("email"), walkIns.id)) === "Chitra,Bala", "a hidden field it doesn't filter by changes nothing");
    for (const user of [colleague, hiding("email"), owner, admin]) check((await reports.cloneCustomReportForTenant(user, walkIns.id, "Copy")).createdBy === user.id, "anybody else can copy it");
    const viewerEmail = "viewer@smoke.invalid";
    const planned: any = await createReportScheduleForTenant({ ...colleague, email: viewerEmail }, { reportKey: `custom:${walkIns.id}`, frequency: "DAILY", format: "LINK", recipients: [viewerEmail], queryDefinition: filtered.queryDefinition });
    check(!JSON.stringify([planned, await listReportSchedulesForTenant(colleague)]).includes("Walk-in\""), "the list of schedules doesn't send the filters either");
    await q(`update "ReportSchedule" set "queryDefinition" = null, "nextRunAt" = '2000-01-01' where id = $1`, [planned.id]);
    const ran = await processDueReportSchedules(new Date("2000-01-02T06:00:00Z"));
    check(ran.processed.find((item) => item.scheduleId === planned.id)?.status === "SENT", "a schedule made without the filters is sent");
    await q(`update "CustomReport" set config = jsonb_set(config, '{queryDefinition,savedViewId}', to_jsonb($2::text)) where id = $1`, [walkIns.id, randomUUID()]);
    await q(`update "ReportSchedule" set "nextRunAt" = '2000-01-03' where id = $1`, [planned.id]);
    const failed = await processDueReportSchedules(new Date("2000-01-04T06:00:00Z"));
    check(failed.processed.find((item) => item.scheduleId === planned.id)?.status === "FAILED", "and fails, as before, when the report can't be worked out");

    console.log(`report-sharing-smoke: ${checks} checks passed`);
  }); } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    fs.rmSync(storageRoot, { recursive: true, force: true });
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
