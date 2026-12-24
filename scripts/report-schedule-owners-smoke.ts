/**
 * Local-only real-database check of report schedules whose creator left (owner decision, 23 Dec
 * 2026): paused, admins told once, handed over by an admin only, and deletable after being sent.
 * Also: a file of any report goes only to the person who set it up.
 * Temporary tenants, removed afterwards. Run: tsx scripts/report-schedule-owners-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createReportScheduleForTenant, deleteReportScheduleForTenant, processDueReportSchedules, updateReportScheduleForTenant } from "../src/lib/repositories/report-schedules-postgres";
import { handOverSchedule, listSchedulesWithoutOwner, pauseSchedulesWithoutOwner } from "../src/lib/server/report-schedule-owners";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refuses = async (work: () => Promise<unknown>, code: string, label: string) => { await assert.rejects(work, (error: Error) => error.message === code, label); checks++; };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  try {
    for (const id of [tenantId, otherTenantId]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Schedule smoke', now())`, [id]);
      await q(`insert into "TenantFeature" (id, "tenantId", "advancedReporting", "updatedAt") values ($1, $2, true, now()) on conflict do nothing`, [randomUUID(), id]);
    }
    const role = async (tenant: string, permissions: object) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Smoke ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      return id;
    };
    const admin = await role(tenantId, { recordAccess: "ALL", modules: { admin: "full", reports: "full" } });
    const staff = await role(tenantId, { recordAccess: "OWN", modules: { reports: "full" } });
    const foreign = await role(otherTenantId, { recordAccess: "ALL", modules: { admin: "full", reports: "full" } });
    const person = async (name: string, roleId: string, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `${name}.${id.slice(0, 6)}@smoke.invalid`, name, roleId]);
      return id;
    };
    const ids = { admin: await person("admin", admin), admin2: await person("admin2", admin), staff: await person("staff", staff), off: await person("off", staff), gone: await person("gone", admin), foreign: await person("foreign", foreign, otherTenantId) };
    const schedule = async (userId: string, reportKey = "funnel_conversion_by_stage", tenant = tenantId, active = true) => {
      const id = randomUUID();
      await q(`insert into "ReportSchedule" (id, "tenantId", "userId", "reportKey", recipients, format, frequency, "nextRunAt", "isActive") values ($1, $2, $3, $4, $5, 'LINK', 'DAILY', now() - interval '3 days', $6)`,
        [id, tenant, userId, reportKey, ["a@smoke.invalid"], active]);
      return id;
    };
    const s = { off1: await schedule(ids.off), off2: await schedule(ids.off, "lead_source_roi"), gone: await schedule(ids.gone), staff: await schedule(ids.staff), foreign: await schedule(ids.foreign, undefined, otherTenantId) };
    const isActive = async (id: string) => (await q(`select "isActive" from "ReportSchedule" where id = $1`, [id])).rows[0]?.isActive;
    const notes = async (userId: string, event = "REPORT_SCHEDULES_PAUSED") => (await q(`select title, message from "Notification" where "userId" = $1 and data ->> 'event' = $2 order by title`, [userId, event])).rows;

    equal((await pauseSchedulesWithoutOwner()).paused, 0, "nobody has left: nothing paused");
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [ids.off]);
    await q(`update "User" set "deletedAt" = now() where id = $1`, [ids.gone]);
    const runs = await Promise.all([pauseSchedulesWithoutOwner(), pauseSchedulesWithoutOwner()]);
    equal(runs[0].paused + runs[1].paused, 3, "two workers together pause each schedule once");
    equal(await Promise.all([s.off1, s.off2, s.gone, s.staff, s.foreign].map(isActive)), [false, false, false, true, true], "only schedules of people who left are paused");
    equal((await notes(ids.admin)).map((row) => row.title), ["2 scheduled reports were paused", "A scheduled report was paused"], "an admin gets one message per person who left");
    equal((await notes(ids.admin2)).length, 2, "every admin is told");
    equal([(await notes(ids.staff)).length, (await notes(ids.foreign)).length], [0, 0], "staff and other workspaces are not told");
    equal((await pauseSchedulesWithoutOwner()).paused, 0, "the next run neither pauses nor tells again");
    equal((await notes(ids.admin)).length, 2, "no repeat messages");

    const as = async <T>(id: string, work: (user: any) => Promise<T>) => {
      const user: any = await getCurrentUserById(id);
      return runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, () => work(user));
    };
    equal((await as(ids.admin, listSchedulesWithoutOwner)).map((row: any) => row.id).sort(), [s.off1, s.off2, s.gone].sort(), "admin list");
    equal((await as(ids.foreign, listSchedulesWithoutOwner)).length, 0, "another workspace's admin sees none");
    await refuses(() => as(ids.staff, listSchedulesWithoutOwner), "FORBIDDEN", "staff can't list");
    const give = (by: string, id: string, ownerId: string, recipients = ["new@smoke.invalid"]) => as(by, (user) => handOverSchedule(user, id, { ownerId, recipients }));
    await refuses(() => give(ids.staff, s.off1, ids.staff), "FORBIDDEN", "staff can't hand over");
    await refuses(() => give(ids.foreign, s.off1, ids.foreign), "SCHEDULE_NOT_FOUND", "another workspace can't take it");
    await refuses(() => give(ids.admin, s.staff, ids.admin), "SCHEDULE_NOT_FOUND", "an active colleague's schedule can't be taken");
    await refuses(() => give(ids.admin, s.off1, ids.gone), "SCHEDULE_OWNER_INVALID", "not to someone who left");
    await refuses(() => give(ids.admin, s.off1, ids.foreign), "SCHEDULE_OWNER_INVALID", "not to another workspace");
    await refuses(() => give(ids.admin, s.off2, ids.staff), "REPORT_ACCESS_DENIED", "not to someone who can't open the report");
    await refuses(() => give(ids.admin, s.off1, ids.staff, ["nonsense"]), "RECIPIENTS_REQUIRED", "needs a real address");
    equal(await isActive(s.off1), false, "a refusal leaves it paused");

    await give(ids.admin, s.off1, ids.staff);
    const row = (await q(`select "userId", recipients, "isActive", "nextRunAt" > now() as later from "ReportSchedule" where id = $1`, [s.off1])).rows[0];
    equal(row, { userId: ids.staff, recipients: ["new@smoke.invalid"], isActive: true, later: true }, "handed over, switched on, next run ahead");
    equal((await notes(ids.staff, "REPORT_SCHEDULE_HANDED_OVER")).length, 1, "the new owner is told");
    equal((await q(`select count(*)::int as n from "AuditLog" where "entityId" = $1 and "entityType" = 'REPORT_SCHEDULE'`, [s.off1])).rows[0].n, 1, "audited");
    equal((await pauseSchedulesWithoutOwner()).paused, 0, "stays on under the new owner");

    const calls = await schedule(ids.off, "counsellor_performance", tenantId, false);
    await q(`update "ReportSchedule" set format = 'CSV' where id = $1`, [calls]);
    await assert.rejects(() => give(ids.admin, calls, ids.admin2, ["someone.else@smoke.invalid"]), (error: any) => /new owner can see/.test(error?.userMessage), "a call report file can't go to other people");
    checks++;
    equal(await isActive(calls), false, "and it stays paused");

    // A file goes only to its owner, for every report; an older schedule that breaks this is paused.
    const says = async (work: () => Promise<unknown>, label: string) => { await assert.rejects(work, (error: any) => /Send a link instead/.test(error?.userMessage), label); checks++; };
    const mail = (await q(`select email from "User" where id = $1`, [ids.admin2])).rows[0].email as string;
    const make = (input: object) => as(ids.admin2, (user) => createReportScheduleForTenant(user, { reportKey: "funnel_conversion_by_stage", frequency: "DAILY", ...input })) as Promise<any>;
    for (const format of ["CSV", "XLSX", "PDF"] as const) await says(() => make({ format, recipients: [mail, "b@smoke.invalid"] }), `${format}: not to other people`);
    const own = await make({ format: "CSV", recipients: [mail] });
    equal(own.isActive, true, "a file to its owner");
    await says(() => as(ids.admin2, (user) => updateReportScheduleForTenant(user, own.id, { recipients: ["b@smoke.invalid"] })), "nor can others be added later");
    // Long ago, so only this schedule is due.
    await q(`update "ReportSchedule" set recipients = $2, "nextRunAt" = '2000-01-01T00:00:00Z' where id = $1`, [own.id, [mail, "b@smoke.invalid"]]);
    const run = await as(ids.admin2, () => processDueReportSchedules(new Date("2000-01-01T06:00:00Z"))) as Awaited<ReturnType<typeof processDueReportSchedules>>;
    equal(run.processed.map((item) => [item.scheduleId, item.status]), [[own.id, "FAILED"]], "an older one isn't sent");
    equal([await isActive(own.id), (await notes(ids.admin2)).filter((item) => /sent as a file/.test(item.message)).length], [false, 1], "it is paused and its owner told once");
    equal((await q(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1`, [tenantId])).rows[0].n + (await q(`select count(*)::int as n from "ExportRequest" where "tenantId" = $1`, [tenantId])).rows[0].n, 0, "no file made, no email queued");
    await says(() => as(ids.admin2, (user) => updateReportScheduleForTenant(user, own.id, { isActive: true })), "it can't just be switched on again");
    await as(ids.admin2, (user) => updateReportScheduleForTenant(user, own.id, { format: "LINK", isActive: true }));
    equal(await isActive(own.id), true, "as a link it runs again");

    const report = randomUUID();
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'Private list', 'LEADS', '{}', 'TABLE', false, 1, $3, now(), now())`, [report, tenantId, ids.off]);
    const custom = await schedule(ids.off, `custom:${report}`, tenantId, false);
    equal((await as(ids.admin, listSchedulesWithoutOwner)).find((item: any) => item.id === custom)?.reportName, "Private list", "saved report shown by name");
    await refuses(() => give(ids.admin, custom, ids.staff), "SCHEDULE_REPORT_HIDDEN", "a private saved report can't go to someone who can't open it");
    await give(ids.admin, custom, ids.admin2);
    equal(await isActive(custom), true, "an admin can take it");

    const delivery = randomUUID();
    await q(`insert into "ReportEmailDelivery" (id, "tenantId", "scheduleId", "reportKey", recipients, subject, body) values ($1, $2, $3, 'x', '{}', 'x', '{}')`, [delivery, tenantId, s.gone]);
    await as(ids.staff, (user) => deleteReportScheduleForTenant(user, s.gone));
    equal(await isActive(s.gone), false, "staff can't delete it");
    await as(ids.admin, (user) => deleteReportScheduleForTenant(user, s.staff));
    equal(await isActive(s.staff), true, "an admin can't delete an active colleague's");
    await as(ids.admin, (user) => deleteReportScheduleForTenant(user, s.gone));
    equal(await isActive(s.gone), undefined, "an admin deletes one that was already sent");
    equal((await q(`select "scheduleId" from "ReportEmailDelivery" where id = $1`, [delivery])).rows, [{ scheduleId: null }], "what was sent is kept");
    await as(ids.staff, (user) => deleteReportScheduleForTenant(user, s.staff));
    equal(await isActive(s.staff), undefined, "people still delete their own");
    console.log(`report-schedule-owners-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["ReportEmailDelivery", "ReportSchedule", "Notification", "AuditLog", "CustomReport", "User", "Role", "TenantFeature"]) await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [[tenantId, otherTenantId]]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [[tenantId, otherTenantId]]);
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
