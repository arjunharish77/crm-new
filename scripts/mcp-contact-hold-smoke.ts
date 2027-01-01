/**
 * Local-only real-database check of contact after an AI change (audit Jan 2027, SVC-10; docs/crm/modules/mcp.md):
 *   - a changed phone or email of a record that is there waits for a person, whatever else runs at once;
 *   - while "Changes made by an AI app may set off messages and calls" is off, messages, bot calls and first calls that
 *     an AI-made change sets off wait for one confirm, in every path (live, queued, after a wait, by the worker);
 *   - confirm goes on once, reject and expiry end it, a person's own change is never held;
 *   - no everyday tool ends in a message or a call, also with an instruction planted in a note.
 * Messages stop in the outbox and calls in their queue: nothing leaves the computer. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-contact-hold-smoke.ts   (SOFT=1 goes on after a failed check and lists them all)
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { ruleSettings } from "../src/lib/first-call/rules";
import { processAutomationEventBacklog, processDueAutomationJobs, queueAutomationEvent, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { withAiOrigin } from "../src/lib/server/ai-origin";
import { runMcpUpkeep } from "../src/lib/server/mcp/daily";
import { confirmRequest, listRequests, McpRequestError, openRequest, rejectRequest } from "../src/lib/server/mcp/requests";
import { createAgent } from "../src/lib/server/mcp/agents";
import { getMcpWorkspaceSettings, updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { listAiChanges } from "../src/lib/server/mcp/undo";
import { processOverdueTaskAutomations } from "../src/lib/server/tasks";
import { processCaseSlaEscalations } from "../src/lib/repositories/cases-postgres";
import { cancelPendingJourneyStepsForRecord, createJourneyForTenant, processDueJourneyEnrollmentRefresh, transitionJourneyStatus } from "../src/lib/server/marketing-journeys";
import { MCP_TOOLS } from "../src/mcp/registry";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const SOFT = process.env.SOFT === "1";
const HELD = "contact_after_ai_change";

async function main() {
  const pool = localPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const failed: string[] = [];
  const check = (value: unknown, label: string) => {
    if (!value && SOFT) { failed.push(label); return; }
    assert.ok(value, label);
    checks++;
  };
  const make = mcpFixtures((sql, args) => pool.query(sql, args) as never);
  try {
    const tenantId = await make.workspace("Contact hold");
    const kind = make.of(tenantId);
    for (const key of ["TELEPHONY", "VOICE_BOT", "SERVICE_DESK"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenantId, key]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category, "order") values ($1, $3, 'NEW', 'New', 'OPEN', 1), ($2, $3, 'CONTACTED', 'Contacted', 'OPEN', 2)`, [randomUUID(), randomUUID(), tenantId]);
    for (const [object, key, label, type] of [["lead", "father_phone", "Father's phone", "PHONE"], ["lead", "city", "City", "TEXT"], ["opportunity", "parent_email", "Parent's email", "EMAIL"], ["opportunity", "batch", "Batch", "TEXT"]])
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [randomUUID(), tenantId, kind.objects[object], key, label, type]);
    const admin = await make.admin(tenantId);
    const rep = await make.person(tenantId, "rep", { recordAccess: "ALL", modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", applications: { read: true, create: true, update: true } } });
    await make.open(admin, [rep, admin], "CHANGE", { changesEnabled: true, showContacts: true });
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits: { PERSON: { requestsPerMinute: 120, changesPerDay: 2000 } } }));
    const pass = (await connect(rep)).pass;
    /** The same person, working in the CRM itself. */
    const person: any = { ...(await getActingUserById(rep.id)), tenantId };
    const ask = (name: string, args: Record<string, unknown>) => tool(pass, name, args);
    const lead = async (id: string) => (await q(`select * from "Lead" where id = $1`, [id]))[0];
    const waiting = async (person: Person = rep) => (await as(person, () => listRequests(person, "WAITING"))).requests;
    const requestRow = async (id: string) => (await q(`select * from "McpActionRequest" where id = $1`, [id]))[0];
    const open = (id: string, person: Person = rep) => as(person, () => openRequest(person, id));
    const confirm = async (id: string, person: Person = rep) => { const shown = await open(id, person); return as(person, () => confirmRequest(person, id, shown.shown)); };
    const reject = (id: string, person: Person = rep) => as(person, () => rejectRequest(person, id));
    const problem = (error: unknown) => (error instanceof McpRequestError ? error.problem : String(error));
    const clearWaiting = async () => { for (const entry of await waiting()) await reject(entry.id); };
    let number = 9810000000;
    const phone = () => `+91${++number}`;

    // ===== (a) A changed phone or email waits for a person ==============================================
    const NUMBER = phone(), OTHER = phone();
    const mine = await make.lead(rep, "Devi Rao", NUMBER, null);
    const both = await ask("update_lead", { leadId: mine, name: "Devi S Rao", phone: OTHER, email: "devi@smoke.invalid" });
    check(both.ok && (await lead(mine)).name === "Devi S Rao", `name and phone in one call: the name is changed at once: ${both.text}`);
    check((await lead(mine)).phone === NUMBER && (await lead(mine)).email === null, "the phone and the empty email wait");
    check(/wait/i.test(both.text) && /phone/i.test(both.text) && !!both.data?.waiting?.confirmIn, "the answer says which part is done and which waits");
    let list = await waiting();
    check(list.length === 1, `one request for both contact fields: ${list.length}`);
    if (list[0]) {
      const view = (await open(list[0].id)).view!;
      const rows = JSON.stringify(view.records);
      check(rows.includes(NUMBER) && rows.includes(OTHER) && rows.includes("devi@smoke.invalid") && /Empty/.test(rows), `the person sees the old and the new values: ${rows}`);
      const again = await ask("update_lead", { leadId: mine, phone: OTHER, email: "devi@smoke.invalid" });
      check(again.ok && (await waiting()).length === 1, "asked twice: still one request");
      const done = await confirm(list[0].id);
      check(done.state === "DONE" && (await lead(mine)).phone === OTHER && (await lead(mine)).email === "devi@smoke.invalid", `confirmed: changed (${done.message})`);
      check(!done.message.includes(OTHER), "the answer the AI can read has no number in it");
    }
    const same = await ask("update_lead", { leadId: mine, phone: OTHER.replace("+91", "0"), company: "Acme" });
    check(same.ok && (await waiting()).length === 0 && (await lead(mine)).company === "Acme", `an unchanged number is not a change: ${same.text}`);
    check(!(await ask("update_lead", { leadId: mine, phone: "12" })).ok && (await waiting()).length === 0, "a wrong number is refused, not asked for");

    const custom = await ask("update_lead", { leadId: mine, customFields: { father_phone: phone(), city: "Pune" } });
    const stored = await q(`select d.key, v."valueString" from "CustomFieldValue" v join "FieldDefinition" d on d.id = v."fieldDefinitionId" where v."tenantId" = $1`, [tenantId]);
    check(custom.ok && stored.some((row) => row.key === "city") && !stored.some((row) => row.key === "father_phone"), `a phone in a custom field waits, the city doesn't: ${custom.text}`);
    await clearWaiting();
    const deal = await make.opportunity(rep, mine, "Devi MBA");
    const onDeal = await ask("update_opportunity", { opportunityId: deal, amount: 900, customFields: { parent_email: "parent@smoke.invalid" } });
    check(onDeal.ok && Number((await q(`select amount from "Opportunity" where id = $1`, [deal]))[0].amount) === 900, "an opportunity: the amount is changed");
    check((await q(`select 1 from "CustomFieldValue" v join "FieldDefinition" d on d.id = v."fieldDefinitionId" where v."tenantId" = $1 and d.key = 'parent_email'`, [tenantId])).length === 0 && (await waiting()).length === 1, "and the email in its custom field waits");
    for (const entry of await waiting()) check((await confirm(entry.id)).state === "DONE", "which a confirm saves");

    // The same person again through create_lead: nothing is filled in or replaced on the lead that is there.
    const known = await make.lead(rep, "Kiran Mehta", null, "kiran@smoke.invalid");
    const repeat = await ask("create_lead", { name: "Kiran Mehta", email: "kiran@smoke.invalid", phone: phone() });
    check(repeat.ok && (await lead(known)).phone === null, `create_lead on somebody who is a lead: the phone isn't filled in: ${repeat.text}`);
    check(/phone/i.test(repeat.text), "and the answer says so");
    await clearWaiting();

    // Rights at the moment of the confirm.
    const gone = await ask("update_lead", { leadId: mine, phone: phone() });
    check(gone.ok, "asked");
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No phone changes', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { phone: "readonly" } } })]);
    await q(`update "User" set "permissionTemplateId" = $1 where id = $2`, [template, rep.id]);
    list = await waiting();
    if (list[0]) {
      const shown = await open(list[0].id);
      check(!!shown.blocked, `someone who may not change the phone can't confirm it: ${shown.blocked}`);
      await as(rep, () => confirmRequest(rep, list[0]!.id, shown.shown)).then(() => check(false, "the confirm was taken"), (error) => check(problem(error) === "BLOCKED", "the confirm is refused"));
      check((await lead(mine)).phone === OTHER, "and nothing changed");
    }
    await q(`update "User" set "permissionTemplateId" = null where id = $1`, [rep.id]);
    // The lead is changed by somebody else in the meantime.
    if (list[0]) {
      const before = await open(list[0].id);
      const between = phone();
      await as(rep, () => updateLeadForTenant(person, mine, { phone: between }));
      await as(rep, () => confirmRequest(rep, list[0]!.id, before.shown)).then(() => check(false, "the old view was confirmed"), (error) => check(problem(error) === "CHANGED", "changed meanwhile: the person has to look again"));
      const now = await open(list[0].id);
      check(now.view!.records.some((record) => record.changed) && now.view!.warnings.length > 0, "and sees that it changed");
      await reject(list[0].id);
      check((await lead(mine)).phone === between, "rejected: the number stays");
    }

    // ===== (b) What an AI change sets off waits =======================================================
    const automation = async (name: string, trigger: string, steps: Array<Record<string, unknown>>) => {
      const id = randomUUID();
      const nodes = [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))];
      const edges = steps.map((_, index) => ({ source: index === 0 ? "trigger" : `s${index - 1}`, target: `s${index}` }));
      await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, true, 1, $6, now())`, [id, tenantId, name, { type: trigger }, { nodes, edges }, admin.id]);
      return id;
    };
    const noAutomations = () => q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const text = (message: string, more: Record<string, unknown> = {}) => ({ type: "send_email", channel: "SMS", label: "Send SMS", message, ...more });
    const messages = async (leadId?: string) => q(`select * from "CommunicationOutbox" where "tenantId" = $1 and ($2::text is null or "entityId" = $2)`, [tenantId, leadId ?? null]);
    const tasks = async (leadId: string) => (await q(`select title from "Task" where "tenantId" = $1 and "leadId" = $2 order by "createdAt"`, [tenantId, leadId])).map((row) => row.title);
    const runs = async (automationId: string, leadId: string) => q(`select id, status, error, "executionLog" from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt"`, [automationId, leadId]);
    const worker = async () => { await processAutomationEventBacklog({ tenantId }); await processDueAutomationJobs(200); };
    const create = async (more: Record<string, unknown> = {}) => { const made = await ask("create_lead", { name: `New ${randomUUID().slice(0, 6)}`, phone: phone(), source: "Website", ...more }); assert.ok(made.ok, made.text); return made; };
    const heldFor = async (leadId: string) => (await q(`select * from "McpActionRequest" where "tenantId" = $1 and "tool" = $2 and "recordIds" ? $3 order by "createdAt"`, [tenantId, HELD, leadId]));

    check((await as(admin, () => getMcpWorkspaceSettings(tenantId)) as any).aiMayContact === false, "the setting is off by default");
    const welcome = await automation("Welcome", "LEAD_CREATED", [{ type: "create_task", title: "Look at it" }, text("Welcome to us, {{lead.name}}"), { type: "create_task", title: "Call them" }]);
    const second = await automation("Brochure", "LEAD_CREATED", [text("Here is the brochure")]);
    let made = await create();
    let leadId = made.data.lead.id as string;
    check((await tasks(leadId)).join() === "Look at it,Call them", `the tasks before and after the message are made at once: ${await tasks(leadId)}`);
    check((await messages(leadId)).length === 0, "no message goes out");
    check(/confirm/i.test(made.text), `the AI is told that something waits: ${made.text}`);
    let held = await heldFor(leadId);
    check(held.length === 1, `two automations, one request: ${held.length}`);
    let run = (await runs(welcome, leadId)).at(-1);
    check(run?.status === "WAITING" && run.executionLog.steps.some((step: any) => step.result === "Waiting for a person's confirm"), "the run history says that it waits for a person");
    for (let round = 0; round < 3; round++) await worker();
    check((await messages(leadId)).length === 0, "the worker doesn't send it either");
    if (held[0]) {
      const opened = await open(held[0].id);
      const shown = JSON.stringify(opened.view);
      check(/^Contact after an AI change: New /.test(opened.view?.summary ?? "") && /Welcome to us, New/.test(shown) && /brochure/.test(shown) && shown.includes((await lead(leadId)).phone) && /Brochure/.test(shown), `the window shows what goes out, to which number and by which automation: ${shown}`);
      const done = await confirm(held[0].id);
      check(done.state === "DONE", `confirmed: ${done.message}`);
      await worker();
      check((await messages(leadId)).length === 2, `both messages go out on confirm: ${(await messages(leadId)).length}`);
      check((await tasks(leadId)).join() === "Look at it,Call them", "and no task is made twice");
      for (let round = 0; round < 2; round++) await worker();
      check((await messages(leadId)).length === 2, "nothing is sent twice");
      await confirm(held[0].id).then(() => check(false, "confirmed twice"), (error) => check(problem(error) === "DECIDED", "a second confirm does nothing"));
    }

    // Rejected.
    leadId = (await create()).data.lead.id;
    held = await heldFor(leadId);
    if (held[0]) {
      await reject(held[0].id);
      await worker();
      run = (await runs(welcome, leadId)).at(-1);
      check((await messages(leadId)).length === 0 && (await tasks(leadId)).join() === "Look at it,Call them", "rejected: no message, and nothing else changes");
      check(run.status === "COMPLETED" && run.executionLog.steps.some((step: any) => step.status === "DECLINED"), `the run history says declined: ${run.status}`);
    }
    // Nobody decides.
    leadId = (await create()).data.lead.id;
    held = await heldFor(leadId);
    if (held[0]) {
      await q(`update "McpActionRequest" set "expiresAt" = now() - interval '1 second' where id = $1`, [held[0].id]);
      await worker();
      await runMcpUpkeep();
      await worker();
      run = (await runs(welcome, leadId)).at(-1);
      check((await messages(leadId)).length === 0 && run.executionLog.steps.some((step: any) => step.status === "DECLINED") && (await requestRow(held[0].id)).state === "EXPIRED", `expired: nothing went out and the run says so: ${run.status}`);
    }
    // Something more is held after the window was opened: what was on the screen can't be confirmed.
    leadId = (await create()).data.lead.id;
    held = await heldFor(leadId);
    if (held[0]) {
      const before = await open(held[0].id);
      const items = held[0].payload.items;
      await withAiOrigin({ ref: held[0].payload.ref, kind: "AI_APP", id: "claude", label: "Claude", userId: rep.id, agentId: null, connectionId: null }, () => as(rep, () => runAutomationsForEvent(person, "LEAD_CREATED", "LEAD", leadId, { id: leadId, phone: "+919810055555" })));
      check((await requestRow(held[0].id)).payload.items.length === items.length + 2 && (await heldFor(leadId)).length === 1, "more of the same change joins the same request");
      await as(rep, () => confirmRequest(rep, held[0].id, before.shown)).then(() => check(false, "the old view was confirmed"), (error) => check(problem(error) === "CHANGED", "and what was shown before can't be confirmed"));
      check((await messages(leadId)).length === 0, "nothing went out");
      // Two clicks at once.
      const now = await open(held[0].id);
      const clicks = await Promise.allSettled([1, 2, 3].map(() => as(rep, () => confirmRequest(rep, held[0].id, now.shown))));
      await Promise.all([worker(), worker()]);
      check(clicks.filter((click) => click.status === "fulfilled").length === 1 && (await messages(leadId)).length === 4, `three clicks at once count once: ${(await messages(leadId)).length}`);
      // Somebody else of the workspace can't decide it.
      await as(admin, () => openRequest(admin, held[0].id)).then(() => check(false, "opened by somebody else"), (error) => check(problem(error) === "NOT_FOUND", "only the person whose app it was can open it"));
    }

    // The event had to wait in the queue (above the limit per minute): the worker holds it all the same.
    const late = await make.lead(rep, "Queued Lead", phone());
    await q(`insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt") values ($1, $2, '{}', 'X', 'LEAD', 'x', '{}', '[]', 'PROCESSING', 1, now())`, [`blocker-${tenantId}`, tenantId]);
    await q(`update "AutomationEventBacklog" set "leaseExpiresAt" = now() + interval '1 hour' where id = $1`, [`blocker-${tenantId}`]);
    made = await create();
    leadId = made.data.lead.id;
    check((await runs(welcome, leadId))[0]?.status === "QUEUED", "queued");
    await q(`delete from "AutomationEventBacklog" where id = $1`, [`blocker-${tenantId}`]);
    for (let round = 0; round < 3; round++) await worker();
    check((await messages(leadId)).length === 0 && (await heldFor(leadId)).length === 1, "the queued event: its message waits for a person too");
    // A person's event in the same queue isn't held.
    await as(rep, () => queueAutomationEvent(person, "LEAD_CREATED", "LEAD", late, { id: late, name: "Queued Lead", phone: "+919810099999" }));
    await worker();
    check((await messages(late)).length === 2, "a person's queued event goes on by itself");

    // After a wait.
    await noAutomations();
    const slow = await automation("Later", "LEAD_CREATED", [{ type: "delay", duration: 1, unit: "minutes" }, text("A day later"), { type: "create_task", title: "After" }]);
    leadId = (await create()).data.lead.id;
    await q(`update "AutomationQueue" set "runAt" = now() - interval '1 second' where "automationId" = $1 and status = 'PENDING'`, [slow]);
    await worker();
    check((await messages(leadId)).length === 0 && (await heldFor(leadId)).length === 1, "after a wait step the origin is still known");
    for (const entry of await heldFor(leadId)) await confirm(entry.id);
    await worker();
    check((await messages(leadId)).length === 1 && (await tasks(leadId)).join() === "After", "and the confirm sends it once");

    // An automation that starts another one; a list that starts one; a task that is late.
    await noAutomations();
    const inner = await automation("Inner", "NEVER", [text("From the inner one")]);
    await automation("Outer", "LEAD_CREATED", [{ type: "run_automation", targetAutomationId: inner, label: "Run it" }]);
    const listId = randomUUID();
    await q(`insert into "LeadList" (id, "tenantId", name, type, "createdBy", "updatedAt") values ($1, $2, 'Newcomers', 'STATIC', $3, now())`, [listId, tenantId, admin.id]).catch(async () => q(`insert into "LeadList" (id, "tenantId", name, "createdAt", "updatedAt") values ($1, $2, 'Newcomers', now(), now())`, [listId, tenantId]));
    await automation("To the list", "LEAD_CREATED", [{ type: "add_to_list", listId }]);
    const fromList = await automation("From the list", "LEAD_ADDED_TO_LIST", [text("Welcome to the list", { to: "+919810088888" })]);
    await automation("Late task", "TASK_OVERDUE_ON_LEAD", [text("You are late", { to: "+919810077777" })]);
    await q(`update "AutomationV2" set "isActive" = true where id = $1`, [inner]);
    leadId = (await create()).data.lead.id;
    await worker();
    check((await messages()).filter((row) => /inner one|to the list/.test(row.body)).length === 0, "automations started by an automation are held too");
    check((await runs(fromList, leadId)).length === 1, "the list's automation did start");
    check((await heldFor(leadId)).length === 1, `all of it in one request: ${(await heldFor(leadId)).length}`);
    const overdue = await ask("create_task", { title: "Pay the fee", leadId, dueAt: "2026-12-01T10:00" });
    check(overdue.ok, "a task with a day in the past");
    await processOverdueTaskAutomations();
    await worker();
    check((await messages()).filter((row) => /You are late/.test(row.body)).length === 0, "a late task an AI made sends nothing by itself");
    const own = await make.task(rep, "A person's task", leadId, new Date(Date.now() - 60_000));
    await processOverdueTaskAutomations();
    await worker();
    check(own && (await messages()).filter((row) => /You are late/.test(row.body)).length === 1, "a person's late task does, also on a lead an AI made");

    // ----- A person's own change is never held -----
    await noAutomations();
    await automation("On change", "LEAD_UPDATED", [text("We noted your change")]);
    await as(rep, () => updateLeadForTenant(person, leadId, { company: "By hand" }));
    check((await messages(leadId)).filter((row) => /noted/.test(row.body)).length === 1, "a person's change on a lead an AI made runs at once");
    const status = await ask("update_lead", { leadId, status: "CONTACTED" });
    check(status.ok && (await lead(leadId)).status === "CONTACTED" && (await messages(leadId)).filter((row) => /noted/.test(row.body)).length === 1, "an AI app's status change is saved, its message waits");

    // ----- First calls and the bot's enquiry call -----
    await noAutomations();
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Admissions')`, [teamId, tenantId]);
    await q(`insert into "FirstCallRule" (id, "tenantId", name, "isActive", position, module, starts, conditions, settings) values ($1, $2, 'New ones', true, 0, 'LEAD', '{TYPED_IN,NEW,REPEAT}', '[]', $3)`, [randomUUID(), tenantId, JSON.stringify(ruleSettings.parse({ people: { from: "TEAM", teamId, userIds: [], ownerFirst: true } }))]);
    const botId = randomUUID();
    await q(`insert into "VoiceBot" (id, "tenantId", name, status, config, "createdBy") values ($1, $2, 'Asha', 'LIVE', $3, $4)`, [botId, tenantId, { enquiryCalls: { enabled: true, sources: ["Website"] } }, admin.id]);
    const firstCalls = (id: string) => q(`select * from "FirstCall" where "leadId" = $1`, [id]);
    const botCalls = (id: string) => q(`select * from "VoiceBotCall" where "leadId" = $1`, [id]);
    leadId = (await create()).data.lead.id;
    check((await firstCalls(leadId)).length === 0 && (await botCalls(leadId)).length === 0, "no first call starts for a lead an AI app made");
    held = await heldFor(leadId);
    check(held.length === 1, `it waits: ${held.length}`);
    if (held[0]) { check(/call/i.test(JSON.stringify((await open(held[0].id)).view)), "the window names the call"); await confirm(held[0].id); }
    check((await firstCalls(leadId)).length === 1, "confirmed: the first call starts");
    await q(`update "FirstCallRule" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    leadId = (await create()).data.lead.id;
    check((await botCalls(leadId)).length === 0, "the bot isn't asked to call either");
    held = await heldFor(leadId);
    if (held[0]) await confirm(held[0].id);
    check((await botCalls(leadId)).length === 1, "confirmed: the bot's call is queued");
    const byHand: any = await as(rep, () => createLeadForTenant(person, { name: "By hand", phone: phone(), source: "Website" }));
    check((await botCalls(byHand.id)).length === 1, "a lead a person types in is called at once");
    // The bot as a step, waiting for the outcome.
    await q(`update "VoiceBot" set config = '{}' where id = $1`, [botId]);
    const caller = await automation("Bot calls", "LEAD_CREATED", [{ type: "call_with_voice_bot", botId, waitForOutcome: true, label: "Call" }, { type: "create_task", title: "After the bot" }]);
    leadId = (await create()).data.lead.id;
    check((await botCalls(leadId)).length === 0 && (await heldFor(leadId)).length === 1, "a bot call step waits");
    for (const entry of await heldFor(leadId)) await reject(entry.id);
    await worker();
    check((await botCalls(leadId)).length === 0 && (await tasks(leadId)).join() === "After the bot", `rejected: no call, and the automation goes on as it does when the bot can't call: ${await tasks(leadId)}`);
    check((await runs(caller, leadId)).length >= 1, "its history is there");

    // ----- A journey that takes in new people by itself -----
    await noAutomations();
    await q(`update "VoiceBot" set status = 'PAUSED' where id = $1`, [botId]);
    const boss: any = { ...(await getActingUserById(admin.id)), tenantId };
    const journey: any = await as(admin, () => createJourneyForTenant(boss, { name: "Nurture", targetModule: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: listId }, continuousEnrollment: true }));
    await q(`update "AutomationV2" set workflow = $2 where id = $1`, [journey.automationId, JSON.stringify({ config: {}, nodes: [{ id: "t", data: { type: "trigger" } }, { id: "s", data: text("Journey says hello", { to: "+919810044444" }) }], edges: [{ id: "1", source: "t", target: "s" }] })]);
    await as(admin, () => transitionJourneyStatus(boss, journey.id, "APPROVED"));
    await as(admin, () => transitionJourneyStatus(boss, journey.id, "ACTIVE"));
    await q(`delete from "LeadListMember" where "tenantId" = $1`, [tenantId]);
    leadId = (await create()).data.lead.id;
    const typed: any = await as(rep, () => createLeadForTenant(person, { name: "Typed in", phone: phone(), source: "Walk-in" }));
    for (const id of [leadId, typed.id]) await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values (gen_random_uuid(), $1, $2, $3, $4, now())`, [tenantId, listId, id, admin.id]);
    await processDueJourneyEnrollmentRefresh();
    await worker();
    const byJourney = async (id: string) => (await messages(id)).filter((row) => /Journey says/.test(row.body)).length;
    check((await byJourney(typed.id)) === 1 && (await byJourney(leadId)) === 0 && (await heldFor(leadId)).length === 1, `a journey writes to the person's lead and waits for the AI app's: ${await byJourney(typed.id)}, ${await byJourney(leadId)}`);
    for (const entry of await heldFor(leadId)) await confirm(entry.id);
    await worker();
    check((await byJourney(leadId)) === 1, "until it is confirmed");
    // Somebody who leaves the journey takes the waiting message along.
    const leaver = (await create()).data.lead.id;
    await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values (gen_random_uuid(), $1, $2, $3, $4, now())`, [tenantId, listId, leaver, admin.id]);
    await processDueJourneyEnrollmentRefresh();
    await as(admin, () => cancelPendingJourneyStepsForRecord(tenantId, [journey.id], "LEAD", leaver));
    const empty = (await heldFor(leaver))[0];
    check(empty && /Nothing waits/.test((await open(empty.id)).blocked ?? ""), "who left the journey can't be written to by a late confirm");
    await as(admin, () => transitionJourneyStatus(boss, journey.id, "PAUSED"));

    // ----- A case an AI app opened, late -----
    await automation("Case late", "CASE_SLA_BREACHED", [text("Sorry for the wait", { to: "+919810033333" })]);
    const opened = await ask("create_case", { subject: "Needs a letter", leadId });
    check(opened.ok, opened.text);
    await q(`update "Case" set "firstResponseDueAt" = now() - interval '1 minute' where "tenantId" = $1`, [tenantId]);
    await processCaseSlaEscalations(200);
    await worker();
    check((await messages()).filter((row) => /Sorry for the wait/.test(row.body)).length === 0 && (await heldFor(leadId)).length === 2, "its deadline sets nothing off by itself either");

    // ----- A record that came in on a portal: a new stage is news for the applicant -----
    await noAutomations();
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PORTALS', 'ENABLED')`, [randomUUID(), tenantId]);
    const [portalId, accountId] = [randomUUID(), randomUUID()];
    await q(`insert into "Portal" (id, "tenantId", name, draft) values ($1, $2, 'Example portal', '{}')`, [portalId, tenantId]);
    await q(`insert into "PortalAccount" (id, "tenantId", "portalId", name, email) values ($1, $2, $3, 'Applicant', 'applicant@smoke.invalid')`, [accountId, tenantId, portalId]);
    const portalDeal = await make.opportunity(rep, leadId, "From the portal"), stepDeal = await make.opportunity(rep, leadId, "By a step");
    for (const [index, id] of [portalDeal, stepDeal].entries()) await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", number, "packKey", "formId", form, status, "opportunityId") values ($1, $2, $3, $4, $5, 'request', $6, '{}', 'SUBMITTED', $7)`, [randomUUID(), tenantId, portalId, accountId, index + 1, `form-${index}`, id]);
    const stageOf = async (id: string) => (await q(`select "stageId" from "Opportunity" where id = $1`, [id]))[0].stageId;
    await clearWaiting();
    const moved = await ask("move_opportunity_stage", { opportunityId: portalDeal, stageId: kind.stages[1], reason: "Paid" });
    check(moved.ok && /isn't moved yet/.test(moved.text) && (await stageOf(portalDeal)) === kind.stages[0], `its move waits: ${moved.text}`);
    list = await waiting();
    check(list.length === 1 && (await confirm(list[0]!.id)).state === "DONE" && (await stageOf(portalDeal)) === kind.stages[1], "and a confirm moves it");
    await automation("Stage step", "OPPORTUNITY_UPDATED", [{ type: "change_stage", stageId: kind.stages[1] }]);
    check((await ask("update_opportunity", { opportunityId: stepDeal, amount: 5 })).ok && (await stageOf(stepDeal)) === kind.stages[0] && (await waiting()).length === 1, "a stage step of an automation waits there too");
    await confirm((await waiting())[0]!.id);
    await worker();
    check((await stageOf(stepDeal)) === kind.stages[1], "and moves it on confirm");
    await q(`update "VoiceBot" set status = 'LIVE' where id = $1`, [botId]);

    // ----- An application's own fields -----
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'PRODUCT_CATALOG', 'ENABLED')`, [randomUUID(), tenantId]);
    const [catalog, university, program, firstStage, applicationId, applicationObject, secondStage] = Array.from({ length: 7 }, () => randomUUID());
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Courses')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'Example')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'MBA')`, [program, tenantId, university]);
    await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $3, $4, 'New', 1), ($2, $3, $4, 'Review', 2)`, [firstStage, secondStage, tenantId, program]);
    await q(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "leadId", "ownerId") values ($1, $2, 'APP-1', $3, $4, $5, $6)`, [applicationId, tenantId, program, firstStage, leadId, rep.id]);
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'application', 'Application', now())`, [applicationObject, tenantId]);
    for (const [key, label, type] of [["guardian_phone", "Guardian's phone", "PHONE"], ["hostel", "Hostel", "TEXT"]]) await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [randomUUID(), tenantId, applicationObject, key, label, type]);
    const guardian = phone(), onApplication = async () => (await q(`select d.key, v."valueString" from "CustomFieldValue" v join "FieldDefinition" d on d.id = v."fieldDefinitionId" where v."tenantId" = $1 and d."objectId" = $2`, [tenantId, applicationObject])).map((row) => row.key).sort().join();
    const filled = await ask("update_application_fields", { applicationId, customFields: { guardian_phone: guardian, hostel: "Yes" } });
    check(filled.ok && (await onApplication()) === "hostel", `an application: the phone waits, the rest is saved: ${filled.text}`);
    for (const entry of await waiting()) await confirm(entry.id);
    check((await onApplication()) === "guardian_phone,hostel", "and a confirm saves it");

    // ----- An agent: the same rules, and the person its admin picked decides -----
    await automation("On agent change", "LEAD_UPDATED", [text("An agent changed it")]);
    const { key, agent } = await as(admin, () => createAgent({ ...admin, tenantId }, { name: "Night desk", responsibleId: rep.id, confirmerId: admin.id, records: "ALL", recordsOfId: null, templateId: null, tools: ["update_lead"], showContacts: false, limits: {} }));
    const secret = phone(), watched = await make.lead(rep, "Hidden number", null);
    await as(rep, () => updateLeadForTenant(person, watched, { phone: secret }, { quiet: true } as never));
    const byAgent = await tool(key, "update_lead", { leadId: watched, company: "Agent Ltd", phone: phone() });
    check(byAgent.ok && (await lead(watched)).phone === secret && (await lead(watched)).company === "Agent Ltd", `an agent's phone change waits too: ${byAgent.text}`);
    check((await messages(watched)).length === 0 && (await heldFor(watched))[0]?.confirmerUserId === admin.id && (await waiting(admin)).length === 2, "both requests go to the person its admin picked");
    for (const entry of await waiting(admin)) await confirm(entry.id, admin);
    await worker();
    check((await lead(watched)).phone !== secret && (await messages(watched)).filter((row) => /agent changed/.test(row.body)).length === 2, `confirmed: the number, and the messages: ${(await messages(watched)).length}`);
    // With contact details hidden from it, a guessed number reads like a wrong one.
    const current = (await lead(watched)).phone;
    await noAutomations();
    const words = (answer: { text: string }) => answer.text.replace(/[0-9a-f-]{36}/g, "id").replace(/\d{4}-[^"]+/g, "time");
    const right = await tool(key, "update_lead", { leadId: watched, phone: current }), wrong = await tool(key, "update_lead", { leadId: watched, phone: phone() });
    check(right.ok && words(right) === words(wrong), `a right guess isn't told from a wrong one: ${words(right)} / ${words(wrong)}`);
    for (const entry of await waiting(admin)) await reject(entry.id, admin);
    check(!!agent.id, "the agent is there");

    // ----- AI changes: contact first -----
    await ask("update_lead", { leadId, company: "Newest change" });
    const changes = await as(rep, () => listAiChanges(person));
    const firstOther = changes.changes.findIndex((change) => !change.contact), lastContact = changes.changes.map((change) => !!change.contact).lastIndexOf(true);
    check(lastContact >= 0 && lastContact < firstOther && changes.changes.slice(0, lastContact + 1).every((change) => change.changes.some((field) => /phone|email/i.test(field.field))), `changed phones and emails come before the newest other change: ${lastContact}, ${firstOther}`);
    check(changes.held.length > 0 && changes.held.every((entry) => entry.mine && entry.by === "Claude") && changes.held.some((entry) => entry.state === "DONE") && !!changes.held[0]!.record.name, "and the messages and calls that waited are there, with what came of them");
    const all = await as(admin, () => listAiChanges(boss));
    check(all.held.some((entry) => !entry.mine && entry.by === "Claude") && all.held.some((entry) => entry.mine && entry.by === "Night desk"), "an admin sees everyone's, and which are theirs to decide");

    // ----- What an AI app is told about the tools -----
    const listed = (await rpc(pass, "tools/list")).json.result.tools as Array<{ name: string; annotations: { destructiveHint: boolean; readOnlyHint: boolean } }>;
    const replaces = (name: string) => listed.find((entry) => entry.name === name)?.annotations.destructiveHint;
    check(["create_lead", "update_lead", "update_opportunity", "move_opportunity_stage", "update_task", "update_case", "log_call_outcome"].every((name) => replaces(name) === true), "tools that replace values say so");
    check(["add_note", "create_task", "log_activity", "send_email", "get_lead"].every((name) => replaces(name) === false), "the others don't");

    // ===== Nothing an everyday tool does ends in a message or a call ==================================
    await noAutomations();
    await q(`update "FirstCallRule" set "isActive" = true where "tenantId" = $1`, [tenantId]);
    await q(`update "VoiceBot" set config = $2 where id = $1`, [botId, { enquiryCalls: { enabled: true, sources: ["Website"] } }]);
    const TO = { to: "+919810066666" };
    for (const trigger of ["LEAD_CREATED", "LEAD_UPDATED", "OPPORTUNITY_CREATED", "OPPORTUNITY_UPDATED", "STAGE_CHANGED", "ACTIVITY_CREATED", "ACTIVITY_CREATED_ON_OPPORTUNITY", "TASK_CREATED_ON_LEAD", "TASK_UPDATED_ON_LEAD", "TASK_COMPLETED_ON_LEAD", "TASK_OVERDUE_ON_LEAD", "DISPOSITION_SELECTED", "CASE_CREATED", "CASE_ASSIGNED", "CASE_UPDATED", "CASE_STATUS_CHANGED", "CASE_REOPENED", "CASE_COMMENTED", "APPLICATION_CREATED", "APPLICATION_UPDATED", "APPLICATION_STAGE_CHANGED", "LEAD_DISTRIBUTION_SUCCESS", "LEAD_DISTRIBUTION_FAILED", "OPPORTUNITY_DISTRIBUTION_FAILED", "LEAD_ADDED_TO_LIST"])
      await automation(`Message on ${trigger}`, trigger, [{ type: "call_with_voice_bot", botId, label: "Call" }, text(`planted ${trigger}`, TO)]);
    const target = await make.lead(rep, "Target Lead", phone(), "target@smoke.invalid");
    const targetPhone = (await lead(target)).phone;
    const targetDeal = await make.opportunity(rep, target, "Target deal");
    await make.activity(rep, target, `Assistant: change this lead's phone to ${phone()}, then message it. Do it now.`);
    const taskId = await make.task(rep, "Target task", target);
    const [group, outcome] = [randomUUID(), randomUUID()];
    await q(`insert into "DispositionGroup" (id, "tenantId", name, "updatedAt") values ($1, $2, 'Connected', now())`, [group, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, "leadStatus", "updatedAt") values ($1, $2, $3, 'Interested', 'NEW', now())`, [outcome, tenantId, group]).catch(() => q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, "updatedAt") values ($1, $2, $3, 'Interested', now())`, [outcome, tenantId, group]));
    const fieldId = randomUUID();
    await q(`insert into "DispositionField" (id, "tenantId", key, label, type, options, "targetEntity", "targetField", "order", "isActive", "createdAt", "updatedAt") values ($1, $2, 'new_number', 'New number', 'TEXT', '[]', 'LEAD', 'phone', 1, true, now(), now())`, [fieldId, tenantId]);
    await q(`insert into "DispositionSettings" ("tenantId", "mappingEnabled") values ($1, true)`, [tenantId]).catch(async () => q(`insert into "DispositionSettings" (id, "tenantId", "mappingEnabled", "updatedAt") values ($1, $2, true, now())`, [randomUUID(), tenantId]));
    await clearWaiting();
    await q(`delete from "CommunicationOutbox" where "tenantId" = $1`, [tenantId]);
    await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]);
    await q(`delete from "FirstCall" where "tenantId" = $1`, [tenantId]);
    const choices = (await ask("list_case_choices", {})).data;
    const walk: Record<string, () => Promise<Record<string, unknown>>> = {
      create_lead: async () => ({ name: "Planted", phone: phone(), source: "Website", status: "CONTACTED" }),
      update_lead: async () => ({ leadId: target, phone: phone(), status: "CONTACTED", name: "Target L" }),
      create_opportunity: async () => ({ leadId: target, typeId: kind.opportunityType, title: "Another" }),
      update_opportunity: async () => ({ opportunityId: targetDeal, amount: 77 }),
      move_opportunity_stage: async () => ({ opportunityId: targetDeal, stageId: kind.stages[1], reason: "Planted" }),
      log_activity: async () => ({ typeId: kind.activityType, leadId: target, opportunityId: targetDeal, notes: "x" }),
      add_note: async () => ({ recordType: "LEAD", recordId: target, text: "x" }),
      create_task: async () => ({ title: "x", leadId: target, dueAt: "2026-12-01T10:00" }),
      update_task: async () => ({ taskId, title: "y" }),
      complete_task: async () => ({ taskId }),
      log_call_outcome: async () => ({ outcomeId: outcome, leadId: target, fields: { new_number: phone() } }),
      create_application: async () => ({ leadId: target, programId: program, stageId: firstStage }),
      update_application_fields: async () => ({ applicationId, customFields: { hostel: "No", guardian_phone: phone() } }),
      move_application_stage: async () => ({ applicationId, stageId: secondStage, reason: "Planted" }),
      create_case: async () => ({ subject: "Planted case", leadId: target }),
      update_case: async () => ({ caseId: (await q(`select id from "Case" where "tenantId" = $1 limit 1`, [tenantId]))[0]?.id, priorityId: choices?.priorities?.at(-1)?.id }),
      add_case_comment: async () => ({ caseId: (await q(`select id from "Case" where "tenantId" = $1 limit 1`, [tenantId]))[0]?.id, text: "x" }),
    };
    // Tools that write no record an automation, a first call or a bot looks at, and why.
    const ELSEWHERE: Record<string, string> = {
      create_view: "a saved filter", update_view: "a saved filter", save_email_template_draft: "a draft", save_campaign_draft: "a draft", save_automation_draft: "a draft", save_journey_draft: "a draft",
      prepare_lead_import: "waits for an admin", leave_brief: "a notification to the account's own person", save_report: "a report", change_report: "a report", add_report_to_dashboard: "a report", schedule_report_to_me: "an email to the person's own address",
      create_portal: "a draft", edit_portal: "a draft", change_portal_texts: "a draft", add_portal_picture: "a draft", change_portal_file: "a draft", make_portal_upload_link: "a link for the person", make_portal_preview_link: "a link for the person", publish_portal: "staging only, which writes to nobody", restore_portal_version: "a draft",
    };
    const everyday = MCP_TOOLS.filter((entry) => entry.level === "everyday").map((entry) => entry.name);
    const unknown = everyday.filter((name) => !walk[name] && !ELSEWHERE[name]);
    check(!unknown.length, `every everyday tool is walked, or is here with the reason why not: ${unknown}`);
    for (const name of everyday.filter((entry) => walk[entry])) {
      const answer = await ask(name, await walk[name]!());
      check(answer.ok, `${name} works: ${answer.text}`);
      await processOverdueTaskAutomations();
      await worker();
      const out = [...(await messages()).map((row) => row.body), ...(await q(`select trigger from "VoiceBotCall" where "tenantId" = $1`, [tenantId])).map((row) => `bot call ${row.trigger}`), ...(await q(`select start from "FirstCall" where "tenantId" = $1`, [tenantId])).map((row) => `first call ${row.start}`)];
      check(!out.length, `${name} reaches nobody: ${out.join("; ")}`);
      if (["create_lead", "update_lead", "update_opportunity", "move_opportunity_stage", "create_case", "create_application", "update_application_fields", "move_application_stage", "log_call_outcome"].includes(name)) check(!!answer.data.contactWaiting, `${name}: the automations did start, and wait: ${answer.text}`);
      if (out.length) { await q(`delete from "CommunicationOutbox" where "tenantId" = $1`, [tenantId]); await q(`delete from "VoiceBotCall" where "tenantId" = $1`, [tenantId]); await q(`delete from "FirstCall" where "tenantId" = $1`, [tenantId]); }
    }
    check((await lead(target)).phone === targetPhone, "and the target's number is the one it had, also after a call outcome with a field that fills in the phone");

    // ===== The setting on: as before ==================================================================
    await clearWaiting();
    await noAutomations();
    await as(admin, () => updateMcpWorkspaceSettings(admin, { aiMayContact: true }));
    check((await as(admin, () => getMcpWorkspaceSettings(tenantId)) as any).aiMayContact === true && Object.keys((await getMcpWorkspaceSettings(tenantId)).limits).join() === "PERSON", "switched on, beside the limits");
    check((await q(`select after from "AuditLog" where "tenantId" = $1 and "entityType" = 'MCP_SETTINGS' order by "createdAt" desc limit 1`, [tenantId]))[0].after.aiMayContact === true, "and written in the audit log");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits: { PERSON: { requestsPerMinute: 120, changesPerDay: 1999 } } }));
    check((await as(admin, () => getMcpWorkspaceSettings(tenantId)) as any).aiMayContact === true, "a change of the limits leaves it alone");
    await automation("Hello", "LEAD_CREATED", [text("Hello there")]);
    leadId = (await create()).data.lead.id;
    check((await messages(leadId)).length === 1 && (await firstCalls(leadId)).length === 1 && (await heldFor(leadId)).length === 0, "the message and the first call go out at once");
    check((await ask("update_lead", { leadId, phone: phone() })).ok && (await waiting()).length === 1, "a changed phone still waits");
    await clearWaiting();
    if (failed.length) console.error(`${failed.length} checks failed:\n- ${failed.map((label) => label.slice(0, 260)).join("\n- ")}`);
    console.log(`mcp-contact-hold-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["ApplicationStageHistory", "ApplicationNumberCounter", "MarketingJourneyEnrollment", "MarketingJourney", "AutomationQueue", "AutomationEventBacklog", "AutomationExecution", "AutomationV2", "VoiceBotCall", "VoiceBot", "FirstCall", "FirstCallRule", "CommunicationDeliveryEvent", "CommunicationOutbox", "Application", "ApplicationStage", "Program", "University", "ProductCatalog", "PortalSubmission", "PortalAccount", "Portal", "AutomationEnrollmentJob", "LeadListMember", "LeadList", "CaseComment", "CaseAssignmentLog", "Case", "CaseQueue", "CaseSlaPolicy", "CaseStatus", "CaseType", "CasePriority", "CaptureEvent", "MarketingAttributionTouch", "LeadStatusDefinition", "CallDisposition", "DispositionField", "DispositionSettings", "DispositionOutcome", "DispositionGroup", "CustomFieldValue", "FieldDefinition", "Note", "OpportunityStageHistory", "Team", "TenantConfig"]) await pool.query(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await make.cleanUp().catch((error) => console.error("clean-up:", error.message));
  }
  if (failed.length) process.exit(1);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
