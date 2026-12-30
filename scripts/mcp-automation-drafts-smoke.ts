/**
 * Local-only real-database check of the AI-app tools for automations and journeys (28 Dec 2026,
 * docs/crm/modules/mcp.md): an AI app writes drafts, a person switches them on. It uses the tools as an AI app
 * does and proves that a draft does nothing when its event happens, that a live automation stays as it was, and
 * that nobody gets more than in the CRM. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-automation-drafts-smoke.ts
 */
import { randomUUID } from "crypto";
import { createRequire } from "module";
import assert from "node:assert/strict";
import { Client } from "pg";
import { MCP_DEFAULT_CEILINGS } from "../src/lib/mcp/limits";
import { automationDraftVersion, createAutomationForTenant, getAutomationForTenant, listAutomationsForTenant, listAutomationVersionsForTenant, publishAutomationForTenant, runAutomationsForEvent, saveAutomationDraftForTenant, updateAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { createSavedViewForTenant } from "../src/lib/server/crm";
import { enrollAudienceIntoJourney, listJourneysForTenant, transitionJourneyStatus } from "../src/lib/server/marketing-journeys";
import { createAgent } from "../src/lib/server/mcp/agents";
import { MOST_DRAFTS, saveAutomationDraft } from "../src/lib/server/mcp/automation-drafts";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { automationDraftsModule } from "../src/mcp/modules/automation-drafts";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const NOT_THERE = "Not found, or this account can't open it.";
const NOT_FOR_YOU = "This tool isn't available to this account.";
const PHONE = "+919833344466";
const EMAIL = "asha.automation@smoke.invalid";
const OUR_NUMBER = "+91 80311 28042";
const ADDRESS = "https://partner.smoke.invalid/zorb-hook";
const MODULES = ["OPPORTUNITIES", "AUTOMATIONS", "MARKETING", "JOURNEY_ORCHESTRATION", "COMMUNICATIONS_WHATSAPP"];

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const make = mcpFixtures(q);
  const setModule = (tenantId: string, key: string, status: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId, key, status]);
  try {
    const [tenantId, other] = [await make.workspace("MCP smoke automations"), await make.workspace("MCP smoke automations other")];
    for (const tenant of [tenantId, other]) for (const key of MODULES) await setModule(tenant, key, "ENABLED");
    await setModule(tenantId, "TELEPHONY", "DISABLED");
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const full = { leads: "write", opportunities: "write", activities: "write", tasks: "write", views: "write", automations: "write" };
    const writer = await make.person(tenantId, "writer", { recordAccess: "OWN", modules: { ...full, journeys: { read: true, create: true, update: true } } });
    const reader = await make.person(tenantId, "reader", { recordAccess: "OWN", modules: { ...full, automations: "read" } });
    const closed = await make.person(tenantId, "closed", { recordAccess: "OWN", modules: { ...full, automations: "none" } });
    const narrow = await make.person(tenantId, "narrow", { recordAccess: "OWN", modules: { leads: "read", opportunities: "none", activities: "none", tasks: "none", views: "none", automations: "write" } });
    const partner = await make.person(tenantId, "partner", { recordAccess: "OWN", isPartnerRole: true, modules: { automations: "write" } });
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden", source: "readonly" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [writer.id, template]);
    await make.open(admin, [admin, writer, reader, closed, narrow, partner], "CHANGE", { changesEnabled: true });
    const limits = { PERSON: { requestsPerMinute: MCP_DEFAULT_CEILINGS.requestsPerMinute, recordsPerDay: MCP_DEFAULT_CEILINGS.recordsPerDay, changesPerDay: MCP_DEFAULT_CEILINGS.changesPerDay } };
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits }));
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true });
    for (const [key, label, type] of [["budget", "Budget", "TEXT"], ["course", "Course", "TEXT"], ["cf_pan", "PAN number", "TEXT"], ["cf_9", "Parent mobile", "TEXT"], ["visited", "Visited", "BOOLEAN"]]) {
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [randomUUID(), tenantId, make.of(tenantId).objects.lead, key, label, type]);
    }
    const [welcome, unapproved, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, tenant, name, status] of [[welcome, tenantId, "Welcome", "APPROVED"], [unapproved, tenantId, "Unapproved", "DRAFT"], [elsewhere, other, "Elsewhere", "APPROVED"]]) {
      await q(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "textBody", "approvalStatus", "editorType", purpose) values ($1, $2, 'EMAIL', $3, 'Hello', 'Welcome to us', 'Welcome to us', $4, 'plain', 'MARKETING')`, [id, tenant, name, status]);
    }
    const [connection, number, whatsApp] = [randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets, health) values ($1, $2, 'META', 'Main', $3, '{}', 'OK')`, [connection, tenantId, `9${Date.now()}`]);
    await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "isDefault") values ($1, $2, $3, $4, $5, true)`, [number, tenantId, connection, `8${Date.now()}`, OUR_NUMBER]);
    await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, variables, "legacyBlanks", "syncedAt") values ($1, $2, $3, 'SYNCED', $4, 'welcome_enquiry', 'en', 'UTILITY', 'APPROVED', $5::jsonb, $6::jsonb, false, now())`,
      [whatsApp, tenantId, connection, `7${Date.now()}`, JSON.stringify([{ type: "BODY", text: "Hello {{1}}, thank you for asking about {{2}}." }]), JSON.stringify({ "body.1": { source: "lead.name", fallback: "there" } })]);

    const pass: Record<string, string> = {};
    for (const [name, who] of Object.entries({ admin, writer, reader, closed, narrow, stranger })) pass[name] = (await connect(who)).pass;
    await assert.rejects(() => connect(partner), /"state":"REFUSED".*can.t be used with AI apps/, "a partner can't connect"); checks++;
    const ask = async (key: string, name: string, args: Record<string, unknown> = {}) => { const answer = await tool(key, name, args); check(answer.ok, `${name}: ${answer.text.slice(0, 400)}`); return answer.data; };
    const refuses = async (key: string, name: string, args: Record<string, unknown>, words: RegExp | string, label: string) => {
      const answer = await tool(key, name, args);
      check(!answer.ok && (typeof words === "string" ? answer.text === words : words.test(answer.text)), `${label}: ${answer.text.slice(0, 400)}`);
      return answer.text;
    };
    const stored = async (id: string) => (await q(`select name, description, trigger, workflow, "isActive", "publishedVersion", draft, "updatedAt" from "AutomationV2" where id = $1`, [id])).rows[0];
    const live = ({ draft: _draft, ...row }: any) => row;
    const count = async (table: string, tenant = tenantId) => Number((await q(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [tenant])).rows[0].n);
    const doneByAutomations = async () => ({ runs: await count("AutomationExecution"), waiting: await count("AutomationQueue"), tasks: await count("Task"), activities: await count("Activity"), messages: await count("CommunicationOutbox"), chats: await count("WhatsAppMessage"), notices: await count("Notification") });
    const user = (who: Person) => as(who, () => getActingUserById(who.id)) as Promise<any>;
    const [adminUser, writerUser] = [await user(admin), await user(writer)];
    const newLead = async (more: Record<string, unknown> = {}) => {
      const id = await make.lead(writer, "Asha Automation", PHONE, EMAIL, { status: "NEW", source: "Website", ...more });
      const record = (await q(`select * from "Lead" where id = $1`, [id])).rows[0];
      await as(writer, () => runAutomationsForEvent(writerUser, "LEAD_CREATED", "LEAD", id, record));
      return id;
    };

    // --- What may be used ---
    const menu = await ask(pass.writer, "describe_automation_options");
    check(menu.triggers.some((entry: any) => entry.type === "LEAD_CREATED") && menu.opportunityTypes[0].id === make.of(tenantId).opportunityType, "the triggers and types");
    check(!menu.triggers.some((entry: any) => entry.type.startsWith("CALL_")), "no call triggers without the phone system");
    const options = await ask(pass.writer, "describe_automation_options", { trigger: "LEAD_CREATED" });
    const fieldNames = options.fields.map((field: any) => field.field);
    check(["lead.status", "lead.course", "lead.visited"].every((name) => fieldNames.includes(name)), `the open fields: ${fieldNames}`);
    check(["lead.budget", "lead.cf_pan", "lead.cf_9", "lead.phone", "lead.email"].every((name) => !fieldNames.includes(name)), "no hidden, contact or identity field");
    check(options.fields.find((field: any) => field.field === "lead.source").canSet === undefined, "a read-only field can't be set");
    same([options.emailTemplates.map((row: any) => row.id), options.whatsAppTemplates.map((row: any) => row.id)], [[welcome], [whatsApp]], "only this workspace's approved templates");
    check(!JSON.stringify(options).includes("80311") && !options.stages?.length && !options.steps.some((entry: any) => entry.step === "change_stage"), "no number of ours, and no stages for a lead");
    check(["send_email", "send_whatsapp", "wait_for_email", "if"].every((name) => options.steps.some((entry: any) => entry.step === name && entry.write.includes(name))), "how to write each step, also the ones named after a channel");
    const admins = await ask(pass.admin, "describe_automation_options", { trigger: "LEAD_CREATED" });
    check(admins.fields.some((field: any) => field.field === "lead.budget" && field.canSet) && !admins.fields.some((field: any) => ["lead.cf_pan", "lead.cf_9", "lead.phone"].includes(field.field)), "an admin has the field, still no contact or identity number");
    const few = await ask(pass.narrow, "describe_automation_options", { trigger: "LEAD_CREATED" });
    same(few.steps.map((entry: any) => entry.step), ["wait", "if", "wait_for_email", "notify_person", "send_email", "send_whatsapp", "stop"], "a role that only reads leads gets no step that changes one");
    await refuses(pass.narrow, "describe_automation_options", { trigger: "OPPORTUNITY_CREATED", opportunityTypeId: make.of(tenantId).opportunityType }, /can't choose that trigger/, "no opportunities for that role");

    // --- A new automation is a draft that does nothing ---
    const steps = [
      { step: "if", match: "all", conditions: [{ field: "lead.source", operator: "equals", value: "Website" }, { field: "lead.course", operator: "not_contains_data" }], yes: [
        { step: "set_fields", values: [{ field: "lead.status", value: "CONTACTED" }] }, { step: "add_tag", tag: "From the website" }, { step: "create_task", title: "Call the new lead", priority: "HIGH" }, { step: "notify_person", userId: admin.id, title: "New lead", message: "Please have a look" },
        { step: "send_email", templateId: welcome }, { step: "send_whatsapp", templateId: whatsApp, blanks: [{ blank: "body.2", text: "our courses" }] },
        { step: "wait_for_email", until: "clicked", amount: 3, unit: "days", engaged: [{ step: "stop" }], notEngaged: [{ step: "log_activity", activityTypeId: make.of(tenantId).activityType, notes: "No answer yet" }] },
      ], no: [{ step: "wait", amount: 1, unit: "days" }] },
    ];
    const base = { name: "Welcome new leads", description: "Greets a new lead", trigger: { type: "LEAD_CREATED" }, steps };
    const before = await doneByAutomations();
    const made = await ask(pass.writer, "save_automation_draft", base);
    const id = made.automation.id as string;
    check(/not on/.test(made.done) && /person has to/.test(made.note) && made.automation.url.endsWith(`/dashboard/automations-v2/${id}`) && made.automation.status === "Draft, never switched on", "the answer says it is a draft, with its link");
    let row = await stored(id);
    same([row.isActive, row.publishedVersion, row.draft.name], [false, 0, base.name], "it is off and unpublished");
    same([row.description, row.draft.description], [base.description, base.description], "the description is as it was given");
    const mark = row.draft.writtenWithAi;
    check(mark.app && mark.forId === writer.id && mark.forName === writerUser.name && !Number.isNaN(Date.parse(mark.at)), `the draft is marked: ${JSON.stringify(mark)}`);
    same(made.automation.writtenWithAi, { app: mark.app, for: mark.forName, at: mark.at }, "and the AI app reads the same");
    same((await as(admin, () => listAutomationsForTenant(adminUser))).find((entry: any) => entry.id === id)?.writtenWithAi, mark, "and so does the CRM's list");
    const template0 = (await q(`select "usedAt" from "CommunicationTemplate" where id = $1`, [welcome])).rows[0];
    check(template0.usedAt === null, "a draft doesn't mark the template as used");
    await newLead();
    same(await doneByAutomations(), before, "its event happens and nothing runs, waits, is made or is sent");

    // --- Reading it and changing it ---
    const read = await ask(pass.writer, "get_automation", { automationId: id });
    check(read.canChange && read.steps[0].yes.length === 7 && read.startsWith.type === "LEAD_CREATED", "it reads back as steps");
    check(!JSON.stringify(read).includes(PHONE) && !JSON.stringify(read).includes("80311"), "without numbers");
    const again = await ask(pass.writer, "save_automation_draft", { automationId: id, version: read.version, steps: read.steps });
    same(again.automation.steps, read.steps, "what was read can be sent back as it is");
    same((await stored(id)).draft.workflow, row.draft.workflow, "and saves exactly the same workflow, ids included");
    await refuses(pass.writer, "save_automation_draft", { automationId: id, name: "x" }, /give the version/, "a change needs the version");
    const renamed = await ask(pass.writer, "save_automation_draft", { automationId: id, version: again.automation.version, name: "Greet new leads" });
    check(renamed.automation.name === "Greet new leads" && (await stored(id)).draft.description === base.description, "renamed, and the description stays");
    await refuses(pass.writer, "save_automation_draft", { automationId: id, version: read.version, name: "y" }, /changed after you read it/, "an old version is refused");
    await refuses(pass.admin, "save_automation_draft", { automationId: id, version: renamed.automation.version, name: "y" }, /somebody else/, "somebody else's unpublished changes stay theirs");
    check((await ask(pass.writer, "list_automations", { search: "greet" })).automations[0].id === id, "it is in the list under its new name");

    // --- What the admin saw is what goes live, and nobody's change is overwritten ---
    const onScreen = automationDraftVersion(await as(admin, () => getAutomationForTenant(adminUser, id)));
    await ask(pass.writer, "save_automation_draft", { automationId: id, version: renamed.automation.version, name: "Not looked at" });
    await assert.rejects(() => as(admin, () => publishAutomationForTenant(adminUser, id, null, { expected: onScreen })), /AUTOMATION_DRAFT_CHANGED/, "a draft changed since isn't published"); checks++;
    const tab = (await stored(id)).draft;
    await assert.rejects(() => as(writer, () => saveAutomationDraftForTenant(writerUser, id, { ...tab, name: "Old tab" }, { expected: onScreen })), /AUTOMATION_DRAFT_CHANGED/, "an old tab doesn't overwrite it"); checks++;
    same([(await stored(id)).publishedVersion, (await stored(id)).draft.name], [0, "Not looked at"], "nothing was published or overwritten");
    // A person's edits keep the mark, and a request can neither set nor remove it.
    let edited: any = await as(writer, () => saveAutomationDraftForTenant(writerUser, id, { ...tab, name: "Greet new leads", writtenWithAi: null }, { expected: automationDraftVersion({ draft: tab }) }));
    check(edited.draft.writtenWithAi?.forId === writer.id, "a person's edit keeps the mark");
    // Two quick saves, each with the version of the answer before it.
    for (const name of ["Greet new lead", "Greet new leads"]) edited = await as(writer, () => saveAutomationDraftForTenant(writerUser, id, { ...edited.draft, name }, { expected: automationDraftVersion(edited) }));
    check(edited.draft.name === "Greet new leads", "saves in a row all arrive");
    const typed: any = await as(writer, () => createAutomationForTenant(writerUser, { name: "Typed", trigger: { type: "LEAD_CREATED" }, workflow: { nodes: [], edges: [] }, asDraft: true, writtenWithAi: mark }));
    check(typed.draft.writtenWithAi === undefined, "a person's own draft has no mark, whatever the request says");
    await q(`delete from "AutomationV2" where id = $1`, [typed.id]);

    // --- A person switches it on: the CRM accepts the draft as it is, and it works ---
    await assert.rejects(() => as(writer, () => publishAutomationForTenant(writerUser, id)), /PUBLISH_FORBIDDEN/, "its writer can't publish it"); checks++;
    await as(admin, () => publishAutomationForTenant(adminUser, id, "Checked", { expected: automationDraftVersion(edited) }));
    same((await as(admin, () => listAutomationVersionsForTenant(adminUser, id)))[0].notes, `Checked\nWritten with ${mark.app}, an AI app, for ${mark.forName}.`, "published, the mark moves into the version's notes");
    check((await stored(id)).draft === null, "and is gone from the automation");
    await as(admin, () => updateAutomationForTenant(adminUser, id, { isActive: true }));
    // The two sending steps need a workspace that is set up to send: they are proven by the publish checks above.
    const quiet = [{ step: "if", conditions: [{ field: "lead.source", value: "Website" }], yes: [{ step: "create_task", title: "Call the new lead" }, { step: "add_tag", tag: "From the website" }], no: [{ step: "stop" }] }];
    let open = await ask(pass.writer, "get_automation", { automationId: id });
    check(open.status === "On" && open.canChange, "it is on, and its unpublished changes can be written");
    const liveBefore = live(await stored(id));
    const changed = await ask(pass.writer, "save_automation_draft", { automationId: id, version: open.version, steps: quiet });
    row = await stored(id);
    same(live(row), liveBefore, "changing it leaves every live column as it was, also that it is on");
    check((await as(admin, () => listAutomationsForTenant(adminUser))).find((entry: any) => entry.id === id)?.writtenWithAi?.app === mark.app, "the list shows that an AI app's changes wait beside a live automation");
    check(/not published/.test(changed.done) && row.draft.workflow.nodes.length < row.workflow.nodes.length && changed.automation.shows, "only the unpublished changes are new");
    check((await ask(pass.writer, "get_automation", { automationId: id, show: "LIVE" })).steps[0].yes.length === 7, "what is live can still be read");
    await as(admin, () => publishAutomationForTenant(adminUser, id));
    const runsBefore = await doneByAutomations();
    const lead = await newLead();
    let now = await doneByAutomations();
    same([now.runs - runsBefore.runs, now.tasks - runsBefore.tasks], [1, 1], "after a person published it, it runs once and makes the task");
    same((await q(`select tags from "Lead" where id = $1`, [lead])).rows[0].tags, ["From the website"], "and tags the lead");
    open = await ask(pass.writer, "get_automation", { automationId: id });
    await ask(pass.writer, "save_automation_draft", { automationId: id, version: open.version, trigger: { type: "LEAD_UPDATED" }, steps: [{ step: "stop" }] });
    await newLead();
    same((await doneByAutomations()).tasks - now.tasks, 1, "with a new draft beside it, the live version still runs as before");
    now = await doneByAutomations();

    // --- What can't be written ---
    const total = await count("AutomationV2");
    const tries = async (list: unknown[], words: RegExp, label: string, key = pass.writer) => refuses(key, "save_automation_draft", { ...base, name: "No", steps: list }, words, label);
    for (const kind of ["webhook", "call_app_action", "run_automation", "call_with_voice_bot", "send_sms"]) {
      await tries([{ step: kind, url: ADDRESS }], /can't be used.*added by a person in the CRM/, kind);
      await tries([{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [{ step: kind }], no: [] }], no: [] }], /can't be used/, `${kind} inside branches`);
    }
    const hiddenIf = (field: string) => [{ step: "if", conditions: [{ field, value: "x" }], yes: [], no: [] }];
    const gone = await tries(hiddenIf("lead.gone12"), /isn't a field/, "a field that doesn't exist");
    for (const field of ["lead.budget", "lead.cf_pan", "lead.phone"]) same((await tries(hiddenIf(field), /isn't a field/, field)).replace(field, "lead.gone12"), gone, `${field} reads like one that doesn't exist`);
    await tries([{ step: "set_fields", values: [{ field: "lead.budget", value: "x" }] }], /isn't a field/, "a hidden field can't be set");
    await tries([{ step: "set_fields", values: [{ field: "lead.source", value: "x" }] }], /can't be set by this account/, "a read-only field can't be set");
    for (const templateId of [unapproved, elsewhere, randomUUID()]) await tries([{ step: "send_email", templateId }], /approved email template/, "only an approved template of this workspace");
    await tries([{ step: "send_email", templateId: welcome, to: EMAIL }], /has no setting/, "no address of the AI's choice");
    await tries([{ step: "notify_person", userId: stranger.id, title: "x", message: "y" }], /active colleague/, "nobody of another workspace");
    await tries([{ step: "assign_owner", userId: partner.id }], /active colleague/, "no partner as owner");
    await tries([{ step: "add_tag", tag: "x" }], /isn't available to this account/, "a role that only reads leads can't write a step that changes them", pass.narrow);
    for (const extra of [{ isActive: true }, { publish: true }, { status: "ACTIVE" }]) await refuses(pass.writer, "save_automation_draft", { ...base, ...extra }, /unknown input/, "no input switches it on");
    await refuses(pass.writer, "save_automation_draft", { ...base, trigger: { type: "OPPORTUNITY_CREATED" } }, /needs opportunityTypeId/, "a trigger of opportunities needs its type");
    await refuses(pass.writer, "save_automation_draft", { ...base, trigger: { type: "LEAD_DATE" } }, /Check trigger.type/, "a trigger that never starts isn't offered");
    same(await count("AutomationV2"), total, "none of these made anything");

    const { opportunityType, stages } = make.of(tenantId);
    const deal = await ask(pass.writer, "save_automation_draft", { name: "Enrol", trigger: { type: "OPPORTUNITY_CREATED", opportunityTypeId: opportunityType }, steps: [{ step: "if", conditions: [{ field: "opportunity.amount", operator: "greater_than", value: 1000 }], yes: [{ step: "change_stage", stageId: stages[1] }], no: [{ step: "auto_assign", record: "opportunity" }] }] });
    check(deal.automation.steps[0].yes[0].means === "Admission: Enrolled" && deal.automation.canChange, "an automation for opportunities, with its stage's name");

    // --- An automation made in the CRM that sends data out ---
    const outside = await as(admin, () => createAutomationForTenant(adminUser, {
      name: "Send to partner", description: null, trigger: { type: "LEAD_CREATED" }, asDraft: true,
      workflow: { config: { currentValues: true }, nodes: [{ id: "t", type: "expressive", position: { x: 0, y: 0 }, data: { type: "trigger", label: "Trigger" } }, { id: "w", type: "expressive", position: { x: 0, y: 0 }, data: { type: "webhook", label: "Zorb hook", url: ADDRESS, headers: { "X-Partner": "zorbhead" } } },
        { id: "c", type: "expressive", position: { x: 0, y: 0 }, data: { type: "condition", label: "If/else", conditions: [{ field: "lead.budget", operator: "equals", value: "zorbvalue" }] } }], edges: [{ id: "1", source: "t", target: "w" }, { id: "2", source: "w", target: "c" }] },
    }));
    await as(writer, () => saveAutomationDraftForTenant(writerUser, outside.id, { name: "Send to partner", trigger: { type: "LEAD_CREATED" }, workflow: outside.workflow }));
    const hook = await tool(pass.writer, "get_automation", { automationId: outside.id });
    same(hook.data.steps, [{ step: "not_available", means: "Webhook" }, { step: "if", match: "all", conditions: [{ field: "a field that isn't available here" }], yes: [], no: [] }], "a webhook and a hidden field are only named as such");
    check(!/zorb|partner\.smoke|X-Partner|budget/i.test(hook.raw) && hook.data.canChange === false, `no address, header, name or hidden field: ${hook.text}`);
    const kept = JSON.stringify(await stored(outside.id));
    await refuses(pass.writer, "save_automation_draft", { automationId: outside.id, version: hook.data.version, steps: [{ step: "stop" }] }, /only a person can change/, "it can't be changed by an AI app");
    await refuses(pass.writer, "save_automation_draft", { automationId: outside.id, version: hook.data.version, name: "Mine" }, /only a person can change/, "not even its name");
    same(JSON.stringify(await stored(outside.id)), kept, "and it wasn't");

    // --- Journeys ---
    const viewOf = async (who: Person, more: Record<string, unknown>) => (await as(who, async () => createSavedViewForTenant(await getActingUserById(who.id) as any, { module: "LEADS", filters: null, tabs: [{ id: "t", name: "Everyone", module: "LEADS", filters: { logic: "AND", conditions: [] } }], ...more } as any))) as any;
    const [audience, secret, foreign] = [await viewOf(writer, { name: "New leads", scope: "PRIVATE" }), await viewOf(admin, { name: "Zorbprivate", scope: "PRIVATE" }), await viewOf(stranger, { name: "Elsewhere", scope: "SHARED" })];
    const journeyOptions = await ask(pass.writer, "describe_automation_options", { journeyOf: "LEADS" });
    same(journeyOptions.audienceViews.map((view: any) => view.id), [audience.id], "only the views this person can open");
    const series = { name: "Welcome series", audienceView: audience.id, steps: [{ step: "send_email", templateId: welcome }, { step: "wait", amount: 2, unit: "days" }, { step: "send_email", templateId: welcome }] };
    const journey = await ask(pass.writer, "save_journey_draft", series);
    const journeyRow = async () => (await q(`select * from "MarketingJourney" where id = $1`, [journey.journey.id])).rows[0];
    let saved = await journeyRow();
    same([saved.status, saved.continuousEnrollment, saved.scheduledAt, saved.audienceConfig.savedViewId, saved.currentVersion], ["DRAFT", false, null, audience.id, 0], "the journey is a draft with its view, and nothing planned");
    let its = await stored(saved.automationId);
    check(!its.isActive && its.workflow.nodes.length === 0 && its.draft.workflow.nodes.length === 4 && its.draft.trigger.type === "MANUAL", "its steps are unpublished and off");
    same(await count("MarketingJourneyEnrollment"), 0, "nobody is in it");
    check(/not started/.test(journey.done) && !saved.description && its.draft.writtenWithAi?.app === mark.app && journey.journey.status === "Draft", "the answer and the mark say so");
    const panel = async () => (await as(admin, () => listJourneysForTenant(adminUser))).find((entry: any) => entry.id === journey.journey.id) as any;
    same([(await panel()).steps.published, (await panel()).steps.unpublished, (await panel()).steps.writtenWithAi.app], [false, true, mark.app], "and the journeys page can say so");
    for (const view of [secret.id, foreign.id, randomUUID()]) await refuses(pass.writer, "save_journey_draft", { ...series, audienceView: view }, NOT_THERE, "a view this person can't open reads like none");
    for (const extra of [{ scheduledAt: "2027-01-05" }, { continuousEnrollment: true }, { status: "ACTIVE" }]) await refuses(pass.writer, "save_journey_draft", { ...series, ...extra }, /unknown input/, "no input plans or starts it");
    const openJourney = await ask(pass.writer, "get_automation", { journeyId: journey.journey.id });
    check(openJourney.canChange && openJourney.audience.view.name === "New leads" && openJourney.steps.length === 3, "it opens");
    const longer = await ask(pass.writer, "save_journey_draft", { journeyId: journey.journey.id, version: openJourney.version, name: "Longer series", steps: [...openJourney.steps, { step: "add_tag", tag: "Series done" }] });
    its = await stored(saved.automationId);
    check(longer.journey.steps.length === 4 && its.draft.name === "[Journey] Longer series" && its.workflow.nodes.length === 0, "and changes, still unpublished");
    const list = await ask(pass.writer, "list_automations", { kind: "JOURNEYS" });
    check(list.total === 1 && !(await ask(pass.writer, "list_automations")).automations.some((entry: any) => entry.id === saved.automationId), "journeys have their own list");
    const inside = await ask(pass.writer, "get_automation", { automationId: saved.automationId });
    await refuses(pass.writer, "save_automation_draft", { automationId: saved.automationId, version: inside.version, name: "x" }, /steps of a journey/, "a journey isn't changed as an automation");
    const secretJourney = await tool(pass.writer, "get_automation", { journeyId: journey.journey.id });
    await assert.rejects(() => as(admin, () => transitionJourneyStatus(adminUser, journey.journey.id, "APPROVED")), /JOURNEY_HAS_NO_STEPS/, "a journey without published steps can't be approved"); checks++;
    await q(`update "AutomationV2" set draft = jsonb_set(draft::jsonb, '{name}', '"[Journey] Somebody else"') where id = $1`, [saved.automationId]);
    await refuses(pass.writer, "save_journey_draft", { journeyId: journey.journey.id, version: secretJourney.data.version, name: "Lost" }, /changed after you read it/, "a journey changed meanwhile isn't overwritten");
    check((await journeyRow()).name === "Longer series", "not even its name");
    await as(admin, () => publishAutomationForTenant(adminUser, saved.automationId));
    same([(await panel()).steps.published, (await panel()).steps.writtenWithAi], [true, null], "published, the mark is gone from the journeys page");
    await as(admin, () => transitionJourneyStatus(adminUser, journey.journey.id, "APPROVED"));
    await refuses(pass.writer, "save_journey_draft", { journeyId: journey.journey.id, version: secretJourney.data.version, name: "x" }, /isn't a draft any more/, "an approved journey is changed by people");
    saved = await journeyRow();
    check(saved.status === "APPROVED" && (await count("MarketingJourneyEnrollment")) === 0, "and stays as the person left it");

    // Without live steps after the approval: it can't start, and nobody is lost to it.
    const published = (await stored(saved.automationId)).workflow;
    await q(`update "AutomationV2" set workflow = '{"nodes":[],"edges":[]}' where id = $1`, [saved.automationId]);
    await assert.rejects(() => as(admin, () => transitionJourneyStatus(adminUser, journey.journey.id, "ACTIVE")), /JOURNEY_HAS_NO_STEPS/, "nor started"); checks++;
    await q(`update "AutomationV2" set workflow = $2 where id = $1`, [saved.automationId, JSON.stringify(published)]);

    // --- Calls: whose owner, and who gets the task ---
    await setModule(tenantId, "TELEPHONY", "ENABLED");
    const missed = { name: "Missed call", trigger: { type: "CALL_MISSED" } };
    await refuses(pass.writer, "save_automation_draft", { ...missed, steps: [{ step: "create_task", title: "Ring back" }] }, /needs userId for this trigger/, "a task after a call names its person");
    const callOptions = await ask(pass.writer, "describe_automation_options", { trigger: "CALL_MISSED" });
    check(callOptions.steps.find((entry: any) => entry.step === "create_task").write.includes('"userId" is needed for this trigger'), "and the options say so");
    const call = await ask(pass.writer, "save_automation_draft", { ...missed, steps: [{ step: "assign_owner", record: "lead", userId: writer.id }, { step: "create_task", title: "Ring back", userId: writer.id }] });
    check((await stored(call.automation.id)).draft.workflow.nodes[1].data.target === "lead" && call.automation.canChange, "the saved step names the lead");
    await as(admin, () => publishAutomationForTenant(adminUser, call.automation.id));
    await as(admin, () => updateAutomationForTenant(adminUser, call.automation.id, { isActive: true }));
    const theirs = await make.lead(admin, "Of the admin"), dealOf = await make.opportunity(admin, theirs, "Deal of the admin");
    const ownerOf = async (table: string, rowId: string) => (await q(`select "ownerId" from "${table}" where id = $1`, [rowId])).rows[0].ownerId;
    await as(admin, () => runAutomationsForEvent(adminUser, "CALL_MISSED", "OPPORTUNITY", dealOf, { id: randomUUID(), leadId: null, opportunityId: dealOf, status: "no-answer", agentId: null }));
    same([await ownerOf("Lead", theirs), await ownerOf("Opportunity", dealOf)], [writer.id, admin.id], "a call on an opportunity changes the owner of its lead, as the step says, not the opportunity's");
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [theirs, admin.id]);
    await as(admin, () => runAutomationsForEvent(adminUser, "CALL_MISSED", "LEAD", theirs, { id: randomUUID(), leadId: theirs, opportunityId: null, status: "no-answer", agentId: null }));
    same([await ownerOf("Lead", theirs), await ownerOf("Opportunity", dealOf)], [writer.id, admin.id], "and one on a lead changes the lead's");
    same((await q(`select distinct "ownerId" from "Task" where "tenantId" = $1 and title = 'Ring back'`, [tenantId])).rows, [{ ownerId: writer.id }], "the task goes to the person the step names");
    await as(admin, () => updateAutomationForTenant(adminUser, call.automation.id, { isActive: false }));
    await setModule(tenantId, "TELEPHONY", "DISABLED");

    // --- What a role may not see in the CRM stays closed in a step ---
    const secretSteps = await ask(pass.admin, "save_automation_draft", { name: "Quiet work", trigger: { type: "LEAD_CREATED" }, steps: [{ step: "add_tag", tag: "Zorbtag" }, { step: "log_activity", activityTypeId: make.of(tenantId).activityType, notes: "zorbnote" }, { step: "create_task", title: "zorbtask" }, { step: "if", name: "Zorbname", conditions: [{ field: "lead.budget", value: "zorbvalue" }], yes: [], no: [] }] });
    await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [template, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden", source: "readonly", tags: "hidden" } } })]);
    const hiding = await tool(pass.writer, "get_automation", { automationId: secretSteps.automation.id });
    check(hiding.ok && !/zorbtag|zorbname|zorbvalue/i.test(hiding.raw) && /zorbnote/.test(hiding.raw), `a hidden tag field and the name of a step on a hidden field: ${hiding.text}`);
    const narrowView = await tool(pass.narrow, "get_automation", { automationId: secretSteps.automation.id });
    check(narrowView.ok && !/zorbnote|zorbtask/.test(narrowView.raw) && /Zorbtag/.test(narrowView.raw) && narrowView.data.canChange === false, `closed activities and tasks: ${narrowView.text}`);
    await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [template, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden", source: "readonly" } } })]);

    // --- A trigger on an opportunity that was published before it could start (28 Dec 2026) ---
    const waiting = await as(admin, () => createAutomationForTenant(adminUser, { name: "Not starting", trigger: { type: "TASK_CREATED_ON_OPPORTUNITY", opportunityTypeId: opportunityType }, workflow: published })) as any;
    const told = await ask(pass.writer, "get_automation", { automationId: waiting.id });
    check(told.status === "On" && /doesn't start/.test(told.note) && told.canChange === false, "the AI app reads that it doesn't start, and can't change it");
    await as(admin, () => publishAutomationForTenant(adminUser, waiting.id));
    const starts = await tool(pass.writer, "get_automation", { automationId: waiting.id });
    check(!starts.data.note && !starts.raw.includes("publishedForOpportunity"), "published again, nothing more is said, and the mark isn't shown");

    // --- Other accounts ---
    for (const args of [{ automationId: id }, { automationId: randomUUID() }]) await refuses(pass.stranger, "get_automation", args, NOT_THERE, "another workspace's automation reads like none");
    await refuses(pass.stranger, "get_automation", { journeyId: journey.journey.id }, NOT_THERE, "and its journey");
    await refuses(pass.stranger, "save_automation_draft", { automationId: id, version: "a".repeat(16), name: "x" }, NOT_THERE, "and can't be changed from there");
    check((await ask(pass.stranger, "list_automations")).total === 0, "nor listed");
    check((await ask(pass.reader, "get_automation", { automationId: id })).canChange === false, "a role that reads may read");
    for (const name of ["describe_automation_options", "save_automation_draft", "save_journey_draft"]) await refuses(pass.reader, name, {}, NOT_FOR_YOU, `${name} for a role that only reads`);
    for (const { name } of automationDraftsModule.tools) await refuses(pass.closed, name, {}, NOT_FOR_YOU, `${name} without the right`);
    await refuses(pass.narrow, "save_journey_draft", series, NOT_FOR_YOU, "no journeys without that right");
    await refuses(pass.narrow, "get_automation", { journeyId: journey.journey.id }, NOT_THERE, "nor reading one");
    await refuses(pass.narrow, "get_automation", { automationId: saved.automationId }, NOT_THERE, "also not by its automation");
    const partnerUser = await user(partner);
    check(automationDraftsModule.tools.every((entry) => "allowed" in entry.permission && !entry.permission.allowed(partnerUser)), "no tool is open to a partner");
    await assert.rejects(() => as(admin, () => createAgent(adminUser, { name: "Automation desk", responsibleId: admin.id, confirmerId: null, records: "ALL", recordsOfId: null, templateId: null, tools: ["save_automation_draft"], showContacts: false, limits: {} })), /ticked isn.t available/, "an agent can't be given it"); checks++;
    const prompts = async (key: string) => (await rpc(key, "prompts/list")).json.result.prompts.map((prompt: any) => prompt.name);
    check((await prompts(pass.writer)).includes("write_an_automation") && !(await prompts(pass.reader)).includes("write_an_automation"), "the guided prompt goes with the tools");

    // --- Applications and portals: only with their modules and the right to them ---
    {
      const [group, university, bba, mca, portalId, foreignPortal, feeId] = Array.from({ length: 7 }, () => randomUUID());
      await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalogue')`, [group, tenantId]);
      await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'City University')`, [university, tenantId, group]);
      for (const [programId, name] of [[bba, "BBA"], [mca, "MCA"]]) {
        await q(`insert into "Program" (id, "tenantId", "universityId", name, "durationMonths") values ($1, $2, $3, $4, 36)`, [programId, tenantId, university, name]);
        for (const [index, stage] of ["New", "Papers checked"].entries()) await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, programId, stage, index + 1]);
      }
      const applicationObject = make.of(tenantId).objects.application ?? (await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'application', 'Application', now()) on conflict ("tenantId", name) do update set label = excluded.label returning id`, [randomUUID(), tenantId])).rows[0].id;
      for (const [key, label, program] of [["abc_id", "ABC id", null], ["mca_only", "Work experience", mca], ["hidden_one", "Zorb hidden", null], ["fixed_one", "Fixed", null]]) await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "entityTypeId", "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', $6, true, true, now())`, [randomUUID(), tenantId, applicationObject, key, label, program]);
      for (const [at, where] of [[portalId, tenantId], [foreignPortal, other]]) await q(`insert into "Portal" (id, "tenantId", name, draft, settings) values ($1, $2, 'Admissions', $3, '{}')`, [at, where, JSON.stringify({ forms: [{ id: "form1", name: "Application form" }] })]);
      await q(`insert into "PortalFee" (id, "tenantId", "portalId", name, "amountMinor") values ($1, $2, $3, 'Application fee', 150000)`, [feeId, tenantId, portalId]);
      const desk = await make.person(tenantId, "desk", { recordAccess: "ALL", modules: { ...full, applications: "full", portals: "read" }, fieldPermissions: { applications: { hidden_one: "hidden", fixed_one: "readonly" } } });
      await make.open(admin, [desk], "CHANGE", { changesEnabled: true });
      pass.desk = (await connect(desk)).pass;
      const names = async () => ((await ask(pass.desk, "describe_automation_options")).triggers as any[]).map((entry) => entry.type);
      for (const key of ["PRODUCT_CATALOG", "PORTALS"]) await setModule(tenantId, key, "DISABLED");
      check(!(await names()).some((type) => /^(APPLICATION|PORTAL)_/.test(type)), "none of them while the modules are off");
      for (const key of ["PRODUCT_CATALOG", "PORTALS"]) await setModule(tenantId, key, "ENABLED");
      same((await names()).filter((type) => type.startsWith("PORTAL_")).length, 14, "all the triggers of a portal");
      await refuses(pass.writer, "describe_automation_options", { trigger: "PORTAL_FEE_DUE" }, /can't choose that trigger/, "not for a role without portals");
      await refuses(pass.writer, "describe_automation_options", { trigger: "APPLICATION_UPDATED" }, /can't choose that trigger/, "nor applications for a role without them");
      const changed = await ask(pass.desk, "describe_automation_options", { trigger: "APPLICATION_UPDATED" });
      same(changed.triggerSettings.changedFields.map((entry: any) => entry.id), ["stageId", "ownerId", "eligibility", "customFields.abc_id", "customFields.fixed_one", "customFields.mca_only"], "the fields that can be waited for, without the hidden one");
      const canSet = changed.fields.filter((entry: any) => entry.canSet && entry.field.startsWith("application.")).map((entry: any) => entry.field);
      same([canSet, changed.applicationStages, JSON.stringify(changed).includes("Zorb")], [["application.customFields.abc_id", "application.customFields.mca_only"], ["New", "Papers checked"], false], "what may be set, and the stages by name");
      const appSteps = [
        { step: "if", conditions: [{ field: "application.stageName", operator: "equals", value: "New" }], yes: [
          { step: "set_fields", values: [{ field: "application.customFields.abc_id", value: "77" }] }, { step: "clear_field", field: "application.customFields.mca_only" }, { step: "change_application_stage", stage: "Papers checked" }, { step: "create_task", title: "Look at it" },
        ], no: [] },
      ];
      const onChange = { name: "When the id is there", trigger: { type: "APPLICATION_UPDATED", changedFields: ["customFields.abc_id"] }, steps: appSteps };
      const madeOne = (await ask(pass.desk, "save_automation_draft", onChange)).automation;
      same([(await stored(madeOne.id)).draft.trigger, madeOne.startsWith.means, madeOne.canChange], [onChange.trigger, "Application changed: only when one of these changes: ABC id", true], "saved with its field, and said in words");
      const changedAgain = (await ask(pass.desk, "save_automation_draft", { automationId: madeOne.id, version: madeOne.version, steps: madeOne.steps })).automation;
      same([changedAgain.steps, (await stored(madeOne.id)).draft.trigger], [madeOne.steps, onChange.trigger], "what was read can be sent back, and the trigger keeps its settings");
      for (const field of ["hidden_one", "fixed_one", "nothing"]) await refuses(pass.desk, "save_automation_draft", { ...onChange, steps: [{ step: "set_fields", values: [{ field: `application.customFields.${field}`, value: "x" }] }] }, /Nothing was saved/, `can't set ${field}`);
      await refuses(pass.desk, "save_automation_draft", { ...onChange, trigger: { type: "APPLICATION_UPDATED", changedFields: ["customFields.hidden_one"] } }, /isn't among the trigger's settings/, "nor wait for a hidden one");
      const feeOptions = await ask(pass.desk, "describe_automation_options", { trigger: "PORTAL_FEE_DUE" });
      same([feeOptions.triggerSettings.portals, feeOptions.triggerSettings.fees.map((entry: any) => entry.id), feeOptions.triggerSettings.programs.map((entry: any) => entry.name)], [[{ id: portalId, name: "Admissions", forms: [{ id: "form1", name: "Application form" }] }], [feeId], ["BBA", "MCA"]], "this workspace's portals, forms, fees and programs");
      check(["portal.feeName", "portal.amountDue", "application.stageName"].every((name) => feeOptions.fields.some((entry: any) => entry.field === name)), "with the fee's own details");
      const onFee = { name: "Remind of the fee", trigger: { type: "PORTAL_FEE_DUE", portalId, feeId, programId: bba }, steps: [{ step: "wait", amount: 2, unit: "days" }, { step: "if", conditions: [{ field: "portal.amountDue", operator: "greater_than", value: 0 }], yes: [{ step: "create_task", title: "Call about the fee" }], no: [] }] };
      const madeFee = (await ask(pass.desk, "save_automation_draft", onFee)).automation;
      same([(await stored(madeFee.id)).draft.trigger, madeFee.startsWith.means], [onFee.trigger, "Portal fee to pay: portal Admissions, fee Application fee, program BBA"], "saved for that portal, fee and program");
      const abandoned = (await ask(pass.desk, "save_automation_draft", { ...onFee, name: "Left", trigger: { type: "PORTAL_FORM_ABANDONED", formId: "form1" }, steps: [{ step: "create_task", title: "Call them" }] })).automation;
      same((await stored(abandoned.id)).draft.trigger, { type: "PORTAL_FORM_ABANDONED", formId: "form1", after: 3, afterUnit: "days" }, "three days when nothing was said");
      for (const [trigger, why] of [[{ type: "PORTAL_FEE_DUE", portalId: foreignPortal }, /portalId isn't one/], [{ type: "PORTAL_FEE_DUE", sentIn: "FIRST" }, /has no setting sentIn/], [{ type: "LEAD_CREATED", portalId }, /has no setting portalId/], [{ type: "PORTAL_FORM_STARTED", formId: "gone" }, /formId isn't a form/]] as const) await refuses(pass.desk, "save_automation_draft", { ...onFee, trigger }, why, `refused: ${JSON.stringify(trigger)}`);
      const byReader = await ask(pass.writer, "get_automation", { automationId: madeFee.id });
      check(!byReader.canChange && !/Admissions|Application fee|BBA|amountDue/.test(JSON.stringify(byReader.startsWith) + JSON.stringify(byReader.steps)), `a role without portals sees that there is a trigger, not what it is kept to: ${JSON.stringify(byReader.startsWith)}`);
    }

    // --- The limit on waiting drafts, and the module switched off ---
    await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "updatedAt", "createdBy", "publishedVersion") select gen_random_uuid()::text, $1, 'Waiting ' || n, '{"type":"MANUAL"}', '{}', false, now(), $2, 0 from generate_series(1, $3::int) n`, [tenantId, writer.id, MOST_DRAFTS]);
    await refuses(pass.writer, "save_automation_draft", { ...base, name: "One more" }, /drafts of automations and journeys/, "nobody piles up drafts");
    await refuses(pass.writer, "save_journey_draft", series, /drafts of automations and journeys/, "of journeys either");
    await setModule(tenantId, "JOURNEY_ORCHESTRATION", "DISABLED");
    await refuses(pass.admin, "save_journey_draft", series, NOT_FOR_YOU, "journeys switched off");
    await refuses(pass.admin, "list_automations", { kind: "JOURNEYS" }, /aren't open/, "and not listed");
    await setModule(tenantId, "AUTOMATIONS", "DISABLED");
    for (const { name } of automationDraftsModule.tools) await refuses(pass.admin, name, {}, NOT_FOR_YOU, `${name} with automations switched off`);
    await assert.rejects(() => as(admin, () => saveAutomationDraft({ caller: { kind: "PERSON", tenantId, user: adminUser, showContacts: false } as any, reader: adminUser, writer: adminUser }, base as any)), /DISABLED/, "the CRM's own function refuses too"); checks++;

    const leaked = (await q(`select coalesce(string_agg(asked::text, ' '), '') as text from "McpActivity" where "tenantId" = any($1)`, [make.tenants])).rows[0].text;
    check(!/zorb|Call the new lead|Website|smoke\.invalid/.test(leaked), "the log holds none of the texts");
    console.log(`MCP automations smoke OK (${checks} checks)`);
  } finally {
    const all = [make.tenants];
    const tables = ["PortalFee", "PortalVersion", "Portal", "ApplicationStage", "Program", "University", "ProductCatalog", "WhatsAppMessage", "WhatsAppConversation", "WhatsAppTemplate", "WhatsAppNumber", "WhatsAppConnection", "CommunicationOutbox", "MarketingJourneyEnrollment", "MarketingJourneyVersion", "MarketingJourney", "AutomationQueue", "AutomationExecution", "AutomationVersion", "AutomationV2", "CustomFieldValue", "FieldDefinition", "CustomReportVersion", "CustomReport", "LeadStatusDefinition", "UserSession"];
    for (let round = 0; round < 3; round++) for (const table of tables) await q(`delete from "${table}" where "tenantId" = any($1)`, all).catch((error) => { if (round === 2) console.error(table, error.message); });
    // A used template can't be deleted, by a rule of the database; here it goes with its temporary workspace.
    const client = new Client({ connectionString: createRequire(import.meta.url)("./db-utils.js").directDatabaseUrl() });
    await client.connect();
    try {
      await client.query("begin");
      await client.query(`alter table "CommunicationTemplate" disable trigger comm_template_version_guard`);
      await client.query(`delete from "CommunicationTemplate" where "tenantId" = any($1)`, all);
      await client.query(`alter table "CommunicationTemplate" enable always trigger comm_template_version_guard`);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      console.error("CommunicationTemplate", (error as Error).message);
    } finally {
      await client.end();
    }
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
