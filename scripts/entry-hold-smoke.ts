/**
 * Local-only real-database check of the daily limit for entries without a code (audit Jan 2027, ATK-03):
 *   - a public form entry that nobody proved sets off at most the workspace's number of messages and calls a day, also
 *     with many at once; the rest waits, the lead and the other steps of the automation are made;
 *   - the origin is known after a wait, in the event queue, in automations started by others, by the worker and by a retry,
 *     and work that is rolled back gives its count back;
 *   - proven entries and a person's own work never count; something from an AI app as well follows the AI rule only;
 *   - first calls, their messages and a voice bot's enquiry call wait as well;
 *   - release goes on once, drop and the end of the time end it, two at once count once, a deleted lead is never contacted;
 *   - admins hear once a day of each kind, one workspace never sees another's, a privacy delete takes it all along.
 * Messages stop in the outbox and calls in their queue: nothing leaves the computer. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/entry-hold-smoke.ts   (SOFT=1 goes on after a failed check and lists them all)
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import pg from "pg";
import { ruleSettings } from "../src/lib/first-call/rules";
import { processAutomationEventBacklog, processDueAutomationJobs, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { createFormForTenant, submitPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { mergeRecordsForTenant } from "../src/lib/repositories/dedupe-postgres";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { runPrivacyDeleteForLead, runPrivacyExportForLead } from "../src/lib/repositories/privacy-postgres";
import { formSchema } from "../src/lib/portals/forms";
import { readPortalSettings } from "../src/lib/portals/settings";
import { sendEnquiry } from "../src/lib/server/portals/enquiry";
import { deletePrivateFile, readPrivateFile } from "../src/lib/storage/file-storage";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getActingUserById } from "../src/lib/server/acting-user";
import { withAiOrigin } from "../src/lib/server/ai-origin";
import { decideHeld, entryLimitsOf, listHeld, saveEntryLimits, settleHeld, sweepHeld } from "../src/lib/server/entry-held";
import { takeEntry } from "../src/lib/server/entry-hold";
import { entryOriginsAround, withEntryOrigin } from "../src/lib/server/entry-origin";
import { sendFirstCallMessage } from "../src/lib/server/first-call/messages";
import { callById } from "../src/lib/server/first-call/store";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const SOFT = process.env.SOFT === "1";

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
  const part = (name: string) => console.log(`  ${name}`);
  const make = mcpFixtures((sql, args) => pool.query(sql, args) as never);
  try {
    const setUp = async (name: string) => {
      const tenantId = await make.workspace(name);
      for (const key of ["TELEPHONY", "VOICE_BOT", "SERVICE_DESK"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenantId, key]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category, "order") values ($1, $3, 'NEW', 'New', 'OPEN', 1), ($2, $3, 'CONTACTED', 'Contacted', 'OPEN', 2)`, [randomUUID(), randomUUID(), tenantId]);
      const admin = await make.admin(tenantId);
      return { tenantId, admin, boss: { ...(await getActingUserById(admin.id)), tenantId, isTenantAdmin: true } as any };
    };
    const { tenantId, admin, boss } = await setUp("Entry hold"), other = await setUp("Entry hold, the neighbour");
    const second = await make.admin(tenantId);

    const makeForm = async (name: string) => {
      const form: any = await as(admin, () => createFormForTenant(boss, { name }));
      await as(admin, () => updateFormForTenant(boss, form.id, { config: { spamProtection: false, fields: [
        { id: "name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "phone", type: "PHONE", label: "Phone", mapping: "lead.phone" }, { id: "source", type: "TEXT", label: "Source", mapping: "lead.source" },
      ] } }));
      return form.id as string;
    };
    const form = await makeForm("Open day"), secondForm = await makeForm("Brochure");
    let number = 9820000000;
    const phone = () => `+91${++number}`;
    const enter = async (formId = form, more: Record<string, unknown> = {}) => {
      const made: any = await as(admin, () => submitPublicForm(formId, { "lead.name": `Visitor ${number}`, "lead.phone": phone(), "lead.source": "Website", ...more }));
      assert.ok(made.leadId, "the entry made a lead");
      return made.leadId as string;
    };
    const automation = async (name: string, trigger: string, steps: Array<Record<string, unknown>>, where = tenantId, by: Person = admin) => {
      const id = randomUUID(), nodes = [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))];
      const edges = steps.map((_, index) => ({ source: index === 0 ? "trigger" : `s${index - 1}`, target: `s${index}` }));
      await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, true, 1, $6, now())`, [id, where, name, { type: trigger }, { nodes, edges }, by.id]);
      return id;
    };
    const noAutomations = () => q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const text = (message: string, more: Record<string, unknown> = {}) => ({ type: "send_email", channel: "SMS", label: "Send SMS", message, ...more });
    const messages = (leadId?: string | null, where = tenantId) => q(`select * from "CommunicationOutbox" where "tenantId" = $1 and ($2::text is null or "entityId" = $2)`, [where, leadId ?? null]);
    const tasks = async (leadId: string) => (await q(`select title from "Task" where "tenantId" = $1 and "leadId" = $2 order by "createdAt"`, [tenantId, leadId])).map((row) => row.title).join();
    const runs = (automationId: string, leadId: string) => q(`select id, status, "executionLog" from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt"`, [automationId, leadId]);
    const steps = async (automationId: string, leadId: string) => ((await runs(automationId, leadId)).at(-1)?.executionLog?.steps ?? []) as Array<{ status: string; result: string }>;
    const worker = () => as(admin, async () => { await processAutomationEventBacklog({ tenantId }); await processDueAutomationJobs(200); });
    const due = (automationId: string) => q(`update "AutomationQueue" set "runAt" = now() - interval '1 second' where "automationId" = $1 and status = 'PENDING'`, [automationId]);
    const held = (leadId?: string) => q(`select * from "HeldContact" where "tenantId" = $1 and ($2::text is null or "leadId" = $2) order by "createdAt"`, [tenantId, leadId ?? null]);
    const used = async (kind: string) => (await q(`select coalesce(sum(used), 0)::int as used from "PublicEntryCount" where "tenantId" = $1 and kind = $2`, [tenantId, kind]))[0].used as number;
    const limit = (messagesPerDay: number, callsPerDay = 200) => as(admin, () => saveEntryLimits(boss, { messagesPerDay, callsPerDay, codeCountries: [] }));
    const afresh = async (messagesPerDay: number, callsPerDay = 200) => { await q(`delete from "PublicEntryCount" where "tenantId" = $1`, [tenantId]); await limit(messagesPerDay, callsPerDay); };
    const list = (filter = {}, page = 1) => as(admin, () => listHeld(boss, filter, page));
    const release = (...ids: string[]) => as(admin, () => decideHeld(boss, "RELEASE", { ids }));
    const drop = (...ids: string[]) => as(admin, () => decideHeld(boss, "DROP", { ids }));
    const told = () => q(`select "userId", title, message, data from "Notification" where "tenantId" = $1 and category = 'SECURITY'`, [tenantId]);
    const feed = async (leadId: string) => (await as(admin, () => getRecordFeedForUser(boss, "LEAD", leadId, { held: true }))).items.filter((item) => item.kind === "held");

    part("the limit, the list, release and drop");
    const fresh = await as(admin, () => entryLimitsOf(tenantId));
    check(fresh.messagesPerDay === 500 && fresh.callsPerDay === 200 && fresh.codeCountries.length === 0 && fresh.ownCountry === "IN", `the numbers of a workspace that set none: ${JSON.stringify(fresh)}`);
    await limit(2);
    check((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityType" = 'PUBLIC_ENTRY_SETTINGS'`, [tenantId])).length === 1, "a change of the limits is in the audit log");
    await limit(2);
    check((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityType" = 'PUBLIC_ENTRY_SETTINGS'`, [tenantId])).length === 1, "and saving the same again isn't");
    const welcome = await automation("Welcome", "LEAD_CREATED", [{ type: "create_task", title: "Look" }, text("Welcome, {{lead.name}}"), { type: "create_task", title: "Call" }]);
    const leads = [await enter(), await enter(), await enter(secondForm), await enter()];
    await worker();
    check((await Promise.all(leads.map((id) => messages(id)))).map((rows) => rows.length).join() === "1,1,0,0", "two go out, the others wait");
    check((await Promise.all(leads.map(tasks))).every((titles) => titles === "Look,Call"), "every lead is there, and the rest of the automation went on");
    check((await used("MESSAGE")) === 2 && (await held()).length === 2, `two counted, two waiting: ${await used("MESSAGE")}, ${(await held()).length}`);
    check((await steps(welcome, leads[2]!)).some((step) => /admin/i.test(step.result)), `the run says that it waits for an admin: ${JSON.stringify(await steps(welcome, leads[2]!))}`);
    const alerts = await told();
    check(alerts.length === 2 && new Set(alerts.map((row) => row.userId)).size === 2, `both admins hear of it, once: ${alerts.length}`);
    check(!/Visitor|982/.test(JSON.stringify(alerts)) && alerts[0]?.data?.href === "/dashboard/settings/security/held-contact", "without a name or number, with a link to the screen");
    let shown = await list();
    check(shown.total === 2 && shown.waiting.MESSAGE === 2 && shown.waiting.CALL === 0 && shown.places.map((place) => `${place.name}:${place.waiting}`).join() === "Brochure:1,Open day:1", `the list: ${JSON.stringify(shown.places)}`);
    const row = shown.entries.find((entry) => entry.href?.endsWith(leads[2]!))!;
    check(row && /Visitor/.test(row.who) && row.to.replace(/\D/g, "").startsWith("9198200") && /^Welcome, Visitor/.test(row.text ?? "") && row.by === "Automation: Welcome" && row.from === "Brochure", `who, what, where to, and from which form: ${JSON.stringify(row)}`);
    check((await list({ sourceId: form, source: "FORM" })).total === 1 && (await list({ kind: "CALL" })).total === 0, "the filters");
    check((await feed(leads[2]!)).map((item) => item.title).join() === "A message waits for an admin", "the lead's page says that it waits");
    check((await release(row.id)).went === 1, "released");
    await worker(); await worker();
    check((await messages(leads[2]!)).length === 1 && (await tasks(leads[2]!)) === "Look,Call", "the released one goes out once, and nothing else is done again");
    check((await used("MESSAGE")) === 2, "and doesn't count against the day");
    check((await feed(leads[2]!)).length === 0, "the lead's page no longer has a line for it");
    check((await release(row.id)).decided === 0, "a second release does nothing");
    const [last] = await held(leads[3]!);
    check((await drop(last.id)).went === 1, "dropped");
    await worker();
    check((await messages(leads[3]!)).length === 0 && (await steps(welcome, leads[3]!)).some((step) => step.status === "DECLINED" && /dropped/.test(step.result)), `nothing goes out and the run says so: ${JSON.stringify(await steps(welcome, leads[3]!))}`);
    check((await runs(welcome, leads[3]!)).at(-1)?.status === "COMPLETED", "the run is over");
    const [line] = await feed(leads[3]!);
    check(line?.title === "A message wasn't sent" && /an admin dropped it/.test(line.excerpt ?? "") && /Smoke admin/.test(line.addedBy.text), `the lead's page says who dropped it: ${JSON.stringify(line)}`);
    check((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityType" = 'HELD_CONTACT'`, [tenantId])).length === 2, "both decisions are in the audit log, the one that did nothing isn't");

    part("never counted");
    const before = await used("MESSAGE");
    const byHand: any = await as(admin, () => createLeadForTenant(boss, { name: "By hand", phone: phone() }));
    check((await messages(byHand.id)).length === 1, "a lead a person types in");
    const proven = await make.lead(admin, "Proven", phone());
    await as(admin, () => runAutomationsForEvent({ ...boss, publicEntry: { source: "FORM", sourceId: form, provenBy: "EMAIL" } }, "LEAD_CREATED", "LEAD", proven, { id: proven, name: "Proven", phone: phone() }));
    check((await messages(proven)).length === 1 && (await used("MESSAGE")) === before && (await held(proven)).length === 0, "an entry proven with a code");

    part("the end of the time, deleted leads, switched-off automations");
    const ends = await enter(), gone = await enter(), off = await enter();
    await q(`update "HeldContact" set "expiresAt" = now() - interval '1 second' where "tenantId" = $1 and "leadId" = $2`, [tenantId, ends]);
    check((await release((await held(ends))[0].id)).decided === 0, "one whose time is over can't be released any more");
    await sweepHeld();
    check((await held(ends))[0].state === "EXPIRED" && (await messages(ends)).length === 0 && (await steps(welcome, ends)).some((step) => step.status === "DECLINED" && /72 hours/.test(step.result)), "nobody decided: dropped, and the run says why");
    check(/nobody decided within 72 hours/.test((await feed(ends))[0]?.excerpt ?? ""), "and so does the lead's page");
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [gone]);
    const refused = await release((await held(gone))[0].id);
    await worker();
    check(refused.failed.join() === "The lead was deleted" && (await messages(gone)).length === 0 && (await held(gone))[0].state === "FAILED", `a deleted lead is never written to: ${JSON.stringify(refused)}`);
    await noAutomations();
    const stopped = await release((await held(off))[0].id);
    await worker();
    check(stopped.failed.join() === "The automation was switched off" && (await messages(off)).length === 0, `nor by an automation that is off: ${JSON.stringify(stopped)}`);

    part("many at once, at the limit");
    const hello = await automation("Hello", "ENTRY_SMOKE", [text("Hello")]);
    await afresh(7);
    const crowd = await Promise.all(Array.from({ length: 30 }, (_, at) => make.lead(admin, `Crowd ${at}`, phone())));
    const from = { source: "FORM" as const, sourceId: form };
    await Promise.all(crowd.map((id) => as(admin, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE", "LEAD", id, { id, name: "Crowd", phone: `+9198${id.replace(/\D/g, "").padEnd(8, "1").slice(0, 8)}` })))));
    await worker(); await worker();
    const out = (await messages()).filter((message) => crowd.includes(message.entityId));
    check(out.length === 7 && new Set(out.map((message) => message.entityId)).size === 7, `exactly the limit goes out: ${out.length}`);
    check((await used("MESSAGE")) === 7, `and is counted: ${await used("MESSAGE")}`);
    const waiting = (await held()).filter((entry) => entry.state === "WAITING");
    check(waiting.length === 23 && new Set([...waiting.map((entry) => entry.leadId), ...out.map((message) => message.entityId)]).size === 30, `the rest waits, nobody is lost: ${waiting.length}`);
    check((await told()).filter((entry) => /Messages/.test(entry.title)).length === 4, "a new day, one more alert for each admin");
    const plain = await Promise.all(Array.from({ length: 40 }, () => takeEntry(other.tenantId, "CALL")));
    check(plain.every(Boolean), "the neighbour's numbers are its own");

    part("two admins at once, and the job beside them");
    shown = await list();
    const both = await Promise.all([admin, second].map((who) => as(who, () => decideHeld({ ...boss, id: who.id }, "RELEASE", { all: { kind: "MESSAGE", until: shown.until } }))));
    check(both[0]!.decided + both[1]!.decided === 23 && both.every((answer) => answer.decided === answer.later), `all of them, once between the two, and by the job: ${JSON.stringify(both)}`);
    check((await messages()).filter((message) => crowd.includes(message.entityId)).length === 7, "nothing went in the request itself");
    await Promise.all([sweepHeld(), sweepHeld(), sweepHeld()]);
    await Promise.all([worker(), worker()]); await worker();
    const all = (await messages()).filter((message) => crowd.includes(message.entityId));
    check(all.length === 30 && new Set(all.map((message) => message.entityId)).size === 30, `everybody hears once: ${all.length}`);
    check((await used("MESSAGE")) === 7 && (await held()).every((entry) => entry.state !== "WAITING"), "not counted, and nothing waits any more");
    // Release against the end of the time.
    for (let round = 0; round < 5; round++) {
      const id = await make.lead(admin, `Race ${round}`, phone());
      await as(admin, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE", "LEAD", id, { id, name: "Race", phone: phone() })));
      const [entry] = await held(id);
      await q(`update "HeldContact" set "expiresAt" = now() + interval '15 milliseconds' where id = $1`, [entry.id]);
      await new Promise((done) => setTimeout(done, 5 + round * 4));
      const [answer] = await Promise.all([release(entry.id), settleHeld(tenantId, entry.id), sweepHeld()]);
      await sweepHeld(); await worker();
      const state = (await held(id))[0].state, count = (await messages(id)).length;
      check((state === "RELEASED" && count === 1 && answer.decided === 1) || (state === "EXPIRED" && count === 0 && answer.decided === 0), `one or the other, never both: ${state}, ${count}, ${answer.decided}`);
    }

    part("limit 0, waits, the event queue, automations of automations");
    await noAutomations();
    await afresh(0);
    const slow = await automation("Later", "LEAD_CREATED", [{ type: "delay", duration: 1, unit: "minutes" }, text("A day later"), { type: "create_task", title: "After" }]);
    let leadId = await enter();
    await due(slow); await worker();
    check((await messages(leadId)).length === 0 && (await held(leadId)).length === 1 && (await tasks(leadId)) === "After", "0: everything waits, also after a wait step");
    await release((await held(leadId))[0].id); await worker();
    check((await messages(leadId)).length === 1 && (await tasks(leadId)) === "After", "and goes out on release");
    await noAutomations();
    const inner = await automation("Inner", "NEVER", [text("From the inner one")]);
    await automation("Outer", "LEAD_CREATED", [{ type: "run_automation", targetAutomationId: inner, label: "Run it" }]);
    const onTask = await automation("On a task", "TASK_CREATED_ON_LEAD", [text("About your task")]);
    await automation("Makes a task", "LEAD_CREATED", [{ type: "create_task", title: "Visit" }]);
    leadId = await enter();
    await worker();
    check((await messages(leadId)).length === 0 && (await held(leadId)).some((entry) => entry.payload.automationId === inner), `an automation started by an automation: ${(await held(leadId)).map((entry) => entry.payload.automationId === inner)}`);
    if ((await runs(onTask, leadId)).length) check((await held(leadId)).some((entry) => entry.payload.automationId === onTask), "and one started by its task");
    await noAutomations();
    const queued = await automation("Queued", "LEAD_CREATED", [text("From the queue")]);
    await q(`insert into "AutomationEventBacklog" (id, "tenantId", actor, "eventType", "entityType", "entityId", record, executions, status, attempts, "createdAt", "leaseExpiresAt") values ($1, $2, '{}', 'X', 'LEAD', 'x', '{}', '[]', 'PROCESSING', 1, now(), now() + interval '1 hour')`, [`blocker-${tenantId}`, tenantId]);
    leadId = await enter();
    check((await runs(queued, leadId))[0]?.status === "QUEUED", "an event above the limit per minute is queued");
    await q(`delete from "AutomationEventBacklog" where id = $1`, [`blocker-${tenantId}`]);
    await worker(); await worker();
    check((await messages(leadId)).length === 0 && (await held(leadId)).length === 1, "and its message waits too");
    const typed = await enter();
    await as(admin, () => updateLeadForTenant(boss, typed, { company: "By hand" }));
    await noAutomations();
    await automation("On change", "LEAD_UPDATED", [text("We noted it")]);
    await as(admin, () => updateLeadForTenant(boss, typed, { company: "By hand again" }));
    check((await messages(typed)).some((message) => /noted/.test(message.body)), "a person's own change on such a lead is never held");

    part("a wait for the held email, a portal enquiry, a case");
    await noAutomations();
    await automation("Both hears", "LEAD_CREATED", [{ type: "send_email", channel: "EMAIL", label: "Email", subject: "Hi", message: "Read me" }]);
    const opened = randomUUID();
    const nodes = [{ id: "trigger", data: { type: "trigger" } }, { id: "a", data: { type: "send_email", channel: "EMAIL", label: "Email", subject: "Hi", message: "Read me" } }, { id: "w", data: { type: "wait_for_engagement", sendNodeId: "a", timeoutDuration: 2, timeoutUnit: "days" } }, { id: "y", data: { type: "create_task", title: "Opened" } }, { id: "n", data: { type: "create_task", title: "Not opened" } }];
    await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, 'Opened?', $3, $4, true, 1, $5, now())`, [opened, tenantId, { type: "ENTRY_SMOKE_MAIL" }, { nodes, edges: [{ source: "trigger", target: "a" }, { source: "a", target: "w" }, { source: "w", target: "y", label: "Engaged" }, { source: "w", target: "n", label: "No engagement" }] }, admin.id]);
    const mailTo = async (name: string) => { const id = await make.lead(admin, name, phone(), `${name.toLowerCase()}@smoke.invalid`); await as(admin, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE_MAIL", "LEAD", id, { id, name, email: `${name.toLowerCase()}@smoke.invalid` }))); return id; };
    const [yes, no] = [await mailTo("Yes"), await mailTo("No")];
    const waitingFor = (id: string) => q(`select status, "runAt" from "AutomationQueue" where "entityId" = $1 and "waitingNodeId" = 'w' order by "createdAt"`, [id]);
    check((await held(yes)).length === 1 && (await held(yes))[0].payload.with?.length === 1 && (await waitingFor(yes))[0]?.status === "HELD", `the wait for an open waits with its email: ${JSON.stringify((await held(yes)).map((entry) => entry.payload))}`);
    await release((await held(yes))[0].id); await drop((await held(no))[0].id); await worker();
    const goes = (await waitingFor(yes)).find((entry) => entry.status === "PENDING");
    check((await messages(yes)).length === 1 && goes && new Date(goes.runAt).getTime() > Date.now() + 47 * 3600_000, "released: the email goes out and the two days start then");
    check((await messages(no)).length === 0 && (await tasks(no)) === "Not opened", `dropped: it goes on as not opened: ${await tasks(no)}`);

    const portalId = randomUUID(), ask = formSchema.parse({ id: "ask", name: "Ask us", purpose: "ENQUIRY", steps: [{ id: "one", title: "One", fields: [{ id: "q1", key: "name", label: "Name", type: "text", mapTo: "lead.name" }, { id: "q2", key: "email", label: "Email", type: "email", mapTo: "lead.email" }] }] });
    await q(`insert into "Portal" (id, "tenantId", name, draft, settings) values ($1, $2, 'Apply', '{}', '{}')`, [portalId, tenantId]);
    const site = { tenantId, portalId, isTest: false, portal: { id: portalId, name: "Apply", packKey: "education", status: "ACTIVE" }, settings: readPortalSettings({}), document: { site: { title: "Example" }, forms: [ask] } } as any;
    await as(admin, () => sendEnquiry(site, { formId: "ask", answers: { name: "Pia Portal", email: "pia@smoke.invalid" }, consent: true, website: "", openFor: 9000 }, "203.0.113.9"));
    await worker();
    const [pia] = await q(`select id from "Lead" where "tenantId" = $1 and email = 'pia@smoke.invalid'`, [tenantId]);
    check(pia && (await messages(pia.id)).length === 0 && (await held(pia.id))[0]?.source === "PORTAL" && (await held(pia.id))[0]?.sourceId === portalId, `an enquiry on a portal: ${JSON.stringify(await held(pia?.id))}`);
    check((await list({ source: "PORTAL" })).entries[0]?.from === "Apply", "named in the list");

    await noAutomations();
    await automation("Opens a case", "LEAD_CREATED", [{ type: "create_case", subject: "Question of a visitor" }]);
    const thanks = await automation("Thanks for the case", "CASE_CREATED", [{ type: "send_case_acknowledgement", channel: "SMS", body: "We have your question" }]);
    leadId = await enter();
    await worker();
    check((await runs(thanks, (await q(`select id from "Case" where "tenantId" = $1`, [tenantId]))[0]?.id ?? "")).length === 1 && (await held()).some((entry) => entry.payload.automationId === thanks) && (await messages()).every((message) => !/your question/.test(message.body ?? "")), `the acknowledgement of a case made from an entry waits: ${JSON.stringify(await q(`select status, error from "AutomationExecution" where "automationId" = $1`, [thanks]))}`);
    await release((await held()).find((entry) => entry.payload.automationId === thanks).id); await worker();
    check((await messages()).filter((message) => /your question/.test(message.body ?? "")).length === 1, "and goes out on release");

    part("rolled back, and tried again");
    await noAutomations();
    await afresh(1);
    // The database refuses one step, as when it is restarted in the middle of a run.
    let isBroken = true;
    const query = pg.Client.prototype.query as (...args: any[]) => any;
    (pg.Client.prototype as any).query = function (this: pg.Client, ...args: any[]) {
      const config = args[0], statement = typeof config === "string" ? config : config?.text ?? "", values = Array.isArray(args[1]) ? args[1] : config?.values ?? [];
      if (isBroken && /insert into "Task"/i.test(statement) && values.includes("Boom")) return query.apply(this, ["select 1 / 0", ...args.slice(Array.isArray(args[1]) ? 2 : 1)]);
      return query.apply(this, args);
    };
    const shaky = await automation("Shaky", "LEAD_CREATED", [{ type: "delay", duration: 1, unit: "minutes" }, text("Only once"), { type: "create_task", title: "Boom" }]);
    leadId = await enter();
    await due(shaky); await worker();
    const afterFailure = (await messages(leadId)).length, countAfterFailure = await used("MESSAGE");
    check(countAfterFailure === afterFailure, `what was rolled back isn't counted: ${countAfterFailure} counted, ${afterFailure} written`);
    isBroken = false;
    for (let round = 0; round < 3; round++) { await due(shaky); await worker(); }
    check((await messages(leadId)).length === 1 && (await used("MESSAGE")) === 1, `tried again: one message, counted once: ${(await messages(leadId)).length}, ${await used("MESSAGE")}`);

    part("an AI app and a form at once");
    await noAutomations();
    await afresh(0);
    await automation("Both", "ENTRY_SMOKE_AI", [text("Both")]);
    const mixed = await make.lead(admin, "Mixed", phone());
    await as(admin, () => withAiOrigin({ ref: randomUUID(), kind: "AI_APP", id: "claude", label: "Claude", userId: admin.id, agentId: null, connectionId: null }, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE_AI", "LEAD", mixed, { id: mixed, name: "Mixed", phone: phone() }))));
    await worker();
    check((await held(mixed)).length === 0 && (await q(`select 1 from "McpActionRequest" where "tenantId" = $1 and "recordIds" ? $2`, [tenantId, mixed])).length === 1 && (await messages(mixed)).length === 0, "the AI rule decides, and nothing is held twice");

    part("first calls, their messages and the bot's enquiry call");
    await noAutomations();
    await afresh(0, 1);
    const teamId = randomUUID(), botId = randomUUID(), templateId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Admissions')`, [teamId, tenantId]);
    await q(`update "User" set "teamId" = $2 where id = $1`, [admin.id, teamId]);
    await q(`insert into "CommunicationTemplate" (id, "tenantId", name, channel, body, "isActive", "updatedAt") values ($1, $2, 'We called', 'SMS', 'We tried to call you.', true, now())`, [templateId, tenantId]).catch(async (error) => { console.error("template:", error.message); });
    const settings = ruleSettings.parse({ people: { from: "TEAM", teamId, userIds: [], ownerFirst: true }, missed: { whatsapp: null, sms: { templateId, blanks: {} } } });
    await q(`insert into "FirstCallRule" (id, "tenantId", name, "isActive", position, module, starts, conditions, settings) values ($1, $2, 'New ones', true, 0, 'LEAD', '{TYPED_IN,NEW,REPEAT}', '[]', $3)`, [randomUUID(), tenantId, JSON.stringify(settings)]);
    await q(`insert into "VoiceBot" (id, "tenantId", name, status, config, "createdBy") values ($1, $2, 'Asha', 'LIVE', $3, $4)`, [botId, tenantId, { enquiryCalls: { enabled: true, sources: ["Form"] } }, admin.id]);
    const firstCalls = (id: string) => q(`select * from "FirstCall" where "leadId" = $1`, [id]), botCalls = (id: string) => q(`select * from "VoiceBotCall" where "leadId" = $1`, [id]);
    const called = await enter(), waits = await enter();
    check((await firstCalls(called)).length === 1 && (await firstCalls(waits)).length === 0 && (await used("CALL")) === 1, `one first call, the next one waits: ${(await firstCalls(called)).length}, ${(await firstCalls(waits)).length}`);
    check((await botCalls(waits)).length === 0 && (await held(waits)).filter((entry) => entry.kind === "CALL").length === 1, "the bot doesn't call in its place, and it waits once");
    check((await told()).some((entry) => /^Calls/.test(entry.title)), "the admins hear of calls too");
    check((await list({ kind: "CALL" })).entries[0]?.what === "Phone call to a new lead", "and the list names it");
    await release((await held(waits))[0].id);
    check((await firstCalls(waits)).length === 1 && (await used("CALL")) === 1, "released: it starts, and isn't counted");
    const open = (await as(admin, async () => callById(tenantId, (await firstCalls(called))[0].id)))!;
    const sent = await as(admin, () => sendFirstCallMessage(open, "missed"));
    check(sent.sms?.reason === "WAITS_FOR_ADMIN" && (await held(called)).some((entry) => entry.payload.message === "missed"), `a first call's own message waits: ${JSON.stringify(sent)}`);
    const own = (await held(called)).find((entry) => entry.payload.message === "missed");
    if (own) {
      const answer = await release(own.id);
      check(answer.went === 1 && (await messages(called)).length === 1, `and goes out on release: ${JSON.stringify(answer)}`);
    }
    await q(`update "FirstCallRule" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const bot = await enter();
    check((await botCalls(bot)).length === 0 && (await held(bot)).length === 1 && (await list({ kind: "CALL" })).entries[0]?.what === "Call by the voice bot Asha", `the bot's enquiry call waits: ${JSON.stringify((await list({ kind: "CALL" })).entries[0])}`);
    await release((await held(bot))[0].id);
    check((await botCalls(bot)).length === 1 && (await used("CALL")) === 1, "released: it is in the bot's queue, which keeps its calling hours");
    await limit(0, 2);
    const counted = await enter();
    check((await botCalls(counted)).length === 1 && (await used("CALL")) === 2, "below the limit the bot calls, and it is counted");
    await q(`update "VoiceBot" set config = '{}' where id = $1`, [botId]);
    const caller = await automation("Bot calls", "LEAD_CREATED", [{ type: "call_with_voice_bot", botId, waitForOutcome: true, label: "Call" }, { type: "create_task", title: "After the bot" }]);
    const asStep = await enter();
    check((await botCalls(asStep)).length === 0 && (await held(asStep)).length === 1 && (await held(asStep))[0].kind === "CALL", "a bot call as a step");
    await drop((await held(asStep))[0].id); await worker();
    check((await botCalls(asStep)).length === 0 && (await tasks(asStep)) === "After the bot", `dropped: no call, and the automation goes on as when the bot can't call: ${await tasks(asStep)} ${JSON.stringify(await steps(caller, asStep))}`);

    part("a field hidden from the admin who releases");
    await noAutomations();
    await as(admin, () => decideHeld(boss, "DROP", { all: { until: new Date(Date.now() + 1000).toISOString() } })); await sweepHeld();
    await afresh(0);
    const rules = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No company', $3, now())`, [rules, tenantId, JSON.stringify({ fieldPermissions: { lead: { company: "hidden", name: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [second.id, rules]);
    const limited = { ...(await getActingUserById(second.id)), tenantId, isTenantAdmin: true } as any;
    const asLimited = (decision: "RELEASE" | "DROP", which: Parameters<typeof decideHeld>[2]) => as(second, () => decideHeld(limited, decision, which));
    const secret = await automation("Secret", "ENTRY_SMOKE_HIDDEN", [text("For {{lead.company}} only"), text("Open to all")]);
    const channels = await automation("Second channel", "ENTRY_SMOKE_HIDDEN", [text("Short", { fallbackChannel: "EMAIL", fallbackTo: "second@smoke.invalid", fallbackMessage: "From {{lead.company}}" })]);
    const [connection, chat] = [randomUUID(), randomUUID()];
    await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, "accountId", name, status) values ($1, $2, 'META', $3, 'Example', 'ACTIVE')`, [connection, tenantId, `waba-${chat.slice(0, 8)}`]);
    await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", source, name, language, category, status, components, variables) values ($1, $2, $3, 'SYNCED', 'visit', 'en', 'UTILITY', 'APPROVED', $4, '{}')`, [chat, tenantId, connection, JSON.stringify([{ type: "BODY", text: "About {{1}}" }])]);
    const onChat = await automation("On WhatsApp", "ENTRY_SMOKE_HIDDEN", [{ type: "send_whatsapp_template", templateId: chat, label: "WhatsApp", variables: { "body.1": { source: "lead.company" } } }]);
    const visit = async () => { const id = await make.lead(admin, "Hidden", phone()); await as(admin, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE_HIDDEN", "LEAD", id, { id, name: "Hidden", phone: phone(), company: "Topsecret Ltd" }))); await worker(); return id; };
    const openOf = async (id: string) => (await held(id)).filter((entry) => entry.state === "WAITING");
    const guests = [await visit(), await visit(), await visit()];
    check((await openOf(guests[0]!)).length === 4, `four messages wait for each: ${(await openOf(guests[0]!)).length}`);
    const of = async (id: string, automationId: string, node = "s0") => (await openOf(id)).find((entry) => entry.payload.automationId === automationId && entry.payload.nodeId === node);
    const theirList = await as(second, () => listHeld(limited, {}, 1, 100)), hiddenRows = theirList.entries.filter((entry) => entry.isHidden);
    check(hiddenRows.length === 9 && !JSON.stringify(theirList.entries).includes("Topsecret") && hiddenRows.every((entry) => /left out/.test(entry.text ?? "")), `the list marks them and leaves their text out: ${hiddenRows.length}`);
    check((await list()).entries.every((entry) => !entry.isHidden), "an admin who sees every field has none marked");
    const one = await asLimited("RELEASE", { ids: [(await of(guests[0]!, secret))!.id] });
    check(one.decided === 0 && one.leftOut === 1 && !!(await of(guests[0]!, secret)), `one alone stays: ${JSON.stringify(one)}`);
    const openOne = await asLimited("RELEASE", { ids: (await openOf(guests[0]!)).map((entry) => entry.id) });
    check(openOne.decided === 1 && openOne.leftOut === 3 && !(await of(guests[0]!, secret, "s1")), `of chosen ones only the readable goes: ${JSON.stringify(openOne)}`);
    const everything = () => ({ all: { kind: "MESSAGE" as const, until: new Date(Date.now() + 1000).toISOString() } });
    const mixedAll = await asLimited("RELEASE", everything());
    check(mixedAll.decided === 2 && mixedAll.leftOut === 9, `of all only the readable go: ${JSON.stringify(mixedAll)}`);
    await sweepHeld(); await worker();
    const written = (await Promise.all(guests.map((id) => messages(id)))).flat();
    check(written.length === 3 && written.every((message) => message.body === "Open to all"), `nothing with a hidden field went out: ${JSON.stringify(written.map((message) => message.body))}`);
    check((await Promise.all(guests.map(openOf))).flat().length === 9, "the others still wait");
    /** The statements that one call makes. */
    const statements = async (run: () => Promise<unknown>) => {
      const before = pg.Client.prototype.query as (...args: any[]) => any, seen: string[] = [];
      (pg.Client.prototype as any).query = function (this: pg.Client, ...args: any[]) { seen.push(typeof args[0] === "string" ? args[0] : args[0]?.text ?? ""); return before.apply(this, args); };
      try { await run(); } finally { (pg.Client.prototype as any).query = before; }
      return seen;
    };
    const few = await statements(() => asLimited("RELEASE", everything()));
    for (let round = 0; round < 12; round++) await visit();
    const lots = await asLimited("RELEASE", everything());
    check(lots.decided === 12 && lots.leftOut === 45, `the same for many: ${JSON.stringify(lots)}`);
    const many = await statements(() => asLimited("RELEASE", everything()));
    check(few.length === many.length, `and it takes as many looks for 45 as for 9: ${few.length}, ${many.length}`);
    const free = await statements(() => release("nobody")), looked = await statements(() => asLimited("RELEASE", { ids: ["nobody"] }));
    check(free.length < looked.length && !free.some((sql) => /array_agg/.test(sql)), `an admin with nothing hidden isn't looked at: ${free.length}, ${looked.length}`);
    const dropped = await asLimited("DROP", { ids: [(await of(guests[0]!, secret))!.id] });
    check(dropped.decided === 1 && dropped.leftOut === 0 && !(await of(guests[0]!, secret)), `dropping is always allowed: ${JSON.stringify(dropped)}`);
    const openly = await release((await of(guests[1]!, secret))!.id, (await of(guests[1]!, channels))!.id);
    await worker();
    check(openly.decided === 2 && openly.leftOut === 0 && (await messages(guests[1]!)).some((message) => message.body === "For Topsecret Ltd only"), `an admin who sees the field releases it: ${JSON.stringify(openly)}`);
    check(!!(await of(guests[2]!, onChat)), "a WhatsApp template's blank counts as well");
    // Opportunity fields are hidden per type: the same step, for two types, is looked at for each.
    await noAutomations();
    const [kind] = await q(`select id, "objectId" from "OpportunityType" where "tenantId" = $1`, [tenantId]), hostel = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Hostel', now())`, [hostel, tenantId, kind.objectId]);
    await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [rules, JSON.stringify({ fieldPermissions: { [`opportunity:${hostel}`]: { ownerId: "hidden" } } })]);
    const perType = { ...(await getActingUserById(second.id)), tenantId, isTenantAdmin: true } as any;
    const owned = await automation("Owned", "ENTRY_SMOKE_TYPES", [text("Ask {{owner.name}}", { to: phone() })]);
    const student = await make.lead(admin, "Student", phone()), [admission, room] = [await make.opportunity(admin, student, "Admission"), await make.opportunity(admin, student, "Room")];
    await q(`update "Opportunity" set "opportunityTypeId" = $2 where id = $1`, [room, hostel]);
    for (const id of [admission, room]) await as(admin, () => withEntryOrigin(from, () => runAutomationsForEvent(boss, "ENTRY_SMOKE_TYPES", "OPPORTUNITY", id, { id, leadId: student, ownerId: admin.id })));
    const ofTypes = (await held()).filter((entry) => entry.payload.automationId === owned), byType = await as(second, () => decideHeld(perType, "RELEASE", { ids: ofTypes.map((entry) => entry.id) }));
    check(ofTypes.length === 2 && byType.decided === 1 && byType.leftOut === 1 && (await held()).find((entry) => entry.payload.automationId === owned && entry.state === "WAITING")?.opportunityId === room, `hidden for one type of opportunity only: ${ofTypes.length}, ${JSON.stringify(byType)}`);
    // A first call's own SMS with the lead's name is as readable as every sent SMS with a name; with the caller it is not.
    await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [rules, JSON.stringify({ fieldPermissions: { lead: { ownerId: "hidden" } } })]);
    const ownerless = { ...(await getActingUserById(second.id)), tenantId, isTenantAdmin: true } as any;
    const callId = (await firstCalls(called))[0].id as string;
    const setBlank = (from: string) => q(`update "FirstCall" set settings = jsonb_set(settings, '{missed,sms,blanks}', $2::jsonb) where id = $1`, [callId, JSON.stringify({ who: { from } })]);
    const heldMessage = async () => { const id = randomUUID(); await q(`insert into "HeldContact" (id, "tenantId", kind, what, source, "sourceId", "leadId", payload, "expiresAt") values ($1, $2, 'MESSAGE', 'FIRST_CALL', 'FORM', $3, $4, $5, now() + interval '1 day')`, [id, tenantId, form, called, { firstCallId: callId, message: "missed", channel: "sms" }]); return id; };
    await setBlank("agent");
    const agentMessage = await heldMessage(), byAgent = await as(second, () => decideHeld(ownerless, "RELEASE", { ids: [agentMessage] }));
    check(byAgent.decided === 0 && byAgent.leftOut === 1, `a first call's message that names the caller: ${JSON.stringify(byAgent)}`);
    await setBlank("firstName");
    check((await as(second, () => decideHeld(ownerless, "RELEASE", { ids: [agentMessage] }))).decided === 1, "and one that doesn't goes on");
    await q(`update "User" set "permissionTemplateId" = null where id = $1`, [second.id]);

    part("one workspace never sees another's, and a privacy delete");
    await noAutomations();
    await afresh(0);
    await automation("Last", "LEAD_CREATED", [text("Last one")]);
    leadId = await enter();
    const [mine] = await held(leadId);
    const theirs = await as(other.admin, () => decideHeld(other.boss, "RELEASE", { ids: [mine.id] }));
    check(theirs.decided === 0 && (await as(other.admin, () => listHeld(other.boss, {}))).total === 0 && (await held(leadId))[0].state === "WAITING", "another workspace's admin sees and decides nothing");
    check((await runWithTenantContext({ tenantId: other.tenantId, userId: other.admin.id, roleId: other.admin.roleId }, () => entryLimitsOf(other.tenantId))).messagesPerDay === 500, "and has its own numbers");
    await as(admin, () => runPrivacyExportForLead(boss, leadId));
    const [{ storageKey }] = await q(`select "storageKey" from "FileObject" where "tenantId" = $1 and "entityType" = 'PRIVACY_REQUEST'`, [tenantId]);
    const exported = JSON.parse((await readPrivateFile(storageKey)).toString());
    await deletePrivateFile(storageKey);
    check(exported.heldContact?.length === 1 && exported.heldContact[0].state === "WAITING", "a privacy export names it");
    await as(admin, () => runPrivacyDeleteForLead(boss, leadId));
    check((await q(`select 1 from "HeldContact" where id = $1`, [mine.id])).length === 0 && (await q(`select 1 from "AutomationQueue" where "tenantId" = $1 and "entityId" = $2 and status = 'HELD'`, [tenantId, leadId])).length === 0, "a privacy delete takes the waiting message and its copy of the lead along");

    part("a count that fails, a merge, a privacy delete in between, a record that a person made");
    await noAutomations(); await afresh(500);
    const greeting = await automation("Hello", "LEAD_CREATED", [text("Hello, {{lead.name}}")]);
    const pools = globalThis as { __crmCountingPgPool?: pg.Pool }, counting = pools.__crmCountingPgPool;
    pools.__crmCountingPgPool = new pg.Pool({ host: "127.0.0.1", port: 1, max: 1, connectionTimeoutMillis: 500 });
    let uncounted = "";
    try { uncounted = await enter(); await worker(); } finally { pools.__crmCountingPgPool = counting; }
    check((await messages(uncounted)).length === 1 && (await held(uncounted)).length === 0 && (await used("MESSAGE")) === 0, "when it can't be counted, a message goes out and nothing waits");
    await afresh(0);
    const away = await enter(); await worker();
    const kept = await make.lead(admin, "Kept", phone()), matchId = randomUUID();
    await q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status) values ($1, $2, 'LEAD', $3, 'EMAIL', 'PENDING')`, [matchId, tenantId, [away, kept]]);
    await as(admin, () => mergeRecordsForTenant(boss, { matchId, survivorId: kept, keepFrom: { phone: kept, name: kept } } as never));
    const [moved] = await held(kept), afterMerge = await release(moved.id);
    await worker();
    check(afterMerge.failed.length === 1 && /merged/.test(afterMerge.failed[0]!) && (await messages(away)).length === 0 && (await messages(kept)).length === 0, `a message of a lead that was merged away doesn't go out: ${JSON.stringify(afterMerge)}`);
    const erased = await enter(); await worker();
    await release((await held(erased))[0].id);
    await as(admin, () => runPrivacyDeleteForLead(boss, erased));
    check((await q(`select 1 from "AutomationQueue" where "tenantId" = $1 and "entityId" = $2`, [tenantId, erased])).length === 0, "a privacy delete takes a released step along that hasn't run yet");
    await worker();
    check((await q(`select 1 from "CommunicationOutbox" where "tenantId" = $1 and "entityId" = $2`, [tenantId, erased])).length === 0, "and nothing goes out after it");
    const about = await enter(); await worker();
    await q(`insert into "AutomationQueue" (id, "tenantId", "userId", "automationId", "entityType", "entityId", record, "resumeNodeIds", "waitingNodeId", "runAt", "updatedAt", status)
      select gen_random_uuid()::text, "tenantId", "userId", "automationId", 'CASE', 'case-1', (record - 'leadId') || jsonb_build_object('relatedLeadId', "entityId"), "resumeNodeIds", "waitingNodeId", "runAt", now(), 'HELD' from "AutomationQueue" where "tenantId" = $1 and "automationId" = $2 and "entityId" = $3`, [tenantId, greeting, about]);
    check((await q(`select 1 from "AutomationQueue" where "tenantId" = $1 and "entityId" = 'case-1'`, [tenantId])).length === 1, "a waiting step of the lead's case");
    await as(admin, () => runPrivacyDeleteForLead(boss, about));
    check((await q(`select 1 from "AutomationQueue" where "tenantId" = $1 and ("entityId" = 'case-1' or "entityId" = $2)`, [tenantId, about])).length === 0, "goes with it as well");
    const entered = await enter(), behind = async () => (await as(admin, () => entryOriginsAround(tenantId, "LEAD", [entered]))).size;
    check((await behind()) === 1, "a journey finds the entry behind a lead");
    await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", "createdAt") values ($1, $2, $3, 'CREATE', 'LEAD', $4, now() + interval '1 second')`, [randomUUID(), tenantId, admin.id, entered]);
    check((await behind()) === 0, "but not behind a record that a person made after it");

    console.log(`entry-hold-smoke: ${checks} checks passed`);
  } finally {
    if (failed.length) console.error(`${failed.length} checks failed:\n- ${failed.map((label) => label.slice(0, 600)).join("\n- ")}`);
    for (const table of ["HeldContact", "MergeAudit", "DedupeMatch", "WhatsAppTemplate", "WhatsAppConnection", "AutomationQueue", "AutomationEventBacklog", "AutomationExecution", "AutomationV2", "VoiceBotCall", "VoiceBot", "FirstCallOffer", "FirstCall", "FirstCallRule", "CommunicationDeliveryEvent", "CommunicationOutbox", "CommunicationTemplate", "FormSubmission", "Form", "AssignmentLog", "CaptureEvent", "MarketingAttributionTouch", "LeadStatusDefinition", "CustomFieldValue", "FieldDefinition", "Note", "FileObject", "PrivacyRequest", "CaseComment", "CaseAssignmentLog", "Case", "CaseQueue", "CaseSlaPolicy", "CaseStatus", "CaseType", "CasePriority", "Portal", "TenantConfig"]) await pool.query(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await pool.query(`update "User" set "teamId" = null where "tenantId" = any($1)`, [make.tenants]).catch(() => undefined);
    await pool.query(`delete from "Team" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error("Team", error.message));
    await make.cleanUp().catch((error) => console.error("clean-up:", error.message));
  }
  if (failed.length) process.exit(1);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
