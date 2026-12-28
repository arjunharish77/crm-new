/**
 * Local-only real-database check of the triggers "activity / task … on opportunity" (owner, 28 Dec 2026). They never
 * started for a chosen opportunity type. They start now, but only for an automation that an admin publishes after
 * the release: nothing that was switched on before begins to act by itself, and nothing old is run again.
 * Temporary workspaces, removed afterwards.
 * Run: tsx scripts/automation-opportunity-triggers-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { needsPublishingAgain, PUBLISHED_FOR_OPPORTUNITY } from "../src/components/automations/trigger-types";
import { createActivityForTenant, updateActivityForTenant } from "../src/lib/repositories/activities-postgres";
import {
  createAutomationForTenant, getAutomationForTenant, listAutomationVersionsForTenant, processAutomationEventBacklog, publishAutomationForTenant, queueAutomationEvent, restoreAutomationVersionAsDraftForTenant,
  runAutomationsForEvent, saveAutomationDraftForTenant, updateAutomationForTenant,
} from "../src/lib/repositories/automations-postgres";
import { createTaskForTenant, processDueTaskReminders, processOverdueTaskAutomations, updateTaskForTenant } from "../src/lib/repositories/tasks-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { as, localPool, mcpFixtures } from "./lib/mcp-smoke";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const [tenantId, other] = [await make.workspace("Opportunity triggers smoke"), await make.workspace("Opportunity triggers smoke other")];
    for (const tenant of [tenantId, other]) for (const key of ["OPPORTUNITIES", "AUTOMATIONS"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenant, key]);
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const user = await as(admin, () => getActingUserById(admin.id)) as any, outsider = await as(stranger, () => getActingUserById(stranger.id)) as any;
    const { opportunityType, activityType } = make.of(tenantId);
    const lead = await make.lead(admin, "Smoke lead");
    const deal = await make.opportunity(admin, lead, "Deal");
    const otherDeal = await make.opportunity(admin, lead, "Deal of another type");
    const secondType = randomUUID();
    await q(`insert into "OpportunityType" select (jsonb_populate_record(t, jsonb_build_object('id', $2::text, 'name', 'Second type'))).* from "OpportunityType" t where id = $1`, [opportunityType, secondType]);
    await q(`update "Opportunity" set "opportunityTypeId" = $2 where id = $1`, [otherDeal, secondType]);

    const workflow = { config: { currentValues: true, maxExecutionsPerRecord: 100 }, nodes: [{ id: "t", type: "expressive", data: { type: "trigger", label: "Trigger" } }, { id: "s", type: "expressive", data: { type: "stop", label: "Stop automation" } }], edges: [{ id: "1", source: "t", target: "s" }] };
    const triggers = {
      activity: { type: "ACTIVITY_CREATED_ON_OPPORTUNITY", opportunityTypeId: opportunityType, activityTypeId: activityType }, updated: { type: "ACTIVITY_UPDATED_ON_OPPORTUNITY", opportunityTypeId: opportunityType, activityTypeId: activityType },
      task: { type: "TASK_CREATED_ON_OPPORTUNITY", opportunityTypeId: opportunityType }, reminder: { type: "TASK_REMINDER_ON_OPPORTUNITY", opportunityTypeId: opportunityType }, overdue: { type: "TASK_OVERDUE_ON_OPPORTUNITY", opportunityTypeId: opportunityType },
      completed: { type: "TASK_COMPLETED_ON_OPPORTUNITY", opportunityTypeId: opportunityType }, any: { type: "TASK_CREATED_ON_OPPORTUNITY" },
    };
    // Live as before the release: published, switched on, without the mark.
    const ids = {} as Record<keyof typeof triggers, string>;
    for (const [name, trigger] of Object.entries(triggers)) ids[name as keyof typeof ids] = (await as(admin, () => createAutomationForTenant(user, { name, trigger, workflow, isActive: true })) as any).id;
    const theirs = (await as(stranger, () => createAutomationForTenant(outsider, { name: "theirs", asDraft: true, trigger: triggers.task, workflow })) as any).id;
    await as(stranger, () => publishAutomationForTenant(outsider, theirs));
    await as(stranger, () => updateAutomationForTenant(outsider, theirs, { isActive: true }));

    const runsOf = async (id: string) => (await q(`select count(*)::int as n from "AutomationExecution" where "automationId" = $1`, [id])).rows[0].n as number;
    const runs = async () => Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => [name, await runsOf(id)]))) as Record<keyof typeof ids, number>;
    const more = async (work: () => Promise<unknown>) => { const before = await runs(); await work(); const now = await runs(); return Object.fromEntries(Object.entries(now).map(([name, n]) => [name, n - before[name as keyof typeof ids]]).filter(([, n]) => n)); };
    const activity = (opportunityId: string) => as(admin, () => createActivityForTenant(user, { typeId: activityType, leadId: lead, opportunityId, notes: "x" })) as Promise<any>;
    const task = (opportunityId: string, extra: Record<string, unknown> = {}) => as(admin, () => createTaskForTenant(user, { title: "T", leadId: lead, opportunityId, ownerId: admin.id, ...extra } as any)) as Promise<any>;
    // The jobs take 100 tasks of all workspaces at a time: until none is left, whatever else is in this database.
    const jobs = async (now = new Date()) => { for (const job of [processDueTaskReminders, processOverdueTaskAutomations]) for (let round = 0; round < 50 && (await as(admin, () => job(now))).processed.length; round++); };
    const live = async (id: string) => (await q(`select trigger, "publishedVersion", "isActive", draft from "AutomationV2" where id = $1`, [id])).rows[0];
    const marked = async (id: string) => !!(await live(id)).trigger[PUBLISHED_FOR_OPPORTUNITY];

    // --- Before: as today ---
    let old: any;
    same(await more(async () => { old = await activity(deal); await as(admin, () => updateActivityForTenant(user, old.id, { notes: "y" })); }), {}, "an activity starts nothing that was published the old way");
    const past = new Date(Date.now() - 3 * 3600_000).toISOString();
    let dueBefore: any;
    same(await more(async () => { dueBefore = await task(deal); }), { any: 1 }, "a task neither, except where no type was chosen: that one runs as it always did");
    // Due before the publishing, and the job hasn't come to it yet.
    await q(`update "Task" set "dueAt" = $2, "reminderAt" = $2 where id = $1`, [dueBefore.id, past]);
    for (const [name, id] of Object.entries(ids)) same([needsPublishingAgain((await live(id)).trigger), await marked(id)], [name !== "any", false], `${name}: says that it needs publishing again`);

    // --- Nothing but publishing sets the mark ---
    const { task: id } = ids;
    const sneaky = { ...triggers.task, [PUBLISHED_FOR_OPPORTUNITY]: "2020-01-01T00:00:00.000Z" };
    await as(admin, () => updateAutomationForTenant(user, id, { isActive: false }));
    await as(admin, () => updateAutomationForTenant(user, id, { isActive: true }));
    check(!(await marked(id)), "switching it off and on doesn't");
    await as(admin, () => updateAutomationForTenant(user, id, { trigger: sneaky }));
    check(!(await marked(id)) && (await live(id)).publishedVersion === 1, "a request can't, and it isn't a change");
    const drafted: any = await as(admin, () => saveAutomationDraftForTenant(user, id, { name: "task", trigger: sneaky, workflow: { ...workflow, config: { ...workflow.config, maxStepsPerRun: 50 } } }));
    check(!drafted.draft.trigger[PUBLISHED_FOR_OPPORTUNITY] && !(await marked(id)), "changing its draft doesn't");
    const direct: any = await as(admin, () => createAutomationForTenant(user, { name: "direct", trigger: sneaky, workflow, isActive: false }));
    check(!(await marked(direct.id)), "a copy made by a request comes without it");
    await as(admin, () => restoreAutomationVersionAsDraftForTenant(user, id, 1));
    check(!(await marked(id)) && (await live(id)).draft === null, "going back to the version that is live leaves it as it is");
    same(await more(() => task(deal)), { any: 1 }, "and it still starts nothing");

    // --- After publishing again, with nothing else changed ---
    for (const name of Object.keys(triggers) as Array<keyof typeof triggers>) {
      if (name === "any") { await assert.rejects(() => as(admin, () => publishAutomationForTenant(user, ids.any)), /NOTHING_TO_PUBLISH/, "one that works already has nothing to publish"); checks++; continue; }
      const row: any = await as(admin, () => publishAutomationForTenant(user, ids[name]));
      check(row.publishedVersion === 2 && row.isActive && await marked(ids[name]) && !needsPublishingAgain(row.trigger), `${name}: published again without another change`);
    }
    await assert.rejects(() => as(admin, () => publishAutomationForTenant(user, id)), /NOTHING_TO_PUBLISH/, "once is enough"); checks++;
    const versions = (await q(`select trigger from "AutomationVersion" where "automationId" = $1`, [id])).rows;
    check(versions.length === 2 && versions.every((row) => !row.trigger[PUBLISHED_FOR_OPPORTUNITY]) && (await as(admin, () => listAutomationVersionsForTenant(user, id))).length === 2, "the version history doesn't carry the mark");
    same(await runs(), { activity: 0, updated: 0, task: 0, reminder: 0, overdue: 0, completed: 0, any: 2 }, "publishing starts nothing for the activities and tasks from before");
    same(await more(async () => { await jobs(); await processAutomationEventBacklog({ tenantId }); }), {}, "nor do the jobs, for a reminder and a due time from before it");
    const taken = (await q(`select metadata, "reminderAt", (select status from "Tenant" where id = $2) as tenant from "Task" where id = $1`, [dueBefore.id, tenantId])).rows[0];
    check(taken.metadata?.overdueAutomationEmittedAt && taken.metadata?.reminderFiredAt, `though the jobs did come to that task: ${JSON.stringify(taken)}`);

    same(await more(() => activity(deal)), { activity: 1 }, "a matching activity starts it once");
    let made: any;
    same(await more(async () => { made = await task(deal); }), { task: 1, any: 1 }, "a matching task starts it once");
    same(await more(() => as(admin, () => updateTaskForTenant(user, made.id, { status: "COMPLETED" }))), { completed: 1 }, "and completing it");
    const soon = await task(deal);
    await q(`update "Task" set "dueAt" = now(), "reminderAt" = now() where id = $1`, [soon.id]);
    const later = new Date(Date.now() + 1000);
    same(await more(async () => { await jobs(later); await jobs(later); }), { reminder: 1, overdue: 1 }, "a reminder and a due time after it, once each");
    same(await more(async () => { await activity(otherDeal); }), {}, "an activity on another type of opportunity doesn't");
    same(await more(() => task(otherDeal)), { any: 1 }, "nor a task, except where no type was chosen");
    const anotherActivity = randomUUID();
    await as(admin, () => runAutomationsForEvent(user, "ACTIVITY_CREATED_ON_OPPORTUNITY", "ACTIVITY", anotherActivity, { id: anotherActivity, typeId: randomUUID(), opportunityId: deal }));
    check(await runsOf(ids.activity) === 1, "nor another type of activity");
    check(await runsOf(theirs) === 0, "another workspace's automation never ran");
    await as(stranger, () => runAutomationsForEvent(outsider, "TASK_CREATED_ON_OPPORTUNITY", "TASK", made.id, { id: made.id, opportunityId: deal }));
    check(await runsOf(theirs) === 0, "also not when its own event names an opportunity of this one");
    await q(`update "Opportunity" set "deletedAt" = now() where id = $1`, [deal]);
    const event = { id: randomUUID(), opportunityId: deal };
    same(await more(() => as(admin, () => runAutomationsForEvent(user, "TASK_CREATED_ON_OPPORTUNITY", "TASK", event.id, event))), { any: 1 }, "a deleted opportunity has no type to match");
    await q(`update "Opportunity" set "deletedAt" = null where id = $1`, [deal]);

    // --- Events that wait their turn ---
    const queued = { id: randomUUID(), opportunityId: deal };
    await as(admin, () => updateAutomationForTenant(user, ids.any, { isActive: false }));
    same(await more(async () => { await as(admin, () => queueAutomationEvent(user, "TASK_CREATED_ON_OPPORTUNITY", "TASK", queued.id, queued)); await processAutomationEventBacklog({ tenantId }); }), { task: 1 }, "an event that had to wait runs once too");

    // --- Afterwards ---
    const current = await as(admin, () => getAutomationForTenant(user, id)) as any;
    const stamp = (await live(id)).trigger[PUBLISHED_FOR_OPPORTUNITY];
    await as(admin, () => updateAutomationForTenant(user, id, { trigger: current.trigger, isActive: true }));
    check((await live(id)).trigger[PUBLISHED_FOR_OPPORTUNITY] === stamp && (await live(id)).publishedVersion === 2, "sending the same trigger back keeps the mark and makes no version");
    await as(admin, () => saveAutomationDraftForTenant(user, id, { name: "task, renamed", trigger: triggers.task, workflow }));
    await as(admin, () => publishAutomationForTenant(user, id));
    check((await live(id)).trigger[PUBLISHED_FOR_OPPORTUNITY] === stamp, "publishing another change keeps the time, so no due time in between is lost");
    await as(admin, () => updateAutomationForTenant(user, id, { trigger: { type: "TASK_UPDATED_ON_OPPORTUNITY", opportunityTypeId: opportunityType } }));
    check(!(await marked(id)) && needsPublishingAgain((await live(id)).trigger), "another trigger written straight into it comes without the mark");
    await as(admin, () => restoreAutomationVersionAsDraftForTenant(user, id, 2));
    check(!(await marked(id)), "going back to a version that had it doesn't set it");
    await as(admin, () => publishAutomationForTenant(user, id));
    check(await marked(id), "publishing that version does");
    console.log(`Opportunity triggers smoke OK (${checks} checks)`);
  } finally {
    for (let round = 0; round < 3; round++) for (const table of ["AutomationEventBacklog", "AutomationQueue", "AutomationExecution", "AutomationVersion", "AutomationV2", "Notification"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => { if (round === 2) console.error(table, error.message); });
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
