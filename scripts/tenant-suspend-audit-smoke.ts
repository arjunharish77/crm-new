/**
 * Local-only real-database check that suspending or reactivating a workspace is recorded
 * (Section 8 #12: no reason was asked for and nothing reached the audit log):
 *   - a suspension without a reason is refused and leaves the workspace active;
 *   - with a reason, the workspace is suspended and its audit log has TENANT_SUSPENDED with who
 *     and why; reactivating adds TENANT_REACTIVATED (the note is optional);
 *   - suspending pauses a running campaign and records when it started; reactivating cancels a message held more than 7 days past its send time (with the reason) and its recipient row, keeps a newer one queued, and resumes the campaign;
 *   - after a suspension of more than 7 days the campaign stays paused (with an audit entry saying why), delayed automation steps and webhook deliveries more than 7 days overdue are cancelled (the step shows in run history), newer ones stay; Resume clears the markers;
 *   - an unknown workspace is TENANT_NOT_FOUND rather than a silent success.
 *   - B21: the actor is a platform admin with no workspace (the case that used to answer 500 after
 *     saving); each change also leaves one platform audit row, linked from the workspace copy, and
 *     an ordinary workspace user is refused without changing anything.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/tenant-suspend-audit-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { setTenantStatusForPlatformAdmin } from "../src/lib/server/admin";
import { updateMarketingCampaignStatusForTenant } from "../src/lib/server/marketing-communications";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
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
  let actorId: string | null = null;
  let membershipId: string | null = null;
  let platformRoleId: string | null = null;
  const status = async () => (await q(`select status from "Tenant" where id = $1`, [tenantId])).rows[0].status;
  const audit = async (action: string) => (await q(`select "userId", diff from "AuditLog" where "tenantId" = $1 and action = $2 and "entityId" = $1 order by "createdAt"`, [tenantId, action])).rows;
  try {
    await q(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, 'Suspend audit smoke', 'ACTIVE', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke', '{}', now())`, [roleId, tenantId]);
    const memberId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke member', 'x', $4, now())`, [memberId, tenantId, `member.${memberId.slice(0, 8)}@smoke.invalid`, roleId]);
    // A platform admin with no workspace of its own, as bootstrap creates them.
    platformRoleId = randomUUID();
    await q(`insert into "Role" (id, name, permissions, "updatedAt") values ($1, 'Smoke platform', '{}', now())`, [platformRoleId]);
    actorId = randomUUID();
    await q(`insert into "User" (id, email, name, password, "roleId", "updatedAt") values ($1, $2, 'Smoke platform admin', 'x', $3, now())`, [actorId, `platform.${actorId.slice(0, 8)}@smoke.invalid`, platformRoleId]);
    membershipId = randomUUID();
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [membershipId, actorId]);
    const actor = { id: actorId };
    const platformAudit = async (action: string) => (await q(`select id, "actorType", "actorUserId", reason from "PlatformAuditLog" where "targetTenantId" = $1 and action = $2 order by "occurredAt"`, [tenantId, action])).rows;

    await rejects(() => setTenantStatusForPlatformAdmin({ id: memberId }, tenantId, "SUSPENDED", { reason: "Not a platform admin" }), "FORBIDDEN", "an ordinary workspace user cannot suspend the workspace");
    check((await status()) === "ACTIVE", "and the workspace stays active");

    await rejects(() => setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "   " }), "SUSPEND_REASON_REQUIRED", "a suspension without a reason is refused");
    check((await status()) === "ACTIVE", "and the workspace stays active");

    await setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "Unpaid invoices" });
    check((await status()) === "SUSPENDED", "with a reason, the workspace is suspended");
    const suspended = await audit("TENANT_SUSPENDED");
    check(suspended.length === 1 && suspended[0].userId === actorId && suspended[0].diff?.reason === "Unpaid invoices", "and its audit log says who suspended it and why");
    const platformSuspended = await platformAudit("TENANT_SUSPENDED");
    check(platformSuspended.length === 1 && platformSuspended[0].actorType === "PLATFORM_ADMIN" && platformSuspended[0].actorUserId === actorId && platformSuspended[0].reason === "Unpaid invoices", "and the platform audit has one row with who and why");
    check((await q(`select metadata->>'platformAuditId' as id from "AuditLog" where "tenantId" = $1 and action = 'TENANT_SUSPENDED'`, [tenantId])).rows[0]?.id === platformSuspended[0].id, "which the workspace's own entry links to");

    await setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", {});
    check((await status()) === "ACTIVE", "reactivating needs no note");
    const reactivated = await audit("TENANT_REACTIVATED");
    check(reactivated.length === 1 && reactivated[0].userId === actorId && reactivated[0].diff?.reason === null, "and is in the audit log too");
    check((await platformAudit("TENANT_REACTIVATED")).length === 1, "and in the platform audit");

        const campaignId = randomUUID();
        await q(
          `insert into "MarketingCampaign" (id, "tenantId", name, channel, status, "launchState", "updatedAt") values ($1, $2, 'Smoke campaign', 'EMAIL', 'RUNNING', $3, now())`,
          [campaignId, tenantId, { startedBy: memberId, startedAt: new Date().toISOString(), total: 10, queued: 2, afterId: null, done: false, leaseUntil: null }],
        );
        const campaign = async () => (await q(`select status, "launchState" from "MarketingCampaign" where id = $1`, [campaignId])).rows[0];
        const suspendedAt = async () => (await q(`select "suspendedAt" from "Tenant" where id = $1`, [tenantId])).rows[0].suspendedAt;

        // A short suspension.
        await setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "Unpaid again" });
        check((await suspendedAt()) !== null, "suspending records when the suspension started");
        const paused = await campaign();
        check(paused.status === "PAUSED" && paused.launchState.statusBeforeSuspension === "RUNNING", "suspending pauses a running campaign and remembers it was running");

        const held = async (daysPastDue: number) => {
          const id = randomUUID();
          await q(
            `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, status, "nextAttemptAt", "createdAt", "updatedAt")
             values ($1, $2, 'EMAIL', 'held@smoke.invalid', 'held', 'QUEUED', now() - make_interval(days => $3::int), now(), now())`,
            [id, tenantId, daysPastDue],
          );
          await q(
            `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "outboxId", "updatedAt")
             values ($1, $2, $3, 'LEAD', $4, 'held@smoke.invalid', 'QUEUED', $5, now())`,
            [randomUUID(), tenantId, campaignId, randomUUID(), id],
          );
          return id;
        };
        const stale = await held(8);
        const recent = await held(2);
        await setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", {});
        check((await suspendedAt()) === null, "reactivating clears the suspension start");
        const outbox = async (id: string) => (await q(`select status, error from "CommunicationOutbox" where id = $1`, [id])).rows[0];
        const recipient = async (id: string) => (await q(`select status from "MarketingCampaignRecipient" where "outboxId" = $1`, [id])).rows[0].status;
        const staleRow = await outbox(stale);
        check(staleRow.status === "CANCELLED" && staleRow.error === "held over 7 days while suspended", "a message 8 days past its send time is cancelled, with the reason");
        check((await recipient(stale)) === "CANCELLED", "and so is its campaign recipient row");
        check((await outbox(recent)).status === "QUEUED" && (await recipient(recent)) === "QUEUED", "a message 2 days past its send time stays queued and goes out");
        const resumed = await campaign();
        check(resumed.status === "RUNNING" && resumed.launchState.pausedBySuspension === undefined && resumed.launchState.done === false, "after a short suspension the campaign carries on where it stopped");
        const lastReactivation = (await audit("TENANT_REACTIVATED")).at(-1);
        check(lastReactivation?.diff?.cancelledMessageCount === 1 && lastReactivation?.diff?.longSuspension === false, "the reactivation's audit entry says what was cancelled");

        // A suspension of more than 7 days.
        await setTenantStatusForPlatformAdmin(actor, tenantId, "SUSPENDED", { reason: "Long suspension" });
        await q(`update "Tenant" set "suspendedAt" = now() - interval '10 days' where id = $1`, [tenantId]);
        const automationId = randomUUID();
        await q(
          `insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "updatedAt") values ($1, $2, 'Smoke automation', $3, $4, true, 1, now())`,
          [automationId, tenantId, { type: "MANUAL" }, { nodes: [], edges: [] }],
        );
        const delayedStep = async (daysOverdue: number) => {
          const id = randomUUID();
          await q(
            `insert into "AutomationQueue" (id, "tenantId", "automationId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", "updatedAt")
             values ($1, $2, $3, 'LEAD', $4, '{}', '[]', 'PENDING', now() - make_interval(days => $5::int), now())`,
            [id, tenantId, automationId, randomUUID(), daysOverdue],
          );
          return id;
        };
        const delivery = async (daysOverdue: number) => {
          const id = randomUUID();
          await q(
            `insert into "WebhookOutbox" (id, "tenantId", "automationId", "targetUrl", "eventType", payload, status, "nextRetryAt", "updatedAt")
             values ($1, $2, $3, 'https://example.invalid/hook', 'LEAD_CREATED', '{}', 'PENDING', now() - make_interval(days => $4::int), now())`,
            [id, tenantId, automationId, daysOverdue],
          );
          return id;
        };
        const backlogAutomationId = randomUUID();
        await q(
          `insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "updatedAt") values ($1, $2, 'Smoke backlog automation', $3, $4, true, 1, now())`,
          [backlogAutomationId, tenantId, { type: "LEAD_CREATED" }, { nodes: [], edges: [] }],
        );
        const backlogEvent = async (daysOld: number) => {
          const id = randomUUID();
          const executionId = randomUUID();
          await q(
            `insert into "AutomationExecution" (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "startedAt") values ($1, $2, $3, 'QUEUED', 'LEAD', $4, '{}', '{"steps":[]}', now())`,
            [executionId, tenantId, backlogAutomationId, randomUUID()],
          );
          await q(
            `insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, "createdAt")
             values ($1, $2, '{}', 'LEAD_CREATED', 'LEAD', $3, '{}', $4, 'PENDING', now() - make_interval(days => $5::int))`,
            [id, tenantId, randomUUID(), JSON.stringify([{ automationId: backlogAutomationId, executionId }]), daysOld],
          );
          return { id, executionId };
        };
        const oldEvent = await backlogEvent(9);
        const newEvent = await backlogEvent(1);
        const oldStep = await delayedStep(9);
        const newStep = await delayedStep(1);
        const oldHook = await delivery(9);
        const newHook = await delivery(1);
        await setTenantStatusForPlatformAdmin(actor, tenantId, "ACTIVE", {});

        const kept = await campaign();
        check(kept.status === "PAUSED" && kept.launchState.keptPausedAfterSuspension === true && kept.launchState.suspendedDays === 10, "after a long suspension the campaign stays paused, marked with why");
        const campaignAudit = (await q(`select diff from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE'`, [tenantId, campaignId])).rows;
        check(campaignAudit.some((row) => String(row.diff?.reason ?? "").startsWith("Kept paused: the workspace was suspended for 10 days")), "and its audit history says so");
        const step = async (id: string) => (await q(`select status, "lastError" from "AutomationQueue" where id = $1`, [id])).rows[0];
        check((await step(oldStep)).status === "CANCELLED" && (await step(oldStep)).lastError === "held over 7 days while suspended", "a delayed step 9 days overdue is cancelled, with the reason");
        check((await step(newStep)).status === "PENDING", "a delayed step 1 day overdue still runs");
        const history = (await q(`select status, error, context from "AutomationExecution" where "tenantId" = $1 and "automationId" = $2`, [tenantId, automationId])).rows;
        check(history.length === 1 && history[0].status === "CANCELLED" && history[0].error === "held over 7 days while suspended" && history[0].context?.queueId === oldStep, "the cancelled step shows in the automation's run history");
        const hook = async (id: string) => (await q(`select status, error from "WebhookOutbox" where id = $1`, [id])).rows[0];
        check((await hook(oldHook)).status === "CANCELLED" && (await hook(oldHook)).error === "held over 7 days while suspended", "a webhook delivery 9 days overdue is cancelled, with the reason");
        check((await hook(newHook)).status === "PENDING", "a webhook delivery 1 day overdue is still sent");

        const eventState = async (event: { id: string; executionId: string }) => ({
          event: (await q(`select status, "lastError" from "AutomationEventBacklog" where id = $1`, [event.id])).rows[0],
          run: (await q(`select status, error from "AutomationExecution" where id = $1`, [event.executionId])).rows[0],
        });
        const oldState = await eventState(oldEvent);
        const newState = await eventState(newEvent);
        check(oldState.event.status === "DONE" && oldState.event.lastError === "held over 7 days while suspended", "an overflow event 9 days old is closed, with the reason");
        check(oldState.run.status === "CANCELLED" && oldState.run.error === "held over 7 days while suspended", "and its queued run is cancelled");
        check(newState.event.status === "PENDING" && newState.run.status === "QUEUED", "an overflow event 1 day old still runs");

        await updateMarketingCampaignStatusForTenant({ id: memberId, tenantId, isTenantAdmin: true } as any, campaignId, "RUNNING");
        const afterResume = await campaign();
        check(afterResume.status === "RUNNING" && afterResume.launchState.keptPausedAfterSuspension === undefined && afterResume.launchState.done === false, "an admin's Resume carries on and clears the markers");

    await rejects(() => setTenantStatusForPlatformAdmin(actor, randomUUID(), "ACTIVE", {}), "TENANT_NOT_FOUND", "an unknown workspace is reported, not a silent success");

    console.log(`tenant-suspend-audit-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    // Platform audit rows are append-only and stay (they name ids only); the fixture account goes.
    if (membershipId) await q(`delete from "PlatformAdmin" where id = $1`, [membershipId]);
    if (actorId) await q(`delete from "User" where id = $1`, [actorId]).catch(() => undefined);
    if (platformRoleId) await q(`delete from "Role" where id = $1`, [platformRoleId]).catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
