/**
 * Local-only real-database check for the phase-A automation engine fixes:
 *   - BE-12: a statement error swallowed inside a transaction makes withTransaction throw
 *     TRANSACTION_ROLLED_BACK (instead of "succeeding" with nothing saved); bestEffort keeps it alive;
 *   - BE-1: update steps can't name system columns; allowed and custom fields are written, and the
 *     audit row of a form-triggered run is attributed to the automation's author;
 *   - BE-3: two overlapping "process due" calls run a delayed step once; a step that keeps failing
 *     with a database error ends FAILED after three attempts; an abandoned claim is recovered;
 *   - BE-4: "calculate commission" records the partner's commission once, however often it runs;
 *   - SEC-6 / decisions 15 + 17: a "wait" webhook step to an internal address fails without being
 *     called, and the run keeps what the step before it did; a "background" one lets the run finish,
 *     is queued in WebhookOutbox, fails at once when delivered, and reaches run history and the admin;
 *   - decision 3: only workspace admins create live automations; others save drafts;
 *   - BE-32 / decision 16: events above the per-minute limit queue up and run in order.
 * Temporary tenant, removed afterwards. Run: npx tsx scripts/automation-engine-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { withTransaction } from "../src/lib/db/transaction";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { bestEffort } from "../src/lib/db/transaction-safety";
import { createAutomationForTenant, processAutomationEventBacklog, processDueAutomationJobsForTenant, queueAutomationEvent, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { processWebhookOutboxRow } from "../src/lib/server/webhook-outbox";
import { createCommissionRuleForTenant } from "../src/lib/server/commission";
import { awardPointsForEvent, createGamificationRuleForTenant } from "../src/lib/server/gamification";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const rejects = async (run: () => Promise<unknown>, pattern: RegExp, label: string) => {
    await assert.rejects(run, (error: any) => pattern.test(String(error?.message)), label);
    checks++;
  };
  const tenantId = randomUUID();
  try { await runInWorkspace(tenantId, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Automation engine smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const addUser = async (label: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `${label}.${id.slice(0, 8)}@smoke.invalid`, label, roleId]);
      return id;
    };
    const adminId = await addUser("Admin");
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    const object = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]);
      return id;
    };
    const [leadObject, opportunityObject] = [await object("lead"), await object("opportunity")];
    const newLead = async () => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Smoke lead', now())`, [id, tenantId, leadObject]);
      return id;
    };
    const live = (name: string, trigger: string, nodes: Array<{ id: string; data: Record<string, unknown> }>) =>
      createAutomationForTenant(admin, {
        name, trigger: { type: trigger },
        workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, ...nodes], edges: nodes.map((node, index) => ({ source: index ? nodes[index - 1].id : "trigger", target: node.id })) },
      });

    // BE-12: a swallowed error inside a transaction is no longer a silent "success".
    const leadA = await newLead();
    await rejects(() => withTransaction(admin, async (tx) => {
      await tx.query(`update "Lead" set company = 'lost' where id = $1`, [leadA]);
      await tx.query("select 1/0").catch(() => undefined);
    }), /^TRANSACTION_ROLLED_BACK$/, "a transaction aborted by a swallowed error throws instead of reporting success");
    await withTransaction(admin, async (tx) => {
      await bestEffort(tx, "smoke", (c) => c!.query("select 1/0"));
      await tx.query(`update "Lead" set company = 'kept' where id = $1`, [leadA]);
    });
    check((await q(`select company from "Lead" where id = $1`, [leadA])).rows[0].company === "kept", "bestEffort contains the failure and the transaction commits");

    // BE-1: fields.
    await rejects(() => live("Bad field", "SMOKE_FIELDS_BAD", [{ id: "u", data: { type: "update_lead", updates: [{ field: "tenantId", value: randomUUID() }] } }]),
      /^AUTOMATION_FIELD_NOT_WRITABLE:Lead\.tenantId$/, "a live automation can't set a system column");
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "updatedAt") values ($1, $2, $3, 'intake_term', 'Intake term', 'TEXT', true, now())`, [randomUUID(), tenantId, leadObject]);
    const fieldsAutomation = await live("Fields", "SMOKE_FIELDS", [{ id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "Acme School" }, { field: "lead.intake_term", value: "Fall 2027" }] } }]);
    const leadB = await newLead();
    const formRun = await runAutomationsForEvent({ id: "public-form", tenantId }, "SMOKE_FIELDS", "LEAD", leadB, { id: leadB });
    check(formRun[0]?.status === "COMPLETED", "a form-triggered update run completes");
    check((await q(`select company from "Lead" where id = $1`, [leadB])).rows[0].company === "Acme School", "the allowed field is written");
    check((await q(`select "valueString" from "CustomFieldValue" where "recordId" = $1`, [leadB])).rows[0]?.valueString === "Fall 2027", "the custom field is written to CustomFieldValue");
    const audit = (await q(`select "userId", diff, metadata from "AuditLog" where "entityId" = $1 and action = 'UPDATE'`, [leadB])).rows[0];
    check(audit?.userId === adminId && audit.metadata?.source?.kind === "AUTOMATION" && audit.metadata.source.id === fieldsAutomation.id && audit.diff.company?.after === "Acme School" && audit.diff["customFields.intake_term"]?.after === "Fall 2027", "the audit row is attributed to the automation's author, names the automation and holds old and new values");

    // BE-3: one run for two overlapping "process due" calls.
    const queueRow = async (automationId: string, resumeNodeId: string, extra: { status?: string; attempts?: number; lease?: boolean } = {}) => {
      const id = randomUUID();
      const leadId = await newLead();
      await q(`insert into "AutomationQueue" (id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", attempts, "leaseExpiresAt", "createdAt", "updatedAt")
               values ($1, $2, $3, $4, 'LEAD', $5, $6, $7, $8, now() - interval '1 minute', $9, $10, now(), now())`,
        [id, tenantId, adminId, automationId, leadId, JSON.stringify({ id: leadId }), JSON.stringify([resumeNodeId]), extra.status ?? "PENDING", extra.attempts ?? 0, extra.lease ? new Date(Date.now() - 60_000).toISOString() : null]);
      return id;
    };
    const queueState = async (id: string) => (await q(`select status, attempts, "lastError" from "AutomationQueue" where id = $1`, [id])).rows[0];
    const runsFor = async (queueId: string, status?: string) => Number((await q(`select count(*)::int n from "AutomationExecution" where context->>'queueId' = $1 ${status ? "and status = $2" : ""}`, status ? [queueId, status] : [queueId])).rows[0].n);
    const notifyAutomation = await live("Delayed notify", "SMOKE_NEVER", [{ id: "notify", data: { type: "notify_user", userId: adminId, title: "Smoke" } }]);
    const onceId = await queueRow(notifyAutomation.id, "notify");
    await Promise.all([processDueAutomationJobsForTenant(admin, 10), processDueAutomationJobsForTenant(admin, 10)]);
    check((await queueState(onceId)).status === "COMPLETED" && (await runsFor(onceId)) === 1, "two overlapping ticks run a delayed step once");

    // BE-3: a step that fails with a database error ends FAILED after three attempts.
    const poisonAutomation = await live("Poison", "SMOKE_NEVER", [{ id: "task", data: { type: "create_task", title: "x", ownerId: "no-such-user" } }]);
    const poisonId = await queueRow(poisonAutomation.id, "task");
    for (let tick = 1; tick <= 3; tick++) {
      await processDueAutomationJobsForTenant(admin, 10);
      const state = await queueState(poisonId);
      check(state.attempts === tick && /foreign key/i.test(String(state.lastError)), `attempt ${tick} is counted with its error`);
      await q(`update "AutomationQueue" set "runAt" = now() - interval '1 minute' where id = $1`, [poisonId]);
    }
    check((await queueState(poisonId)).status === "FAILED" && (await runsFor(poisonId, "FAILED")) === 3, "after three failures the step is FAILED, each attempt in run history");
    await processDueAutomationJobsForTenant(admin, 10);
    check((await queueState(poisonId)).attempts === 3, "a FAILED step is not picked up again");

    // A notification for a person who isn't there any more doesn't stop the run.
    const goneAutomation = await live("Tell somebody who left", "SMOKE_GONE", [{ id: "tell", data: { type: "notify_user", userId: randomUUID(), title: "Smoke" } }, { id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "After the notice" }] } }]);
    const leadGone = await newLead();
    const goneRun = await runAutomationsForEvent(admin, "SMOKE_GONE", "LEAD", leadGone, { id: leadGone });
    check(goneRun[0]?.status === "COMPLETED" && (await q(`select company from "Lead" where id = $1`, [leadGone])).rows[0].company === "After the notice", "a notification for somebody who left is skipped and the run goes on");
    check(JSON.stringify((await q(`select * from "AutomationExecution" where "automationId" = $1`, [goneAutomation.id])).rows).includes("isn't there any more"), "and run history says so");

    // Points: the record first, then the person. Something that holds the lead and then gives its owner points is waited for, not run into.
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, '{"gamificationEnabled":true}')`, [randomUUID(), tenantId]);
    await createGamificationRuleForTenant(admin, { name: "Smoke points", triggerEventType: "SMOKE_POINTS", pointsAwarded: 10 });
    await live("Points, then a change", "SMOKE_POINTS", [{ id: "p", data: { type: "award_points" } }, { id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "With points" }] } }]);
    const leadPoints = await newLead();
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [leadPoints, adminId]);
    let pointsRun: Promise<any[]> = Promise.resolve([]);
    await withTransaction(admin, async (tx) => {
      await tx.query(`update "Lead" set email = 'first@smoke.invalid' where id = $1`, [leadPoints]);
      pointsRun = runAutomationsForEvent(admin, "SMOKE_POINTS", "LEAD", leadPoints, { id: leadPoints, ownerId: adminId });
      pointsRun.catch(() => undefined);
      await new Promise((next) => setTimeout(next, 1500));
      await awardPointsForEvent(admin, "LEAD", { id: leadPoints, ownerId: adminId }, "SMOKE_POINTS", { client: tx });
    });
    check((await pointsRun)[0]?.status === "COMPLETED", "two that want the same lead and the same person's points wait for each other");
    check((await q(`select count(*)::int as n from "GamificationPointsLedger" where "tenantId" = $1`, [tenantId])).rows[0].n === 1, "and the same event gave the points once");

    // BE-3: an abandoned claim (the process died mid-run) is recovered.
    const abandonedId = await queueRow(notifyAutomation.id, "notify", { status: "RUNNING", attempts: 1, lease: true });
    await processDueAutomationJobsForTenant(admin, 10);
    const recovered = await queueState(abandonedId);
    check(recovered.status === "COMPLETED" && recovered.attempts === 2, "a claim whose lease ran out is run again");

    // BE-4: the commission is recorded once.
    const partnerId = await addUser("Partner");
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", status, "updatedAt") values ($1, $2, $3, 'Smoke Partners Pvt', 'ACTIVE', now())`, [randomUUID(), tenantId, partnerId]);
    await createCommissionRuleForTenant(admin, { name: "Flat", ruleType: "FLAT", value: 5000 });
    const opportunityType = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [opportunityType, tenantId, opportunityObject]);
    const stageId = randomUUID();
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stageId, tenantId, opportunityType]);
    const opportunityId = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Smoke deal', 120000, $7, now())`,
      [opportunityId, tenantId, opportunityObject, await newLead(), opportunityType, stageId, partnerId]);
    await live("Commission", "SMOKE_COMMISSION", [{ id: "c", data: { type: "calculate_commission" } }]);
    for (let run = 0; run < 2; run++) await runAutomationsForEvent(admin, "SMOKE_COMMISSION", "OPPORTUNITY", opportunityId, { id: opportunityId });
    const ledger = (await q(`select "commissionAmount", "createdBy" from "CommissionLedger" where "opportunityId" = $1 and "entryType" = 'EARNED'`, [opportunityId])).rows;
    check(ledger.length === 1 && Number(ledger[0].commissionAmount) === 5000, "the commission is recorded once, however often the automation runs");

    // Owner decision 3: only workspace admins make an automation live; others save drafts.
    const editorRoleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Editor', '{"recordAccess":"ALL","modules":{"automations":"full","integrations":"full"}}', now())`, [editorRoleId, tenantId]);
    const editorId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Editor', 'x', $4, now())`, [editorId, tenantId, `editor.${editorId.slice(0, 8)}@smoke.invalid`, editorRoleId]);
    const editor = { id: editorId, tenantId, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { automations: "full", integrations: "full" } } } } as any;
    const editorWorkflow = { nodes: [{ id: "trigger", data: { type: "trigger" } }], edges: [] };
    await rejects(() => createAutomationForTenant(editor, { name: "Editor live", trigger: { type: "SMOKE_EDITOR" }, workflow: editorWorkflow }),
      /^AUTOMATION_PUBLISH_FORBIDDEN$/, "a non-admin can't create a live automation");
    const editorDraft: any = await createAutomationForTenant(editor, { name: "Editor draft", asDraft: true, trigger: { type: "SMOKE_EDITOR" }, workflow: editorWorkflow });
    check(editorDraft?.isActive === false && Number(editorDraft.publishedVersion) === 0, "…but can save a draft");

    // An automation saved before this release can hold a webhook address the save-time check now
    // refuses (A3-10c); such a workflow is written straight to the row. Steps run one after another.
    const liveWithRawWorkflow = async (name: string, trigger: string, nodes: Array<{ id: string; data: Record<string, unknown> }>) => {
      const automation: any = await live(name, trigger, []);
      const edges = nodes.map((node, index) => ({ source: index === 0 ? "trigger" : nodes[index - 1].id, target: node.id }));
      await q(`update "AutomationV2" set workflow = $1 where id = $2`, [JSON.stringify({ nodes: [{ id: "trigger", data: { type: "trigger" } }, ...nodes], edges }), automation.id]);
      return automation;
    };

    // SEC-6 and decisions 15 + 17, "wait for the response": an internal address is refused without
    // being called; the run stops at that step and keeps what the step before it did.
    await liveWithRawWorkflow("Internal hook", "SMOKE_HOOK", [
      { id: "before", data: { type: "update_lead", updates: [{ field: "company", value: "Kept before the hook" }] } },
      { id: "w", data: { type: "webhook", url: "http://127.0.0.1:9/collect", method: "POST" } },
      { id: "after", data: { type: "update_lead", updates: [{ field: "company", value: "Never written" }] } },
    ]);
    const hookLead = await newLead();
    const hookRun = await runAutomationsForEvent(admin, "SMOKE_HOOK", "LEAD", hookLead, { id: hookLead });
    check(hookRun[0]?.status === "FAILED" && hookRun[0]?.error === "AUTOMATION_WEBHOOK_UNSAFE_URL", "a webhook step to an internal address fails without being called");
    check((await q(`select company from "Lead" where id = $1`, [hookLead])).rows[0].company === "Kept before the hook", "the change made before the failing webhook is kept (no rollback)");
    const hookRuns = (await q(`select status, "executionLog" from "AutomationExecution" where "entityId" = $1`, [hookLead])).rows;
    const lastStep = hookRuns[0]?.executionLog?.steps?.at(-1);
    check(hookRuns.length === 1 && hookRuns[0].status === "FAILED" && lastStep?.node === "w" && lastStep?.status === "FAILED", "one run row, FAILED at the webhook step");

    // Decisions 15 + 17, "send in the background": the run carries on; the outbox worker tries the
    // delivery; its final failure reaches run history and the workspace admin.
    await liveWithRawWorkflow("Background hook", "SMOKE_BG_HOOK", [
      { id: "w", data: { type: "webhook", url: "http://127.0.0.1:9/collect", method: "POST", deliveryMode: "background" } },
      { id: "after", data: { type: "update_lead", updates: [{ field: "company", value: "Ran after the queued hook" }] } },
    ]);
    const bgLead = await newLead();
    const bgRun = await runAutomationsForEvent(admin, "SMOKE_BG_HOOK", "LEAD", bgLead, { id: bgLead });
    check(bgRun[0]?.status === "COMPLETED" && (await q(`select company from "Lead" where id = $1`, [bgLead])).rows[0].company === "Ran after the queued hook",
      "a background webhook doesn't hold up the run");
    const bgExecution = (await q(`select id from "AutomationExecution" where "entityId" = $1`, [bgLead])).rows[0];
    const delivery = (await q(`select id, status, "automationNodeId" from "WebhookOutbox" where "automationExecutionId" = $1`, [bgExecution.id])).rows[0];
    check(delivery?.status === "PENDING" && delivery.automationNodeId === "w", "the delivery waits in the outbox, pointing back at the run and step");
    await processWebhookOutboxRow(delivery.id);
    const deliveryAfter = (await q(`select status, "retryCount", "attemptLog" from "WebhookOutbox" where id = $1`, [delivery.id])).rows[0];
    check(deliveryAfter.status === "FAILED" && deliveryAfter.retryCount === 1 && deliveryAfter.attemptLog[0]?.result === "AUTOMATION_WEBHOOK_UNSAFE_URL",
      "a refused address fails at once, and the try is logged");
    const runError = (await q(`select error from "AutomationExecution" where id = $1`, [bgExecution.id])).rows[0].error;
    const adminNotices = (await q(`select count(*)::int n from "Notification" where "userId" = $1 and data->>'type' = 'automations.webhookDeliveryFailed'`, [adminId])).rows[0].n;
    check(runError === "AUTOMATION_WEBHOOK_DELIVERY_FAILED:1:AUTOMATION_WEBHOOK_UNSAFE_URL" && adminNotices === 1, "run history shows the failed delivery and the workspace admin is notified");

    // BE-32 / decision 16: events above the limit queue up and run shortly after, in order. (Without
    // Redis the per-minute limit never trips, so the first events are queued directly.)
    await live("Backlog", "SMOKE_BACKLOG", [{ id: "u", data: { type: "update_lead", updates: [{ field: "company", value: "Ran from the queue" }] } }]);
    const backlogLeads = [await newLead(), await newLead(), await newLead()];
    for (const leadId of backlogLeads.slice(0, 2)) await queueAutomationEvent(admin, "SMOKE_BACKLOG", "LEAD", leadId, { id: leadId });
    const behind = await runAutomationsForEvent(admin, "SMOKE_BACKLOG", "LEAD", backlogLeads[2], { id: backlogLeads[2] });
    check(behind[0]?.status === "QUEUED", "while events are queued, a new event queues behind them");
    const queuedRuns = (await q(`select count(*)::int n from "AutomationExecution" where "entityId" = any($1::text[]) and status = 'QUEUED'`, [backlogLeads])).rows[0].n;
    check(queuedRuns === 3, "each queued event shows a QUEUED run in the automation's history");
    const drained = await processAutomationEventBacklog({ tenantId });
    const ranInOrder = (await q(`select "entityId", status from "AutomationExecution" where "entityId" = any($1::text[]) order by "completedAt" asc`, [backlogLeads])).rows;
    check(drained.processed === 3 && ranInOrder.every((row) => row.status === "COMPLETED") && ranInOrder.map((row) => row.entityId).join() === backlogLeads.join(),
      "the worker runs every queued event, in the order they happened");
    const stillQueued = (await q(`select count(*)::int n from "AutomationEventBacklog" where "tenantId" = $1 and status <> 'DONE'`, [tenantId])).rows[0].n;
    const updatedLeads = (await q(`select count(*)::int n from "Lead" where id = any($1::text[]) and company = 'Ran from the queue'`, [backlogLeads])).rows[0].n;
    check(stillQueued === 0 && updatedLeads === 3, "the queue is empty and every lead got the automation");

    console.log(`automation-engine-smoke: ${checks} checks passed`);
  }); } finally {
    // The commission and points ledgers are append-only (a trigger blocks deletes): removed over the direct
    // connection with triggers skipped, as archive-items-smoke does.
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      await direct.query(`delete from "CommissionLedger" where "tenantId" = $1`, [tenantId]);
      await direct.query(`delete from "GamificationPointsLedger" where "tenantId" = $1`, [tenantId]);
      await direct.query("commit");
    } finally {
      await direct.end();
    }
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
