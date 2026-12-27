/**
 * Local-only real-database check of approving a scheduled report file once (owner decision,
 * 24 Dec 2026: "B"): a file with sensitive columns waits for an admin and is emailed once approved;
 * later runs go out without asking until the report or its schedule changes; a rejection pauses the
 * schedule. Temporary tenants, removed afterwards. Run: tsx scripts/report-schedule-approval-smoke.ts
 */
import { createRequire } from "module";
import { createHash, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createReportScheduleForTenant, deleteReportScheduleForTenant, getReportDeliveryDownload, getReportDeliveryInfo, processDueReportSchedules, retryFailedReportSchedules, sendApprovedReportFiles, updateReportScheduleForTenant } from "../src/lib/repositories/report-schedules-postgres";
import { decideApprovalItem, listPendingApprovalsForTenant } from "../src/lib/server/approval-inbox";
import { createExportRequestForUser, processExportRequest } from "../src/lib/server/exports";
import { getHeavyCrmQueue } from "../src/lib/server/job-queue";
import { listApprovedSchedules, takeBackApproval } from "../src/lib/server/report-schedule-approvals";
import { handOverSchedule } from "../src/lib/server/report-schedule-owners";
import { resolveLocalStoragePath } from "../src/lib/storage/file-storage";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refuses = async (work: () => Promise<unknown>, code: string, label: string) => { await assert.rejects(work, (error: Error) => error.message === code, label); checks++; };
  // The export queue is a stand-in: this check makes the files itself, so it needs no Redis, and a
  // worker that happens to run can't take them first.
  const redisUrl = process.env.REDIS_URL;
  process.env.REDIS_URL = "redis://127.0.0.1:1";
  const queue = getHeavyCrmQueue();
  queue.on("error", () => undefined);
  queue.add = (async () => ({})) as unknown as typeof queue.add;
  if (redisUrl === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = redisUrl;
  const [tenantId, otherTenantId] = [randomUUID(), randomUUID()];
  const tenants = [tenantId, otherTenantId];
  try {
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Schedule approval smoke', now())`, [id]);
      await q(`insert into "TenantFeature" (id, "tenantId", "advancedReporting", "updatedAt") values ($1, $2, true, now()) on conflict do nothing`, [randomUUID(), id]);
    }
    const role = async (tenant: string, permissions: object) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Smoke ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      return id;
    };
    const adminRole = await role(tenantId, { recordAccess: "ALL", modules: { admin: "full", reports: "full" } });
    const staffRole = await role(tenantId, { recordAccess: "OWN", modules: { reports: "full", leads: "write" } });
    const person = async (name: string, roleId: string, tenant = tenantId) => {
      const id = randomUUID(), email = `${name}.${id.slice(0, 6)}@smoke.invalid`;
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, email, name, roleId]);
      return { id, email };
    };
    const admin = await person("admin", adminRole), admin2 = await person("admin2", adminRole);
    // Several owners, because one person may ask for ten files an hour.
    const owner = await person("owner", staffRole), second = await person("second", staffRole), third = await person("third", staffRole);
    const foreignAdmin = await person("foreign", await role(otherTenantId, { recordAccess: "ALL", modules: { admin: "full", reports: "full" } }), otherTenantId);
    const as = async <T>(who: { id: string }, work: (user: any) => Promise<T>) => {
      const user: any = await getCurrentUserById(who.id);
      return runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, () => work(user));
    };
    const sensitive = (fieldKey: string) => q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdBy") values ($1, $2, 'REPORTS', $3, $4)`, [randomUUID(), tenantId, fieldKey, admin.id]);
    await sensitive("phone");

    const row = async (id: string) => (await q(`select "isActive", "lastStatus", "retryCount", "nextRetryAt" is not null as retrying, "fileApproval" from "ReportSchedule" where id = $1`, [id]))[0];
    const requestOf = async (id: string) => (await row(id)).fileApproval?.waiting?.exportRequestId as string;
    const statusOf = async (requestId: string) => (await q(`select status from "ExportRequest" where id = $1`, [requestId]))[0]?.status;
    const emails = async (who: { email: string }) => (await q(`select count(*)::int as c from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, who.email]))[0].c as number;
    const told = async (who: { id: string }, event: string) => (await q(`select count(*)::int as c from "Notification" where "userId" = $1 and data ->> 'event' = $2`, [who.id, event]))[0].c as number;
    const make = (who: { id: string; email: string }, input: object = {}) => as(who, (user) => createReportScheduleForTenant(user, { reportKey: "funnel_conversion_by_stage", frequency: "DAILY", format: "CSV", recipients: [who.email], ...input })) as Promise<any>;
    // The due run itself isn't scoped to a workspace yet (needed before ENFORCE_TENANT_RLS is switched
    // on), so with isolation on it only works inside one, as report-schedule-owners-smoke runs it.
    const inWorkspace = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);
    // Long ago, one day after another, so only the schedule being checked is due.
    let day = 1;
    const run = async (id: string) => {
      day += 1;
      const at = new Date(Date.UTC(2000, 0, day, 6));
      await q(`update "ReportSchedule" set "nextRunAt" = case when id = $1 then $2::timestamptz else now() end where "tenantId" = $3`, [id, new Date(at.getTime() - 3_600_000).toISOString(), tenantId]);
      const result = await inWorkspace(() => processDueReportSchedules(at));
      return result.processed.find((item) => item.scheduleId === id)?.status ?? "NOT RUN";
    };
    const decide = (who: { id: string }, requestId: string, decision: "APPROVE" | "REJECT") => as(who, (user) => decideApprovalItem(user, "EXPORT_REQUEST", requestId, decision));

    // ---- The first run waits ----------------------------------------------------------------------------------------
    const main1 = (await make(owner)).id as string;
    equal(await run(main1), "WAITING_APPROVAL", "a file with sensitive columns waits instead of failing");
    const firstAsk = await requestOf(main1);
    equal([await statusOf(firstAsk), await emails(owner), (await row(main1)).retrying], ["PENDING_APPROVAL", 0, false], "an admin is asked; nothing is sent or tried again");
    equal([await told(admin, "REPORT_SCHEDULE_APPROVAL"), await told(admin2, "REPORT_SCHEDULE_APPROVAL"), await told(owner, "REPORT_SCHEDULE_APPROVAL")], [1, 1, 0], "every admin is told once");
    const item = (await as(admin, listPendingApprovalsForTenant)).find((entry) => entry.entityId === firstAsk)!;
    equal([item.title === "Scheduled report: Pipeline by stage (CSV)", item.summary.includes(owner.email), /later ones, until the report or its schedule changes/.test(item.summary)], [true, true, true], "the inbox names the report, who gets it, and what approving means");
    equal(await run(main1), "WAITING_APPROVAL", "the next run waits too");
    const secondAsk = await requestOf(main1);
    equal([await statusOf(firstAsk), await statusOf(secondAsk), await told(admin, "REPORT_SCHEDULE_APPROVAL")], ["CANCELLED", "PENDING_APPROVAL", 1], "it replaces the first ask, without telling the admins again");
    await sendApprovedReportFiles();
    equal([await emails(owner), await requestOf(main1)], [0, secondAsk], "nothing goes out before the decision");

    // ---- Approved once ----------------------------------------------------------------------------------------------
    await refuses(() => decide(owner, secondAsk, "APPROVE"), "FORBIDDEN", "its owner can't approve it");
    await refuses(() => decide(foreignAdmin, secondAsk, "APPROVE"), "EXPORT_REQUEST_NOT_PENDING_APPROVAL", "nor another workspace's admin");
    await decide(admin, secondAsk, "APPROVE");
    equal((await row(main1)).fileApproval.approved.columns, ["phone"], "the approval is kept on the schedule, for those columns");
    equal((await q(`select count(*)::int as c from "AuditLog" where "entityType" = 'REPORT_SCHEDULE' and "entityId" = $1 and "userId" = $2`, [main1, admin.id]))[0].c, 1, "and in the audit log");
    await processExportRequest(secondAsk);
    await Promise.all([sendApprovedReportFiles(), sendApprovedReportFiles()]);
    equal([await emails(owner), (await row(main1)).lastStatus, await requestOf(main1)], [1, "SENT", undefined], "the approved file is emailed once, even with two workers");
    equal((await q(`select "exportRequestId" from "ReportEmailDelivery" where "scheduleId" = $1`, [main1])).map((entry) => entry.exportRequestId), [secondAsk], "and it is the file that was approved");
    // A delivery left at PENDING is emailed a second time, as raw data, by the communications worker (found 25 Dec 2026).
    equal((await q(`select count(*)::int as c from "ReportEmailDelivery" where "tenantId" = $1 and status = 'PENDING'`, [tenantId]))[0].c, 0, "and nothing is left for the worker to send again");
    // The link opens the file for its owner only (owner, 24 Dec 2026: "A" on the emailed link).
    const delivery = (await q(`select id from "ReportEmailDelivery" where "scheduleId" = $1`, [main1]))[0].id as string;
    const mail = (await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, owner.email]))[0].body as string;
    equal([mail.includes(`/dashboard/reports/files/${delivery}`), mail.includes("/api/public/")], [true, false], "the email links to the page that asks for sign-in");
    equal([(await as(owner, (user) => getReportDeliveryInfo(user, delivery))).name, (await as(owner, (user) => getReportDeliveryDownload(user, delivery))).filename.endsWith(".csv")], ["Pipeline by stage", true], "its owner gets the file");
    for (const [who, label] of [[admin, "not an admin"], [second, "not a colleague"], [foreignAdmin, "not another workspace"]] as const) await refuses(() => as(who, (user) => getReportDeliveryDownload(user, delivery)), "REPORT_DELIVERY_NOT_FOUND", label);
    equal((await q(`select count(*)::int as c from "AuditLog" where "entityType" = 'REPORT_EMAIL_DELIVERY' and "entityId" = $1 and "userId" = $2`, [delivery, owner.id]))[0].c, 1, "one download, in the audit log under its owner");
    equal([await run(main1), await emails(owner), (await as(admin, listPendingApprovalsForTenant)).length], ["SENT", 2, 0], "the next run goes out without asking");

    // ---- Only what was approved ---------------------------------------------------------------------------------------
    const forged = await as(owner, (user) => createExportRequestForUser(user, { moduleName: "REPORTS", exportType: "CSV", filters: { reportKind: "INBUILT", reportKey: "funnel_conversion_by_stage" }, metadata: { approvedWithSchedule: main1, scheduleId: main1, columns: ["phone"] } }));
    equal(forged?.status, "PENDING_APPROVAL", "an export asked for by hand isn't covered, whatever it claims");
    await sensitive("email");
    equal(await run(main1), "WAITING_APPROVAL", "a column marked sensitive later is asked about");
    await decide(admin, await requestOf(main1), "APPROVE");
    equal((await row(main1)).fileApproval.approved.columns.sort(), ["email", "phone"], "and approved with the rest");
    await as(owner, (user) => updateReportScheduleForTenant(user, main1, { isActive: true, nextRunAt: "2000-01-20T06:00:00Z" }));
    equal(!!(await row(main1)).fileApproval.approved, true, "another time of day keeps the approval");
    await as(owner, (user) => updateReportScheduleForTenant(user, main1, { frequency: "WEEKLY", dayOfWeek: 1 }));
    equal((await row(main1)).fileApproval, null, "another frequency ends it");
    equal(await run(main1), "WAITING_APPROVAL", "so the next run asks again");

    // ---- Rejected -----------------------------------------------------------------------------------------------------
    const rejected = await requestOf(main1);
    await decide(admin, rejected, "REJECT");
    const after = await row(main1);
    equal([await statusOf(rejected), after.isActive, after.lastStatus, after.fileApproval, await told(owner, "REPORT_SCHEDULE_REJECTED")], ["REJECTED", false, "REJECTED", null, 1], "a rejection pauses the schedule and tells its owner");
    equal([await run(main1), await emails(owner)], ["NOT RUN", 2], "nothing more is made or sent");
    await as(owner, (user) => updateReportScheduleForTenant(user, main1, { isActive: true }));
    equal(await run(main1), "WAITING_APPROVAL", "switched on again, it asks again");

    // ---- Changed while it waits ------------------------------------------------------------------------------------------
    const stale = await requestOf(main1);
    await as(owner, (user) => updateReportScheduleForTenant(user, main1, { isActive: false }));
    equal([await statusOf(stale), (await row(main1)).fileApproval, (await row(main1)).lastStatus], ["CANCELLED", null, null], "pausing it withdraws the ask");
    const report = randomUUID();
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'Lead phones', 'LEADS', '{"columns": ["name"]}', 'TABLE', false, 1, $3, now(), now())`, [report, tenantId, second.id]);
    const saved = (await make(second, { reportKey: `custom:${report}` })).id as string;
    const edit = (columns: string) => q(`update "CustomReport" set config = $2 where id = $1`, [report, `{"columns": [${columns}]}`]);
    equal(await run(saved), "WAITING_APPROVAL", "a saved report waits too");
    equal((await as(admin, listPendingApprovalsForTenant)).some((entry) => entry.title === "Scheduled report: Lead phones (CSV)"), true, "under its own name");
    const savedAsk = await requestOf(saved);
    await edit('"name", "phone"');
    await refuses(() => decide(admin, savedAsk, "APPROVE"), "REPORT_SCHEDULE_CHANGED", "edited meanwhile, it can't be approved unseen");
    equal(await statusOf(savedAsk), "CANCELLED", "and the ask is withdrawn");
    equal(await run(saved), "WAITING_APPROVAL", "the next run asks about the new version");
    await decide(admin, await requestOf(saved), "APPROVE");
    const madeAfter = await requestOf(saved);
    await edit('"name", "email"');
    await q(`update "ExportRequest" set status = 'COMPLETED' where id = $1`, [madeAfter]);
    await sendApprovedReportFiles();
    equal([await emails(second), (await row(saved)).lastStatus], [0, null], "edited between the approval and the email, the file isn't sent");
    equal(await run(saved), "WAITING_APPROVAL", "and the approval doesn't cover the edited report");
    await q(`update "CustomReport" set name = 'Renamed' where id = $1`, [report]);
    await decide(admin, await requestOf(saved), "APPROVE");
    equal(!!(await row(saved)).fileApproval.approved, true, "a new name changes nothing");

    // ---- A saved report that draws from a view (27 Dec 2026) ---------------------------------------------------------------
    const fifth = await person("fifth", staffRole);
    const view = randomUUID(), fromView = randomUUID();
    const tab = (value: string, more: object = {}) => ({ id: "t1", name: "Mine", module: "LEADS", columns: ["name"], filters: { logic: "AND", conditions: [{ id: randomUUID(), field: "status", operator: "equals", value }] }, ...more });
    const setView = (tabs: object[], name = "Hot leads") => q(`update "CustomReport" set config = $2, name = $3, "updatedAt" = now() where id = $1`, [view, JSON.stringify({ tabs }), name]);
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'Hot leads', 'LEADS', $3, 'SAVED_VIEW', true, 1, $4, now(), now())`, [view, tenantId, JSON.stringify({ tabs: [tab("NEW")] }), admin.id]);
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "currentVersion", "createdBy", "createdAt", "updatedAt") values ($1, $2, 'From a view', 'LEADS', $3, 'TABLE', false, 1, $4, now(), now())`,
      [fromView, tenantId, JSON.stringify({ queryDefinition: { root: "lead", savedViewId: view, fields: [{ object: "lead", field: "name" }, { object: "lead", field: "phone" }] } }), fifth.id]);
    const viewed = (await make(fifth, { reportKey: `custom:${fromView}` })).id as string;
    const approveViewed = async () => { await decide(admin, await requestOf(viewed), "APPROVE"); await processExportRequest(await requestOf(viewed)); await sendApprovedReportFiles(); };
    equal(await run(viewed), "WAITING_APPROVAL", "a report on a view waits");
    const viewAsk = await requestOf(viewed);
    await setView([tab("CONTACTED")]);
    await refuses(() => decide(admin, viewAsk, "APPROVE"), "REPORT_SCHEDULE_CHANGED", "the view was edited meanwhile: it can't be approved unseen");
    equal(await run(viewed), "WAITING_APPROVAL", "the next run asks about the view as it is now");
    await approveViewed();
    equal([await run(viewed), await emails(fifth)], ["SENT", 2], "approved once, it goes out");
    await setView([tab("CONTACTED", { name: "Renamed tab", columns: ["name", "email"], sort: { field: "name", order: "asc" } }), tab("NEW", { module: "TASKS" })], "Renamed view");
    equal(await run(viewed), "SENT", "a new name, other columns or another tab of the view change nothing in the file");
    await setView([tab("LOST")]);
    equal([await run(viewed), await emails(fifth), (await as(admin, listApprovedSchedules)).some((entry) => entry.id === viewed)], ["WAITING_APPROVAL", 3, false], "other leads would go out: it asks again");
    await setView([]);
    equal(await run(viewed), "WAITING_APPROVAL", "the same when the view's conditions are taken off");
    await setView([tab("LOST")]);
    await run(viewed);
    await approveViewed();

    // Approved before the view counted: its key stands until the view is changed after the approval.
    const older = (await q(`select s."userId", s."reportKey", s.recipients, r.content from "ReportSchedule" s, (select jsonb_build_array(module, config, "chartType")::text as content from "CustomReport" where id = $2) r where s.id = $1`, [viewed, fromView]))[0];
    const olderKey = createHash("sha256").update(JSON.stringify([older.userId, older.reportKey, older.content, null, older.recipients, "CSV", "DAILY", null, null])).digest("hex");
    const approveBefore = (ago: string) => q(`update "ReportSchedule" set "fileApproval" = jsonb_build_object('approved', jsonb_build_object('key', $2::text, 'columns', '["phone", "email"]'::jsonb, 'by', $3::text, 'at', to_char((now() - $4::interval) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) where id = $1`, [viewed, olderKey, admin.id, ago]);
    await q(`update "CustomReport" set "updatedAt" = now() - interval '3 days' where id = $1`, [view]);
    await approveBefore("1 day");
    const before = await emails(fifth);
    equal([await run(viewed), await emails(fifth), (await as(admin, listApprovedSchedules)).some((entry) => entry.id === viewed)], ["SENT", before + 1, true], "an approval from before goes on, and stays in the admins' list");
    await as(fifth, (user) => updateReportScheduleForTenant(user, viewed, { isActive: true, nextRunAt: "2000-01-20T06:00:00Z" }));
    equal(!!(await row(viewed)).fileApproval.approved, true, "saving the schedule keeps it");
    await setView([tab("NEW")]);
    equal(await run(viewed), "WAITING_APPROVAL", "until the view is changed");
    await approveViewed();
    equal((await row(viewed)).fileApproval.approved.key === olderKey, false, "the next approval is of the new kind");
    // One that was asked about before, and is decided after (another owner, because of the ten files an hour).
    const sixth = await person("sixth", staffRole);
    await q(`update "CustomReport" set "updatedAt" = now() - interval '3 days' where id = $1`, [view]);
    await q(`update "CustomReport" set "isPublic" = true where id = $1`, [fromView]);
    const asked = (await make(sixth, { reportKey: `custom:${fromView}` })).id as string;
    const askedKey = createHash("sha256").update(JSON.stringify([sixth.id, older.reportKey, older.content, null, [sixth.email], "CSV", "DAILY", null, null])).digest("hex");
    const askBefore = () => q(`update "ReportSchedule" set "fileApproval" = jsonb_set(jsonb_set("fileApproval", '{waiting,key}', to_jsonb($2::text)), '{waiting,runAt}', to_jsonb($3::text)) where id = $1`, [asked, askedKey, new Date(Date.now() - 86_400_000).toISOString()]);
    await run(asked);
    await askBefore();
    const askedSoFar = await told(admin, "REPORT_SCHEDULE_APPROVAL");
    equal([await run(asked), await told(admin, "REPORT_SCHEDULE_APPROVAL")], ["WAITING_APPROVAL", askedSoFar], "an ask from before is replaced without telling the admins again");
    await askBefore();
    await decide(admin, await requestOf(asked), "APPROVE");
    await processExportRequest(await requestOf(asked));
    await sendApprovedReportFiles();
    equal(await emails(sixth), 1, "and can still be approved and sent");

    // ---- The file couldn't be made, a deleted schedule, a new owner -----------------------------------------------------
    const failing = (await make(third)).id as string;
    await run(failing);
    await decide(admin, await requestOf(failing), "APPROVE");
    await q(`update "ExportRequest" set status = 'FAILED', error = 'Disk full' where id = $1`, [await requestOf(failing)]);
    await sendApprovedReportFiles();
    const failed = await row(failing);
    equal([failed.lastStatus, failed.retryCount, failed.retrying, await emails(third)], ["FAILED", 1, true, 0], "an approved file that couldn't be made is tried again");
    await inWorkspace(() => retryFailedReportSchedules(new Date(Date.now() + 600_000)));
    equal([(await row(failing)).lastStatus, await emails(third)], ["SENT", 1], "and the retry goes out under the same approval");
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [third.id]);
    const thirdFile = (await q(`select id from "ReportEmailDelivery" where "scheduleId" = $1 and status = 'SENT'`, [failing]))[0].id as string;
    await as(admin, (user) => handOverSchedule(user, failing, { ownerId: second.id }));
    await refuses(() => as(second, (user) => getReportDeliveryDownload(user, thirdFile)), "REPORT_DELIVERY_NOT_FOUND", "a schedule's new owner doesn't get files made with the old owner's access");
    equal((await row(failing)).fileApproval, null, "a new owner's file is a different one: the approval ends");
    equal(await run(failing), "WAITING_APPROVAL", "so it asks again");
    const orphan = await requestOf(failing);
    await as(second, (user) => deleteReportScheduleForTenant(user, failing));
    equal([(await q(`select id from "ReportSchedule" where id = $1`, [failing])).length, await statusOf(orphan)], [0, "CANCELLED"], "deleting the schedule withdraws its ask");

    // ---- An admin takes an approval back --------------------------------------------------------------------------------
    const fourth = await person("fourth", staffRole);
    const kept = (await make(fourth)).id as string;
    await run(kept);
    await decide(admin, await requestOf(kept), "APPROVE");
    await processExportRequest(await requestOf(kept));
    await sendApprovedReportFiles();
    const sentBefore = await emails(fourth);
    const listed = (await as(admin, listApprovedSchedules)).find((entry) => entry.id === kept)!;
    equal([listed.columns.sort(), listed.ownerName, listed.approvedByName, listed.isActive], [["email", "phone"], (await q(`select name from "User" where id = $1`, [fourth.id]))[0].name, (await q(`select name from "User" where id = $1`, [admin.id]))[0].name, true], "admins see what goes out without asking, and who approved it");
    equal((await as(foreignAdmin, listApprovedSchedules)).length, 0, "another workspace's admin sees none of it");
    await refuses(() => as(fourth, listApprovedSchedules), "FORBIDDEN", "its owner can't open that list");
    await refuses(() => as(fourth, (user) => takeBackApproval(user, kept)), "FORBIDDEN", "nor take an approval back");
    await refuses(() => as(foreignAdmin, (user) => takeBackApproval(user, kept)), "APPROVAL_NOT_FOUND", "nor can another workspace's admin");
    const [first, again] = await Promise.allSettled([as(admin, (user) => takeBackApproval(user, kept)), as(admin2, (user) => takeBackApproval(user, kept))]);
    equal([first.status, again.status].sort(), ["fulfilled", "rejected"], "two admins at once: it is taken back once");
    equal([(await row(kept)).isActive, (await row(kept)).fileApproval, await told(fourth, "REPORT_SCHEDULE_APPROVAL_TAKEN_BACK")], [true, null, 1], "the schedule stays on and its owner is told");
    equal((await as(admin, listApprovedSchedules)).some((entry) => entry.id === kept), false, "it leaves the list");
    equal([await run(kept), await emails(fourth)], ["WAITING_APPROVAL", sentBefore], "and the next file waits again");
    await decide(admin, await requestOf(kept), "APPROVE");
    const making = await requestOf(kept);
    await as(admin, (user) => takeBackApproval(user, kept));
    await q(`update "ExportRequest" set status = 'COMPLETED' where id = $1`, [making]);
    await sendApprovedReportFiles();
    equal([await emails(fourth), (await row(kept)).lastStatus], [sentBefore, null], "taken back while the approved file is still being made, that file isn't emailed");

    // A link carries no data, so it never needs approval.
    const link = (await make(admin2, { format: "LINK" })).id as string;
    equal([await run(link), (await row(link)).fileApproval], ["SENT", null], "a link never waits");
    console.log(`report-schedule-approval-smoke: ${checks} checks passed`);
  } finally {
    for (const id of tenants) await rm(resolveLocalStoragePath(`exports/${id}`), { recursive: true, force: true }).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId' and table_name in (select tablename from pg_tables where schemaname = 'public')`)).map((entry) => entry.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]).catch(() => undefined);
    await pool.end();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
