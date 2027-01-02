/**
 * Local-only real-database check that every automation step does real work, or fails loudly:
 *   - a step type the engine has no code for fails the run, and the run's step log names the step;
 *   - "Distribute lead" assigns the lead an owner by the workspace's rules, in the run's transaction;
 *   - "Calculate partner commission" records one EARNED row per deal and partner, however often the
 *     automation runs (the ledger is append-only, so this is enforced by a check, not an update);
 *   - a "wait" webhook to a refused address stops the run at that step and keeps the earlier step's change;
 *   - a time set in a step ("Due at", "Resume at", a date-time field) is the workspace's time, not the server's;
 *   - "Award points" and "Evaluate badges" write points and a badge for the record's owner.
 * Temporary tenant, removed afterwards (the append-only ledgers are cleared with triggers skipped).
 * Run: tsx scripts/automation-step-handlers-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { processDueAutomationJobs, runAutomationsForEvent as runForEvent } from "../src/lib/repositories/automations-postgres";
import { listStagesForType } from "../src/lib/repositories/stages-postgres";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { forgetWorkspaceSetup } from "../src/lib/server/workspace-setup-cache";

// As in production, whatever this computer is set to: the server and its database sessions run in UTC.
process.env.TZ = "UTC";
process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ""} -c timezone=UTC`.trim();

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  // What a person's request does runs in that person's workspace, as the server does it, so the checks also
  // hold with row security on. The worker's sweep has no workspace of its own and runs without one.
  const asUser = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: null }, work);
  const runAutomationsForEvent = (...args: Parameters<typeof runForEvent>) => asUser(args[0], () => runForEvent(...args));
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Step handlers smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL"}', now())`, [roleId, tenantId]);
    const person = async (label: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `steps.${id.slice(0, 8)}@smoke.invalid`, label, roleId]);
      return id;
    };
    const adminId = await person("Admin");
    const partnerId = await person("Partner");
    const repId = await person("Rep");
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as any;
    for (const [name, label] of [["lead", "Lead"], ["opportunity", "Opportunity"]]) {
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $4, now())`, [randomUUID(), tenantId, name, label]);
    }
    const objectId = (name: string) => q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name]).then((r) => r.rows[0].id as string);
    const type = await asUser(admin, () => createOpportunityTypeConfigForTenant(admin, { name: "Smoke type" }));
    const stageId = (await asUser(admin, () => listStagesForType(admin, type.id)))[0].id;
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "createdBy", "updatedAt", tags) values ($1, $2, $3, 'Steps lead', 'Website', $4, now(), '{}')`, [leadId, tenantId, await objectId("lead"), adminId]);
    const opportunityId = randomUUID();
    await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, 'Steps deal', 70000, $7, $8, now(), '{}')`, [opportunityId, tenantId, await objectId("opportunity"), leadId, type.id, stageId, partnerId, adminId]);
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", status, "updatedAt") values ($1, $2, $3, 'Smoke Partners', 'ACTIVE', now())`, [randomUUID(), tenantId, partnerId]);
    await q(`insert into "CommissionRule" (id, "tenantId", name, "ruleType", value, priority, "isActive") values ($1, $2, '8 percent', 'PERCENTAGE', 8, 1, true)`, [randomUUID(), tenantId]);

    const automation = async (triggerType: string, steps: Array<Record<string, unknown>>) => {
      const id = randomUUID();
      const nodes = [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))];
      const edges = steps.map((_, index) => ({ source: index === 0 ? "trigger" : `s${index - 1}`, target: `s${index}` }));
      await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, 'Smoke', $3, $4, true, 1, $5, now())`, [id, tenantId, { type: triggerType }, { nodes, edges }, adminId]);
      return id;
    };
    const lastExecution = async (automationId: string) => (await q(`select status, error, "executionLog" from "AutomationExecution" where "automationId" = $1 order by "startedAt" desc limit 1`, [automationId])).rows[0];

    // An unknown step fails the run and the log names it.
    const retired = await automation("LEAD_CREATED", [{ type: "retired_step", label: "Retired" }]);
    const failed = await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
    const failedRun = await lastExecution(retired);
    check(failed.some((r: any) => r.automationId === retired && r.status === "FAILED"), "an unhandled step fails the run");
    check(failedRun.error === "AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step", "run history keeps the reason");
    const failedSteps = failedRun.executionLog.steps;
    check(failedSteps.at(-1).node === "s0" && failedSteps.at(-1).status === "FAILED" && failedSteps.at(-1).error === failedRun.error, "the step log marks the failing step and why");
    await q(`delete from "AutomationV2" where id = $1`, [retired]);

    // Distribute lead.
    await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", priority, strategy, "isActive", "updatedAt") values ($1, $2, 'Everything to the rep', 'LEAD', 1, 'ROUND_ROBIN', true, now())`, [randomUUID(), tenantId]);
    const ruleId = (await q(`select id from "AssignmentRule" where "tenantId" = $1 limit 1`, [tenantId])).rows[0].id;
    {
      await q(`insert into "DistributionTarget" (id, "tenantId", "ruleId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, ruleId, repId]);
      const distribute = await automation("LEAD_CREATED", [{ type: "distribute_lead", label: "Distribute" }]);
      await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
      const run = await lastExecution(distribute);
      check(run.status === "COMPLETED", "distribute_lead completes");
      check((await q(`select "ownerId" from "Lead" where id = $1`, [leadId])).rows[0].ownerId === repId, "the lead is assigned to the rule's target");
      check(/^Assigned to /.test(run.executionLog.steps.at(-1).result), "run history shows who got it");
      await q(`delete from "AutomationV2" where id = $1`, [distribute]);
    }

    // A step with nothing to do says so in the run history, and the run goes on.
    {
      const nothing = await automation("LEAD_CREATED", [
        { type: "apply_task_playbook", label: "Playbook", playbookId: randomUUID(), taskPlaybookId: randomUUID() },
        { type: "tag_lead", label: "Tag after", value: "AFTER_NOTHING" },
      ]);
      await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
      const run = await lastExecution(nothing);
      const step = run.executionLog.steps.find((item: any) => item.node === "s0");
      check(run.status === "COMPLETED", "a step with nothing to do doesn't fail the run");
      check(step.status === "SKIPPED" && /playbook/i.test(step.result), "the run history says the playbook is gone");
      check(((await q(`select tags from "Lead" where id = $1`, [leadId])).rows[0].tags as string[]).includes("AFTER_NOTHING"), "and the next step still runs");
      await q(`delete from "AutomationV2" where id = $1`, [nothing]);
    }

    // Commission: once per deal and partner.
    const commission = await automation("OPPORTUNITY_STAGE_CHANGED", [{ type: "calculate_commission", label: "Commission" }]);
    const earned = async () => Number((await q(`select count(*)::int n from "CommissionLedger" where "tenantId" = $1 and "opportunityId" = $2 and "entryType" = 'EARNED'`, [tenantId, opportunityId])).rows[0].n);
    const fireOpportunity = () => runAutomationsForEvent(admin, "OPPORTUNITY_STAGE_CHANGED", "OPPORTUNITY", opportunityId, { id: opportunityId, ownerId: partnerId });
    await fireOpportunity();
    check((await earned()) === 1, "the commission step records one EARNED row");
    const amount = Number((await q(`select "commissionAmount" from "CommissionLedger" where "tenantId" = $1`, [tenantId])).rows[0].commissionAmount);
    check(amount === 5600, "at 8% of the deal amount");
    await fireOpportunity();
    await fireOpportunity();
    check((await earned()) === 1, "running the automation again records nothing more");
    await q(`delete from "AutomationExecution" where "automationId" = $1`, [commission]);
    await Promise.all([fireOpportunity(), fireOpportunity(), fireOpportunity()]);
    check((await earned()) === 1, "three runs at the same moment still record one row");
    check((await lastExecution(commission)).status === "COMPLETED", "and the runs complete");
    await q(`delete from "AutomationV2" where id = $1`, [commission]);

    // A "wait" webhook to an address the guard refuses: the run stops at that step, the step before
    // it keeps its change, nothing after it runs, and no transaction is open during the call.
    {
      const hook = await automation("LEAD_CREATED", [
        { type: "tag_lead", label: "Tag", value: "BEFORE_HOOK" },
        { type: "webhook", label: "Hook", url: "http://127.0.0.1:9/never", method: "POST" },
        { type: "tag_lead", label: "Tag after", value: "AFTER_HOOK" },
      ]);
      const results = await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
      const run = await lastExecution(hook);
      check(results.some((r: any) => r.automationId === hook && r.status === "FAILED" && r.error === "AUTOMATION_WEBHOOK_UNSAFE_URL"), "a refused webhook address stops the run");
      check(run.status === "FAILED" && run.error === "AUTOMATION_WEBHOOK_UNSAFE_URL", "run history keeps the reason");
      const hookSteps = run.executionLog.steps.map((step: any) => [step.node, step.status]);
      check(JSON.stringify(hookSteps) === JSON.stringify([["trigger", "COMPLETED"], ["s0", "COMPLETED"], ["s1", "FAILED"]]), "the log marks the webhook step as the failing one");
      const tags = (await q(`select tags from "Lead" where id = $1`, [leadId])).rows[0].tags as string[];
      check(tags.includes("BEFORE_HOOK"), "the step before the webhook kept its change");
      check(!tags.includes("AFTER_HOOK"), "steps after the webhook did not run");
      check(Number((await q(`select count(*)::int n from "AutomationExecution" where "automationId" = $1`, [hook])).rows[0].n) === 1, "one run-history row per run");
      await q(`delete from "AutomationV2" where id = $1`, [hook]);
    }

    // A run left RUNNING by a crashed process is failed by the worker sweep once it is 15 minutes old.
    {
      const stale = await automation("LEAD_CREATED", [{ type: "tag_lead", label: "Tag", value: "X" }]);
      const insertRun = async (minutesOld: number) => {
        const id = randomUUID();
        await q(`insert into "AutomationExecution" (id, "tenantId", "automationId", status, "entityType", "entityId", context, "executionLog", "startedAt") values ($1, $2, $3, 'RUNNING', 'LEAD', $4, '{}', '{"steps":[]}', now() - ($5 || ' minutes')::interval)`, [id, tenantId, stale, leadId, String(minutesOld)]);
        return id;
      };
      const old = await insertRun(20);
      const fresh = await insertRun(2);
      await processDueAutomationJobs(1);
      const statusOf = async (id: string) => (await q(`select status, error from "AutomationExecution" where id = $1`, [id])).rows[0];
      check((await statusOf(old)).status === "FAILED" && (await statusOf(old)).error === "AUTOMATION_RUN_INTERRUPTED", "a stale RUNNING run is marked interrupted");
      check((await statusOf(fresh)).status === "RUNNING", "a recent RUNNING run is left alone");
      await q(`delete from "AutomationV2" where id = $1`, [stale]);
    }

    // Update the lead, then add it to a list: the add must not wait on the lead lock the update
    // holds, and an automation the add triggers (it also tags the lead) must run after the commit.
    {
      const listId = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Smoke list', 'STATIC', true, $3, now())`, [listId, tenantId, adminId]);
      const caseless = await automation("LEAD_CREATED", [
        { type: "tag_lead", label: "Tag", value: "BEFORE_LIST" },
        { type: "add_to_list", label: "Add", listId },
      ]);
      const nested = await automation("LEAD_ADDED_TO_LIST", [{ type: "tag_lead", label: "Tag", value: "NESTED_RAN" }]);
      const startedAt = Date.now();
      await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
      const elapsed = Date.now() - startedAt;
      check(elapsed < 10_000, `update then add-to-list finished quickly (${elapsed} ms)`);
      check((await lastExecution(caseless)).status === "COMPLETED", "the update-then-add run completed");
      check(Number((await q(`select count(*)::int n from "LeadListMember" where "listId" = $1 and "leadId" = $2`, [listId, leadId])).rows[0].n) === 1, "the list membership exists");
      const tags = (await q(`select tags from "Lead" where id = $1`, [leadId])).rows[0].tags as string[];
      check(tags.includes("BEFORE_LIST") && tags.includes("NESTED_RAN"), "the automation the add triggered ran after the commit and wrote the lead");
      await q(`delete from "AutomationV2" where id::text = any($1::text[])`, [[caseless, nested]]);
      await q(`delete from "LeadListMember" where "listId" = $1`, [listId]);
    }

    // Times set in a step are the workspace's own time, whatever zone the server runs in (production: UTC).
    {
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, '{"generalSettings":{"timezone":"Asia/Kolkata"}}') on conflict ("tenantId") do update set "featureFlags" = excluded."featureFlags"`, [randomUUID(), tenantId]);
      forgetWorkspaceSetup(tenantId); // saved with the script's own SQL
      const fieldId = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'visit_at', 'Visit at', 'DATETIME', true, true, now())`, [fieldId, tenantId, await objectId("lead")]);
      const resumeDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      const timed = await automation("LEAD_CREATED", [
        { type: "create_task", label: "Task", title: "Timed task", dueAt: "2027-01-05T10:00", reminderAt: "2027-01-05T09:30" },
        { type: "update_lead", label: "Update", updates: [{ field: "visit_at", value: "2027-01-06T10:00" }] },
        { type: "wait", label: "Wait", runAt: `${resumeDay}T10:00` },
        { type: "tag_lead", label: "Tag", value: "LATER" },
      ]);
      await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
      const run = await lastExecution(timed);
      check(run.status === "WAITING", `the timed automation waits (${run.status} ${run.error ?? ""})`);
      const utc = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI')`;
      const task = (await q(`select ${utc('"dueAt"')} due, ${utc('"reminderAt"')} reminder from "Task" where "tenantId" = $1 and title = 'Timed task'`, [tenantId])).rows[0];
      check(task.due === "2027-01-05 04:30" && task.reminder === "2027-01-05 04:00", `a task due at 10:00 is due at 10:00 in India (${JSON.stringify(task)})`);
      const visit = (await q(`select ${utc('"valueDate"')} at from "CustomFieldValue" where "tenantId" = $1 and "fieldDefinitionId" = $2`, [tenantId, fieldId])).rows[0];
      check(visit?.at === "2027-01-06 04:30", `a date-time field set by a step is in the workspace's time (${visit?.at})`);
      const resume = (await q(`select ${utc('"runAt"')} at from "AutomationQueue" where "automationId" = $1`, [timed])).rows[0];
      check(resume?.at === `${resumeDay} 04:30`, `"Resume at" 10:00 resumes at 10:00 in India (${resume?.at})`);
      await q(`delete from "AutomationQueue" where "automationId" = $1`, [timed]);
      await q(`delete from "AutomationV2" where id = $1`, [timed]);
    }

    // Points and badges.
    await q(`insert into "GamificationRule" (id, "tenantId", name, "triggerEventType", "pointsAwarded", "isActive") values ($1, $2, 'New lead', 'LEAD_CREATED', 10, true)`, [randomUUID(), tenantId]);
    await q(`insert into "Badge" (id, "tenantId", name, "criteriaRules", "isActive") values ($1, $2, 'First lead', $3, true)`, [randomUUID(), tenantId, { eventType: "LEAD_CREATED", threshold: 1, windowDays: null }]);
    const points = await automation("LEAD_CREATED", [{ type: "award_points", label: "Points" }, { type: "evaluate_badges", label: "Badges" }]);
    await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
    const pointsRun = await lastExecution(points);
    check(pointsRun.status === "COMPLETED", "points and badge steps complete");
    const results = pointsRun.executionLog.steps.slice(1).map((step: any) => step.result);
    check(results[0] === "Points awarded: 10", "the lead's owner is awarded the rule's points");
    check(results[1] === "Badges earned: First lead", "the badge counts the points just written in the same run");
    check(Number((await q(`select coalesce(sum(points), 0)::int n from "GamificationPointsLedger" where "tenantId" = $1 and "userId" = $2`, [tenantId, repId])).rows[0].n) === 10, "the points are in the owner's ledger");
    check(Number((await q(`select count(*)::int n from "UserBadge" where "tenantId" = $1 and "userId" = $2`, [tenantId, repId])).rows[0].n) === 1, "and the badge is awarded once");
    await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId });
    check(Number((await q(`select count(*)::int n from "UserBadge" where "tenantId" = $1 and "userId" = $2`, [tenantId, repId])).rows[0].n) === 1, "a re-run never awards the same badge twice in its window");

    console.log(`automation-step-handlers-smoke: ${checks} checks passed`);
  } finally {
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      for (const table of ["CommissionLedger", "GamificationPointsLedger"]) await direct.query(`delete from "${table}" where "tenantId" = $1`, [tenantId]);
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
