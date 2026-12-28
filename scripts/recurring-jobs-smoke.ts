/**
 * Local-only real-database check of the scheduled jobs that used to repeat themselves or get stuck (BE-16, BE-28):
 *   - task reminders, escalations and missed targets: once each, also when two runs overlap, and rows that
 *     aren't due yet don't keep the due ones waiting;
 *   - case warnings and breaches: once each; workspaces without the service desk don't block the others;
 *   - cases without an owner: each queue member once a day, not people who muted cases or whose account is off;
 *   - recommendations: records no rule matches don't come back every run;
 *   - a campaign whose launcher left is paused, the admins hear about it, and who resumes it takes it over;
 *   - journeys at risk once a week; a stored report copy that can't be made once, then hourly tries; webhooks and
 *     apps that are down once a day; surveys, app syncs and "send another way" steps that can't go don't block others;
 *   - an import finds a lead by email whatever its capitals and spaces, and never a merged-away one.
 * Temporary tenants, removed afterwards. Other tenants' due rows are handled too, so use a disposable database.
 * Run: tsx scripts/recurring-jobs-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { processDueTaskReminders, processTaskReminderEscalations, processTaskSlaBreaches } from "../src/lib/repositories/tasks-postgres";
import { alertStaleUnassignedCases, createCaseForTenant, processCaseSlaEscalations } from "../src/lib/repositories/cases-postgres";
import { processDueNextBestActionRefresh } from "../src/lib/server/next-best-action";
import { processDueCampaignLaunches, updateMarketingCampaignStatusForTenant } from "../src/lib/server/marketing-communications";
import { getImportJobReportForTenant, processImportJob } from "../src/lib/server/crm";
import { ENDED_IMPORT_ROWS } from "../src/lib/server/housekeeping";
import { executeAsSystem } from "../src/lib/db/query";
import { alertDegradedJourneys } from "../src/lib/server/marketing-journeys";
import { invalidateReportRollupsForTenant, processDueReportRollupRefreshes, processPendingReportRefreshJobs } from "../src/lib/repositories/report-rollups-postgres";
import { dispatchCaseSurveys } from "../src/lib/repositories/case-survey-postgres";
import { processDueAutomationFallbacks } from "../src/lib/server/automation-engagement";
import { processDueAppSyncs } from "../src/lib/server/marketplace-sync";
import { computeDueMetricGrainSnapshots } from "../src/lib/server/metrics";
import { refreshDueKnowledge } from "../src/lib/server/voice-bot-knowledge";
import { recoverStaleTransfers } from "../src/lib/server/transfer-recovery";
import { getQueueByClass } from "../src/lib/server/job-queue";
import { jobRegistryEntry } from "../src/lib/server/job-registry";
import { processWebhookOutbox } from "../src/lib/server/webhook-outbox";
import { processAppEventDeliveries } from "../src/lib/server/marketplace-events";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, offTenantId] = tenants;
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Jobs smoke', now())`, [id]);
    const person = async (tenant: string, name: string, admin = false, extra: { status?: string; preferences?: unknown } = {}) => {
      const roleId = randomUUID(); const id = randomUUID();
      const permissions = { recordAccess: "ALL", modules: { admin: admin ? "full" : "none", leads: "full", marketing: "full" } };
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Role ${name}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, preferences, "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`,
        [id, tenant, `jobs.${id.slice(0, 8)}@smoke.invalid`, name, roleId, extra.status ?? "ACTIVE", extra.preferences ?? {}]);
      return { id, tenantId: tenant, roleId, isTenantAdmin: admin, role: { permissions } } as any;
    };
    const admin = await person(tenantId, "Admin", true);
    const [counsellor, manager] = [await person(tenantId, "Counsellor"), await person(tenantId, "Manager")];
    const muted = await person(tenantId, "Muted", false, { preferences: { notifications: { mutedCategories: ["CASES"] } } });
    const off = await person(tenantId, "Off", false, { status: "INACTIVE" });
    const offAdmin = await person(offTenantId, "Off admin", true);
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId }, run);
    const insert = async (table: string, values: Record<string, unknown>) => {
      const all: Record<string, unknown> = { id: randomUUID(), tenantId, ...values }; const columns = Object.keys(all);
      await q(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return all.id as string;
    };
    const told = async (match: string, user?: { id: string }) => (await q(
      `select count(*)::int as n from "Notification" where "tenantId"::text = $1 and title = $2 and ($3::text is null or "userId"::text = $3)`, [tenantId, match, user?.id ?? null])).rows[0].n;
    const twice = async (run: () => Promise<unknown>) => { await Promise.all([run(), run()]); await run(); };

    // ---- tasks
    const task = (title: string, values: Record<string, unknown>) => insert("Task", { title, status: "OPEN", ownerId: counsellor.id, createdBy: admin.id, ...values });
    const reminder = await task("Reminder", { reminderAt: ago(5), metadata: { keep: "me" } });
    await twice(() => processDueTaskReminders());
    equal(await told("Task reminder"), 1, "a reminder is sent once, also when runs overlap");
    const metadata = (await q(`select metadata from "Task" where id::text = $1`, [reminder])).rows[0].metadata;
    equal([metadata.keep, typeof metadata.reminderFiredAt], ["me", "string"], "what else was stored on the task stays");
    // 110 tasks whose waiting time isn't over, all older than the one that is due.
    for (let index = 0; index < 110; index++) await task(`Waiting ${index}`, { metadata: { reminderFiredAt: ago(10) }, escalateAfterMinutes: 600, escalateToUserId: manager.id, updatedAt: ago(5000) });
    await task("Broken date", { metadata: { reminderFiredAt: "yesterday" }, escalateAfterMinutes: 1, escalateToUserId: manager.id });
    await task("Late", { metadata: { reminderFiredAt: ago(90) }, escalateAfterMinutes: 60, escalateToUserId: manager.id });
    await twice(() => processTaskReminderEscalations());
    equal(await told("Task reminder escalation"), 1, "an escalation is sent once, and 110 waiting tasks don't keep it back");
    await task("No first action", { firstActionSlaTarget: ago(30), escalateToUserId: manager.id });
    await task("Not finished", { slaTarget: ago(30), escalateToUserId: manager.id });
    const before = (await q(`select count(*)::int as n from "Notification" where "tenantId"::text = $1 and "userId"::text = $2`, [tenantId, manager.id])).rows[0].n;
    await twice(() => processTaskSlaBreaches());
    const after = (await q(`select count(*)::int as n from "Notification" where "tenantId"::text = $1 and "userId"::text = $2`, [tenantId, manager.id])).rows[0].n;
    equal(after - before, 2, "a missed target is told once for each task");

    // ---- cases
    const newCase = async (user: any, values: Record<string, unknown>) => {
      const created: any = await as(user, () => createCaseForTenant(user, { subject: "Fee question", ownerId: user.id } as any));
      const columns = Object.keys(values);
      await q(`update "Case" set ${columns.map((column, index) => `"${column}" = $${index + 2}`).join(", ")} where id::text = $1`, [created.id, ...Object.values(values)]);
      return created.id as string;
    };
    const clear = { slaWarningFiredAt: null, slaBreachedFiredAt: null, slaPausedAt: null, firstRespondedAt: null, resolvedAt: null, firstResponseDueAt: null };
    for (let index = 0; index < 3; index++) await newCase(offAdmin, { ...clear, resolutionDueAt: ago(9000), createdAt: ago(20_000) });
    const late = await newCase(admin, { ...clear, resolutionDueAt: ago(30) });
    const soon = await newCase(admin, { ...clear, resolutionDueAt: ago(-30) });
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'SERVICE_DESK', 'DISABLED')`, [randomUUID(), offTenantId]);
    await processCaseSlaEscalations(2);
    const marks = async (id: string) => { const row = (await q(`select "slaWarningFiredAt" as w, "slaBreachedFiredAt" as b from "Case" where id::text = $1`, [id])).rows[0]; return [!!row.w, !!row.b]; };
    equal([await marks(late), await marks(soon)], [[false, true], [true, false]], "late and nearly late cases are found behind older ones of a workspace without the service desk");
    equal((await q(`select count(*)::int as n from "Case" where "tenantId"::text = $1 and "slaBreachedFiredAt" is not null`, [offTenantId])).rows[0].n, 0, "whose own cases stay untouched");

    const queueId = await insert("CaseQueue", { name: "Fees" });
    for (const user of [counsellor, manager, muted, off]) await insert("CaseQueueMembership", { queueId, userId: user.id });
    const lonely = await newCase(admin, { ...clear, ownerId: null, queueId, createdAt: ago(3 * 1440) });
    const title = "Unassigned case needs attention";
    await alertStaleUnassignedCases(24, 500); await alertStaleUnassignedCases(24, 500);
    equal([await told(title), await told(title, counsellor), await told(title, manager)], [2, 1, 1], "each queue member once; nobody who muted cases or whose account is off");
    await q(`update "Notification" set "createdAt" = now() - interval '25 hours' where "tenantId"::text = $1 and title = $2`, [tenantId, title]);
    await alertStaleUnassignedCases(24, 500);
    equal(await told(title), 4, "a day later they are told again");
    await q(`update "Case" set "ownerId" = $2 where id::text = $1`, [lonely, counsellor.id]);
    await q(`update "Notification" set "createdAt" = now() - interval '25 hours' where "tenantId"::text = $1 and title = $2`, [tenantId, title]);
    await alertStaleUnassignedCases(24, 500);
    equal(await told(title), 4, "but not once somebody has the case");

    // ---- recommendations
    const now = new Date().toISOString();
    const leadObject = await insert("ObjectDefinition", { name: "lead", label: "Lead", updatedAt: now });
    const lead = (name: string, values: Record<string, unknown> = {}) => insert("Lead", { objectId: leadObject, name, status: "New", ownerId: counsellor.id, createdBy: admin.id, updatedAt: now, ...values });
    const leads = [await lead("One"), await lead("Two"), await lead("Three")];
    await insert("NextBestActionStrategy", { name: "Leads", targetModule: "LEAD" });
    const seen = async () => (await q(`select "recordId", count(*)::int as n from "NextBestActionDecisionLog" where "tenantId"::text = $1 group by 1`, [tenantId])).rows;
    await processDueNextBestActionRefresh(2); await processDueNextBestActionRefresh(2); await processDueNextBestActionRefresh(2);
    const rows = await seen();
    equal([rows.map((row: any) => row.recordId).sort(), rows.every((row: any) => row.n === 1)], [[...leads].sort(), true], "with two at a time all three leads get their turn, each once");

    // ---- a campaign whose launcher left
    const state = { startedBy: off.id, startedAt: now, total: 3, queued: 1, afterId: null, done: false, leaseUntil: null };
    const campaignId = await insert("MarketingCampaign", { name: "Open day", channel: "SMS", status: "RUNNING", launchState: state, createdBy: admin.id, body: "Hello", audienceType: "MANUAL", audienceConfig: { recipients: [] } });
    await processDueCampaignLaunches(50, 1000); await processDueCampaignLaunches(50, 1000);
    const campaign = async () => (await q(`select status, "launchState" from "MarketingCampaign" where id = $1`, [campaignId])).rows[0];
    equal([(await campaign()).status, (await campaign()).launchState.lastError], ["PAUSED", "CAMPAIGN_LAUNCHER_LEFT"], "it is paused");
    equal([await told("A campaign was paused"), await told("A campaign was paused", admin)], [1, 1], "and the admin is told once");
    await as(admin, () => updateMarketingCampaignStatusForTenant(admin, campaignId, "RUNNING"));
    const resumed = await campaign();
    equal([resumed.status, resumed.launchState.startedBy, resumed.launchState.queued, "launcherLeft" in resumed.launchState], ["RUNNING", admin.id, 1, false], "whoever resumes it carries the launch on from where it was");

    // ---- journeys
    const automationId = await insert("AutomationV2", { name: "Nurture", trigger: { type: "MANUAL" }, workflow: { nodes: [] }, updatedAt: now });
    const journey = (name: string, values: Record<string, unknown> = {}) => insert("MarketingJourney", { automationId, name, targetModule: "LEAD", status: "ACTIVE", createdBy: counsellor.id, ...values });
    await journey("Nurture");
    await insert("MarketingJourney", { tenantId: offTenantId, automationId, name: "Switched off", targetModule: "LEAD", status: "ACTIVE", createdBy: offAdmin.id });
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select gen_random_uuid()::text, $1, key, 'DISABLED' from unnest(array['JOURNEY_ORCHESTRATION', 'MARKETPLACE']) key on conflict do nothing`, [offTenantId]);
    await insert("AutomationQueue", { automationId, entityType: "LEAD", entityId: leads[0], status: "FAILED", runAt: now });
    await alertDegradedJourneys(); await alertDegradedJourneys();
    equal(await told("Marketing journey needs attention"), 1, "a journey at risk is told once, also next to one that can't be checked");

    // ---- stored report copies
    await insert("ReportRefreshState", { reportKey: "no_such_report", refreshIntervalMinutes: 1 });
    for (let index = 0; index < 3; index++) { await processDueReportRollupRefreshes(); await Promise.all([processPendingReportRefreshJobs(), processPendingReportRefreshJobs()]); }
    const jobs = async () => (await q(`select count(*)::int as n from "ReportRefreshJob" where "tenantId"::text = $1 and status = 'FAILED'`, [tenantId])).rows[0].n;
    equal([await jobs(), await told("Report rollup refresh failed")], [1, 1], "a copy that can't be made isn't tried again at once");
    await invalidateReportRollupsForTenant(tenantId); await processDueReportRollupRefreshes(); await processPendingReportRefreshJobs();
    equal(await jobs(), 1, "nor because a record changed meanwhile");
    await q(`update "ReportRefreshState" set "lastCompletedAt" = now() - interval '2 hours' where "tenantId"::text = $1`, [tenantId]);
    await processDueReportRollupRefreshes(); await processPendingReportRefreshJobs();
    equal([await jobs(), await told("Report rollup refresh failed")], [2, 1], "an hour later it is, without another notice");

    // ---- surveys
    for (let index = 0; index < 4; index++) await newCase(admin, { resolvedAt: ago(100 + index), requesterEmail: null, requesterPhone: null });
    const asked = await newCase(admin, { resolvedAt: ago(10), requesterEmail: "parent@smoke.invalid" });
    await dispatchCaseSurveys(2);
    equal((await q(`select "caseId" from "CaseSurveyResponse" where "tenantId"::text = $1`, [tenantId])).rows.map((row: any) => row.caseId), [asked], "a survey goes out behind four cases with nobody to ask");

    // ---- apps and webhooks
    const app = (name: string) => insert("MarketplaceApp", { name, ownerId: admin.id, webhookUrl: "https://app.smoke.invalid/hook" });
    const [gone, live] = [await app("Gone"), await app("Live")];
    const install = async (appId: string, status: string) => { const installId = await insert("TenantAppInstall", { appId, status, requestedBy: admin.id, createdAt: ago(600) }); await insert("TenantAppSyncConfig", { installId, syncCadenceMinutes: 1, enabledModules: ["leads"] }); await insert("TenantAppPermissionGrant", { installId, moduleKey: "leads", scope: "read" }); return installId; };
    await install(gone, "UNINSTALLED"); const liveInstall = await install(live, "INSTALLED");
    const synced = async () => (await q(`select count(*)::int as n, count(*) filter (where status = 'FAILED')::int as failed from "TenantAppSyncRun" where "installId" = $1`, [liveInstall])).rows[0];
    await processDueAppSyncs(1);
    equal([(await synced()).n, await told("App sync failed")], [1, 1], "a removed app doesn't take the place of one that can sync");
    await processDueAppSyncs(1);
    equal((await synced()).n, 1, "one that failed waits before it is tried again");
    await q(`update "TenantAppSyncRun" set "createdAt" = now() - interval '5 minutes' where "installId" = $1`, [liveInstall]);
    await processDueAppSyncs(1);
    equal([await synced(), await told("App sync failed")], [{ n: 2, failed: 2 }, 1], "what a failed sync held is sent again, and the notice isn't repeated");
    const subscriptionId = await insert("WebhookSubscription", { url: "https://hook.smoke.invalid/in", events: JSON.stringify(["LEAD_CREATED"]), updatedAt: now });
    for (let index = 0; index < 3; index++) {
      await insert("WebhookOutbox", { subscriptionId, eventType: "LEAD_CREATED", payload: {}, status: "PENDING", retryCount: 50, updatedAt: now });
      await insert("TenantAppDelivery", { appId: live, eventType: "LEAD_CREATED", payload: {}, attempts: 50, status: index ? "PENDING" : "SENDING", updatedAt: ago(30) });
    }
    // An address that doesn't answer is tried once in a run, so three events take three runs.
    for (let run = 0; run < 3; run++) { await processWebhookOutbox(); await processAppEventDeliveries(); }
    equal([await told("Webhook delivery failing"), await told("App delivery failing")], [1, 1], "three events that can't be delivered are one notice");
    equal((await q(`select count(*)::int as n from "TenantAppDelivery" where "tenantId"::text = $1 and status = 'FAILED'`, [tenantId])).rows[0].n, 3, "one left half sent by a worker that stopped is taken up again");

    // ---- an automation's "send another way"
    const firstMessage = await insert("CommunicationOutbox", { channel: "EMAIL", recipient: "a@smoke.invalid", body: "Hello", status: "FAILED", sourceType: "AUTOMATION" });
    const link = (outboxId: string, minutes: number) => q(`insert into "AutomationMessageLink" ("tenantId", "outboxId", "automationId", "nodeId", "entityType", "entityId", "fallbackState", "fallbackDueAt", "fallbackReason") values ($1, $2, $3, 'step', 'LEAD', $4, 'DUE', $5, 'HARD_BOUNCE')`, [tenantId, outboxId, automationId, leads[0], ago(minutes)]);
    await q(`update "AutomationV2" set workflow = $2 where id::text = $1`, [automationId, { nodes: [{ id: "step", data: { type: "send_email", to: "a@smoke.invalid", message: "Hello", fallbackChannel: "SMS", fallbackTo: "12", fallbackMessage: "Hello" } }] }]);
    await link(firstMessage, 60);
    await processDueAutomationFallbacks({ limit: 1 }); await processDueAutomationFallbacks({ limit: 1 });
    equal((await q(`select "fallbackState" as state, "fallbackReason" as reason from "AutomationMessageLink" where "tenantId"::text = $1`, [tenantId])).rows, [{ state: "SKIPPED", reason: "INVALID_RECIPIENT" }], "one that can't be sent is given up, not tried every minute");

    // These two only change the order they work in: it has to be valid SQL.
    await computeDueMetricGrainSnapshots(5); await refreshDueKnowledge(1);

    // ---- import
    const merged = await lead("Merged away", { email: "asha@smoke.invalid", mergedIntoId: leads[0], createdAt: ago(9000) });
    const asha = await lead("Asha", { email: "Asha@Smoke.invalid" });
    const importId = await insert("ImportJob", {
      userId: admin.id, module: "LEAD", filePath: "leads.csv", status: "QUEUED", updatedAt: now, cancelRequested: false,
      mapping: { fields: [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "Company", target: "company" }], duplicateMode: "UPDATE" },
      rows: JSON.stringify([{ Name: "Asha K", Email: " asha@smoke.INVALID ", Company: "School A" }]), stats: { total: 1 }, errors: "[]",
    });
    await processImportJob(importId);
    const job = (await q(`select status, stats, errors from "ImportJob" where id::text = $1`, [importId])).rows[0];
    equal([job.stats.updated, job.stats.created], [1, 0], `the row updates a lead instead of adding one: ${JSON.stringify(job)}`);
    const company = async (id: string) => (await q(`select company from "Lead" where id::text = $1`, [id])).rows[0].company;
    equal([await company(asha), await company(merged)], ["School A", null], "the live lead, not the merged-away one");
    // ---- the rows of failed, rejected and cancelled imports: gone 14 days later, the rest of the import stays
    const ended = (status: string, days: number, values: Record<string, unknown> = {}) => insert("ImportJob", { userId: admin.id, module: "LEAD", filePath: "ended.csv", status, updatedAt: ago(days * 1440),
      cancelRequested: false, mapping: {}, rows: JSON.stringify([{ Name: "Kiran", Email: "kiran@example.com" }]), stats: { total: 1, failed: 1 }, errors: JSON.stringify([{ row: 1, message: "Stopped" }]),
      report: { version: 1, entries: [[1, "F", null, "Stopped"]], gaps: [], processedUntil: 1 }, ...values });
    const [oldFailed, ...oldStopped] = [await ended("FAILED", 15), await ended("REJECTED", 15), await ended("CANCELLED", 15)];
    const others = [await ended("FAILED", 13), await ended("REJECTED", 13), await ended("CANCELLED", 13), await ended("QUEUED", 15), await ended("PROCESSING", 15), await ended("PENDING_APPROVAL", 15)];
    const stored = async (id: string) => (await q(`select status, rows, stats, errors, report, "updatedAt" from "ImportJob" where id::text = $1`, [id])).rows[0];
    const [beforeOld, beforeOthers, reportBefore] = [await stored(oldFailed), await Promise.all(others.map(stored)), await as(admin, () => getImportJobReportForTenant(admin, oldFailed))];
    await twice(() => executeAsSystem(ENDED_IMPORT_ROWS, [5000]));
    equal(await stored(oldFailed), { ...beforeOld, rows: null }, "a failed import loses its rows after 14 days, and keeps its counts, errors and report");
    equal((await Promise.all(oldStopped.map(stored))).map((row) => [row.status, row.rows, row.report.entries.length]), [["REJECTED", null, 1], ["CANCELLED", null, 1]], "so do a rejected and a cancelled one");
    equal([beforeOld.rows.length, await as(admin, () => getImportJobReportForTenant(admin, oldFailed))], [1, reportBefore], "its row report is the same as before");
    equal(await Promise.all(others.map(stored)), beforeOthers, "newer ones, and imports that wait or run, keep theirs");
    await q(`delete from "ImportJob" where id::text = any($1::text[])`, [[oldFailed, ...oldStopped, ...others]]);
    if (process.env.REDIS_URL) {
      const lost = await insert("ImportJob", { userId: admin.id, module: "LEAD", filePath: "lost.csv", status: "QUEUED", updatedAt: ago(10), cancelRequested: false, mapping: {}, rows: "[]", stats: {}, errors: "[]" });
      const queue = getQueueByClass(jobRegistryEntry("imports.process").queueClass);
      const first = await recoverStaleTransfers(); const second = await recoverStaleTransfers();
      const queued = await queue.getJob(`import-${lost}`);
      equal([first.requeued >= 1, second.requeued, queued?.data.importJobId], [true, 0, lost], "an import that never reached the queue is queued again, once");
      await queued?.remove();
      const old = (values: Record<string, unknown>) => ({ userId: admin.id, status: "QUEUED", updatedAt: ago(3 * 1440), ...values });
      const oldImport = await insert("ImportJob", old({ module: "LEAD", filePath: "old.csv", cancelRequested: false, mapping: {}, rows: "[]", stats: {}, errors: "[]" }));
      const oldExport = await insert("ExportRequest", old({ moduleName: "LEADS" }));
      const [oldRun, again] = [await recoverStaleTransfers(), await recoverStaleTransfers()];
      equal([oldRun.failed, again.failed, (await q(`select status from "ImportJob" where id::text = $1`, [oldImport])).rows[0].status, (await q(`select status from "ExportRequest" where id::text = $1`, [oldExport])).rows[0].status, await queue.getJob(`import-${oldImport}`) ?? null],
        [2, 0, "FAILED", "FAILED", null], "one that waited for days is not run any more");
      equal([await told("Import failed"), await told("Export failed")], [1, 1], "and the person who asked is told");
    }
    console.log(`recurring-jobs-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 5; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1)`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
