/**
 * Local-only real-database check of who decides contact after an AI change, and what the decision does to the run
 * (audit Jan 2027, SVC-10; docs/crm/modules/mcp.md). Beside scripts/mcp-contact-hold-smoke.ts, which has the paths:
 *   - a held message doesn't stop its run: what comes after it runs at once and once, also where branches meet;
 *   - later messages of the same run follow the decision; a step that needs the result waits for it;
 *   - somebody who can't open the record, or can't see a field in the message, may only reject it, and the admins may decide;
 *   - a person's later change makes the record theirs, for a journey that takes in people by itself;
 *   - a confirm covers what the window named, whatever is published or started later, and doesn't use up an automation's runs.
 * Nothing leaves the computer. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-contact-decide-smoke.ts   (SOFT=1 goes on after a failed check and lists them all)
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { processAutomationEventBacklog, processDueAutomationJobs } from "../src/lib/repositories/automations-postgres";
import { createLeadForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { createJourneyForTenant, processDueJourneyEnrollmentRefresh, transitionJourneyStatus } from "../src/lib/server/marketing-journeys";
import { runMcpUpkeep } from "../src/lib/server/mcp/daily";
import { confirmRequest, countWaitingRequests, listRequests, McpRequestError, openRequest, rejectRequest } from "../src/lib/server/mcp/requests";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { as, connect, localPool, mcpFixtures, tool, type Person } from "./lib/mcp-smoke";

const SOFT = process.env.SOFT === "1";
const dns = createRequire(import.meta.url)("node:dns/promises");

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
  /** With SOFT, a part that can't go on is a failed check and not the end. */
  const part = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (error) { if (!SOFT) throw error; failed.push(`${name}: ${error instanceof Error ? error.message : error}`); } };
  const make = mcpFixtures((sql, args) => pool.query(sql, args) as never);
  const realLookup = dns.lookup;
  try {
    const tenantId = await make.workspace("Contact decide"), quiet = await make.workspace("Contact decide, no AI");
    for (const key of ["TELEPHONY", "VOICE_BOT"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenantId, key]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category, "order") values ($1, $3, 'NEW', 'New', 'OPEN', 1), ($2, $3, 'CONTACTED', 'Contacted', 'OPEN', 2)`, [randomUUID(), randomUUID(), tenantId]);
    const admin = await make.admin(tenantId), second = await make.admin(tenantId);
    const modules = { leads: "write", opportunities: "write", activities: "write", tasks: "write" };
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules }), other = await make.person(tenantId, "other", { recordAccess: "OWN", modules });
    await make.open(admin, [rep, admin], "CHANGE", { changesEnabled: true, showContacts: true });
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits: { PERSON: { requestsPerMinute: 120, changesPerDay: 2000 } } }));
    const pass = (await connect(rep)).pass;
    const person: any = { ...(await getActingUserById(rep.id)), tenantId }, boss: any = { ...(await getActingUserById(admin.id)), tenantId };
    let number = 9830000000;
    const phone = () => `+91${++number}`;
    const create = async (more: Record<string, unknown> = {}) => { const made = await tool(pass, "create_lead", { name: `New ${randomUUID().slice(0, 6)}`, phone: phone(), source: "Website", ...more }); assert.ok(made.ok, made.text); return (await q(`select id from "Lead" where "tenantId" = $1 order by "createdAt" desc limit 1`, [tenantId]))[0].id as string; };
    const typeIn = async (more: Record<string, unknown> = {}) => (await as(rep, () => createLeadForTenant(person, { name: "Typed in", phone: phone(), source: "Walk-in", ...more }, null, undefined, { creatorOwns: true } as never)) as any).id as string;
    const waiting = async (who: Person = rep) => (await as(who, () => listRequests(who, "WAITING"))).requests;
    const open = (id: string, who: Person = rep) => as(who, () => openRequest(who, id));
    const confirm = async (id: string, who: Person = rep) => { const shown = await open(id, who); return as(who, () => confirmRequest(who, id, shown.shown)); };
    const reject = (id: string, who: Person = rep) => as(who, () => rejectRequest(who, id));
    const problem = (error: unknown) => (error instanceof McpRequestError ? error.problem : String(error));
    const requestsOf = (leadId: string) => q(`select * from "McpActionRequest" where "tenantId" = $1 and "recordIds" ? $2 order by "createdAt"`, [tenantId, leadId]);
    const messages = async (leadId: string) => (await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and "entityId" = $2 order by "createdAt", id`, [tenantId, leadId])).map((row) => row.body as string);
    const tasks = async (leadId: string) => (await q(`select title from "Task" where "tenantId" = $1 and "leadId" = $2 order by "createdAt"`, [tenantId, leadId])).map((row) => row.title).join();
    const worker = async (rounds = 3) => { for (let round = 0; round < rounds; round++) { await processAutomationEventBacklog({ tenantId }); await processDueAutomationJobs(200); } };
    const skipWaits = () => q(`update "AutomationQueue" set "runAt" = now() - interval '1 second' where "tenantId" = $1 and status = 'PENDING'`, [tenantId]);
    type Nodes = Record<string, Record<string, unknown>>;
    const automation = async (name: string, nodes: Nodes, edges: Array<[string, string, string?]>) => {
      await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
      const id = randomUUID();
      await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, true, 1, $6, now())`, [id, tenantId, name, { type: "LEAD_CREATED" },
        { nodes: [{ id: "t", data: { type: "trigger" } }, ...Object.entries(nodes).map(([key, data]) => ({ id: key, data }))], edges: edges.map(([source, target, label]) => ({ source, target, ...(label ? { label } : {}) })) }, admin.id]);
      return id;
    };
    const line = (name: string, nodes: Nodes) => automation(name, nodes, Object.keys(nodes).map((key, index, keys) => [index ? keys[index - 1] : "t", key]));
    const sms = (message: string, more: Record<string, unknown> = {}) => ({ type: "send_email", channel: "SMS", label: message, message, ...more }), task = (title: string) => ({ type: "create_task", title }), wait = { type: "delay", duration: 1, unit: "minutes" };
    const steps = async (automationId: string, leadId: string) => (await q(`select status, error, "executionLog" from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt" limit 1`, [automationId, leadId]))[0];

    await part("branches that meet", async () => {
      const edges: Array<[string, string]> = [["t", "a"], ["t", "b"], ["a", "n"], ["b", "n"], ["n", "z"]];
      const id = await automation("Meet", { a: sms("A"), b: task("B"), n: sms("N"), z: task("Z") }, edges);
      const mine = await typeIn();
      await worker();
      const leadId = await create();
      check((await tasks(leadId)) === "B,Z" && (await messages(leadId)).length === 0, `tasks on both branches are made at once and once: ${await tasks(leadId)}`);
      const asked = await requestsOf(leadId);
      check(asked.length === 1 && asked[0].payload.items.length === 2, "both messages are in one request");
      await confirm(asked[0].id);
      await Promise.all([worker(), worker(), worker()]);
      // Three workers at once: which of the two is a moment earlier isn't fixed.
      check((await messages(leadId)).sort().join() === "A,N" && (await messages(mine)).join() === "A,N" && (await tasks(leadId)) === (await tasks(mine)), `confirmed: as after a person's change, each once: ${await messages(leadId)} / ${await tasks(leadId)}`);
      const run = await steps(id, leadId);
      check(run.status === "COMPLETED" && run.executionLog.steps.filter((step: any) => step.result === "A person confirmed it").length === 2, `the history says so: ${run.status}`);
    });

    await part("later messages of the run", async () => {
      const id = await line("Series", { a: sms("First"), b: task("At once"), c: wait, d: sms("Second"), e: task("Later") });
      const [yes, no, slow, expired] = [await create(), await create(), await create(), await create()];
      for (const leadId of [yes, no, slow, expired]) check((await tasks(leadId)) === "At once", "the task after the message is made at once");
      check(/Second/.test(JSON.stringify((await open((await requestsOf(yes))[0].id)).view?.contacts)), "the window names the later message");
      await confirm((await requestsOf(yes))[0].id);
      await reject((await requestsOf(no))[0].id);
      await q(`update "McpActionRequest" set "expiresAt" = now() - interval '1 second' where id = $1`, [(await requestsOf(expired))[0].id]);
      await runMcpUpkeep();
      await worker();
      await skipWaits();
      await worker();
      check((await messages(yes)).join() === "First,Second" && (await requestsOf(yes)).length === 1, `after a confirm the later one goes out without another question: ${await messages(yes)}`);
      for (const leadId of [no, expired]) check((await messages(leadId)).length === 0 && (await requestsOf(leadId)).length === 1 && (await tasks(leadId)) === "At once,Later", `after a reject or expiry it is declined, and the rest still runs: ${await tasks(leadId)}`);
      const run = await steps(id, no);
      check(run.executionLog.steps.some((step: any) => step.node === "a" && step.status === "DECLINED"), "the history says declined");
      const joined = (await requestsOf(slow))[0];
      check(joined.payload.items.length === 2 && (await requestsOf(slow)).length === 1 && (await tasks(slow)) === "At once,Later", "undecided: it joins the same request, and the rest runs");
      await confirm(joined.id);
      await worker();
      check((await messages(slow)).join() === "First,Second", `and both go out on confirm: ${await messages(slow)}`);
    });

    await part("steps that need the result", async () => {
      const email = { type: "send_email", channel: "EMAIL", label: "Email", subject: "Hi", message: "Read me" };
      await automation("Opened?", { a: email, w: { type: "wait_for_engagement", sendNodeId: "a", timeoutDuration: 2, timeoutUnit: "days" }, y: task("Opened"), n: task("Not opened"), s: task("Beside") }, [["t", "a"], ["t", "s"], ["a", "w"], ["w", "y", "Engaged"], ["w", "n", "No engagement"]]);
      const [no, yes] = [await create({ email: "no@smoke.invalid" }), await create({ email: "yes@smoke.invalid" })];
      await worker();
      const queue = (leadId: string) => q(`select status, "runAt", "waitingNodeId" from "AutomationQueue" where "entityId" = $1 and "waitingNodeId" = 'w' order by "createdAt"`, [leadId]);
      check((await tasks(no)) === "Beside" && (await queue(no)).every((row) => row.status === "HELD") && (await queue(no)).length === 1, "a wait for an open of that message waits for the decision");
      check((await open((await requestsOf(no))[0].id)).view?.contacts?.length === 1, "and isn't shown as a message");
      await reject((await requestsOf(no))[0].id);
      await confirm((await requestsOf(yes))[0].id);
      await worker();
      check((await tasks(no)) === "Beside,Not opened", `rejected: the run goes on as not opened: ${await tasks(no)}`);
      const now = (await queue(yes)).find((row) => row.status === "PENDING");
      check((await messages(yes)).length === 1 && (await tasks(yes)) === "Beside" && now && new Date(now.runAt).getTime() > Date.now() + 47 * 3600_000, "confirmed: the email goes out and the two days start then");

      const botId = randomUUID();
      await q(`insert into "VoiceBot" (id, "tenantId", name, status, config, "createdBy") values ($1, $2, 'Asha', 'LIVE', '{}', $3)`, [botId, tenantId, admin.id]);
      await line("Bot", { a: { type: "call_with_voice_bot", botId, waitForOutcome: true, label: "Call" }, b: task("After the call"), c: sms("After the call") });
      const called = await create();
      check((await tasks(called)) === "", "a bot step that waits for its outcome holds what comes after it");
      await reject((await requestsOf(called))[0].id);
      await worker();
      check((await tasks(called)) === "After the call" && (await messages(called)).length === 0 && (await requestsOf(called)).length === 1 && (await q(`select 1 from "VoiceBotCall" where "leadId" = $1`, [called])).length === 0, `rejected: it goes on as not called, and its later message is declined too: ${await tasks(called)}`);
      await line("Bot, no wait", { a: { type: "call_with_voice_bot", botId, label: "Call" }, b: task("Beside the call") });
      const beside = await create();
      check((await tasks(beside)) === "Beside the call" && (await q(`select 1 from "VoiceBotCall" where "leadId" = $1`, [beside])).length === 0, "one that doesn't wait for it stops nothing");
      await confirm((await requestsOf(beside))[0].id);
      await worker();
      check((await tasks(beside)) === "Beside the call" && (await q(`select 1 from "VoiceBotCall" where "leadId" = $1`, [beside])).length === 1, "and the call is queued once on confirm");
    });

    await part("decided while the run is still on", async () => {
      const id = await line("Hook", { a: sms("Before the hook"), b: { type: "webhook", url: "https://hook.smoke.example/x", method: "POST" }, c: task("After the hook") });
      let decided = "";
      dns.lookup = async (host: string, options?: unknown) => {
        if (!String(host).endsWith(".smoke.example")) return realLookup(host, options);
        // While the address is asked: the run's row is in the database, and the person decides.
        if (!decided) { const [asked] = await q(`select id from "McpActionRequest" where "tenantId" = $1 and "state" = 'WAITING' order by "createdAt" desc limit 1`, [tenantId]); decided = asked.id; await reject(asked.id); }
        throw new Error("ENOTFOUND");
      };
      const leadId = await create();
      dns.lookup = realLookup;
      const run = await steps(id, leadId);
      check(!!decided && run.status === "FAILED" && run.executionLog.steps.find((step: any) => step.node === "a").status === "DECLINED", `the decision stays in the history: ${JSON.stringify(run.executionLog.steps.map((step: any) => [step.node, step.status]))}`);
    });

    await part("a later step that fails", async () => {
      const id = await line("Breaks", { a: sms("Never asked"), b: { type: "retired_step" } });
      const leadId = await create(), run = await steps(id, leadId);
      check(run.status === "FAILED" && (await requestsOf(leadId)).length === 0 && run.executionLog.steps.find((step: any) => step.node === "a").status === "SKIPPED", "the run is undone with its question, and the history doesn't say that it waits");
      check((await q(`select 1 from "AutomationQueue" where "entityId" = $1`, [leadId])).length === 0, "nothing is left behind");
    });

    await part("who can't open the lead", async () => {
      await line("Assign, then write", { a: { type: "assign_owner", ownerId: other.id }, b: sms("Hello from us"), c: task("Call them") });
      const before = (await q(`select count(*)::int as n from "Notification" where "userId" = any($1) and data ->> 'event' = 'MCP_REQUEST'`, [[admin.id, second.id]]))[0].n;
      const count = await as(admin, () => countWaitingRequests(admin));
      const leadId = await create(), [asked] = await requestsOf(leadId);
      check(!!(await open(asked.id)).blocked && (await messages(leadId)).length === 0, "the person can't open the lead any more, so they can't confirm");
      check((await waiting(admin)).some((entry) => entry.id === asked.id) && (await waiting(second)).some((entry) => entry.id === asked.id) && (await as(admin, () => countWaitingRequests(admin))) === count + 1, "the admins have it in their list and count");
      check(!(await waiting(other)).length, "nobody else has");
      await as(other, () => openRequest(other, asked.id)).then(() => check(false, "opened by a colleague"), (error) => check(problem(error) === "NOT_FOUND", "a colleague can't open it"));
      const told = (await q(`select count(*)::int as n from "Notification" where "userId" = any($1) and data ->> 'event' = 'MCP_REQUEST'`, [[admin.id, second.id]]))[0].n - before;
      check(told === 2, `each admin is told once: ${told}`);
      const views = [await open(asked.id, admin), await open(asked.id, second)];
      check(!views[0].blocked && /Hello from us/.test(JSON.stringify(views[0].view)), "an admin sees what it is");
      const answers = await Promise.allSettled([as(admin, () => confirmRequest(admin, asked.id, views[0].shown)), as(second, () => confirmRequest(second, asked.id, views[1].shown)), reject(asked.id)]);
      check(answers.filter((entry) => entry.status === "fulfilled").length === 1, "three people at once: one decision");
      await worker();
      const [done] = await requestsOf(leadId);
      check((await messages(leadId)).length === (done.state === "DONE" ? 1 : 0), `and the message follows it: ${done.state}`);
      // Access lost after the request was made.
      await line("Just write", { a: sms("Later lost") });
      const lost = await create(), [request] = await requestsOf(lost);
      check(!(await waiting(admin)).some((entry) => entry.id === request.id), "the admins don't get what the person can decide");
      await q(`update "Lead" set "ownerId" = $2 where id = $1`, [lost, other.id]);
      await q(`update "McpActionRequest" set "expiresAt" = now() + interval '1 hour' where id = $1`, [request.id]);
      await runMcpUpkeep();
      const [moved] = await requestsOf(lost);
      check((await waiting(admin)).some((entry) => entry.id === request.id) && new Date(moved.expiresAt).getTime() > Date.now() + 23 * 3600_000, "lost later: the next round gives it to the admins, with a day to decide");
      await confirm(request.id, second);
      await worker();
      check((await messages(lost)).length === 1 && (await as(second, () => listRequests(second, "DECIDED"))).requests.some((entry) => entry.id === request.id), "who decided has it under Earlier");
    });

    await part("a field hidden from the reader", async () => {
      const template = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No company', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { company: "hidden" } } })]);
      await line("Company", { a: sms("For {{lead.company}} only", { fallbackChannel: "EMAIL", fallbackMessage: "By email instead", fallbackTo: "second@smoke.invalid" }) });
      const seen = await create({ company: "Topsecret Ltd" }), fallback = JSON.stringify((await open((await requestsOf(seen))[0].id)).view);
      check(/For Topsecret Ltd only/.test(fallback) && /By email instead/.test(fallback) && /second@smoke.invalid/.test(fallback), `the window shows the message and its second channel: ${fallback}`);
      await reject((await requestsOf(seen))[0].id);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [rep.id, template]);
      const leadId = await create(), [asked] = await requestsOf(leadId);
      await q(`update "Lead" set company = 'Topsecret Ltd' where id = $1`, [leadId]);
      await q(`update "AutomationQueue" set record = jsonb_set(record, '{company}', '"Topsecret Ltd"') where "entityId" = $1`, [leadId]);
      const mine = await open(asked.id);
      check(!JSON.stringify(mine).includes("Topsecret") && /left out/.test(JSON.stringify(mine.view)) && !!mine.blocked, `a hidden field: its text is left out and it can't be confirmed: ${JSON.stringify(mine.view?.contacts)}`);
      await as(rep, () => confirmRequest(rep, asked.id, mine.shown)).then(() => check(false, "the hidden text was confirmed"), (error) => check(problem(error) === "BLOCKED", "also not by asking the address directly"));
      const theirs = await open(asked.id, admin);
      check(/Topsecret/.test(JSON.stringify(theirs.view)) && !theirs.blocked, "an admin who may see it reads and decides it");
      await confirm(asked.id, admin);
      await worker();
      check((await messages(leadId)).join() === "For Topsecret Ltd only", "and it goes out");
      const again = await create(), [left] = await requestsOf(again);
      await reject(left.id);
      check((await requestsOf(again))[0].state === "REJECTED", "the person may still reject it");
      // The same for the blanks of a WhatsApp template.
      const [connection, whatsapp] = [randomUUID(), randomUUID()];
      await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, "accountId", name, status) values ($1, $2, 'META', $3, 'Example', 'ACTIVE')`, [connection, tenantId, `waba-${whatsapp.slice(0, 8)}`]);
      await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", source, name, language, category, status, components, variables) values ($1, $2, $3, 'SYNCED', 'visit', 'en', 'UTILITY', 'APPROVED', $4, '{}')`, [whatsapp, tenantId, connection, JSON.stringify([{ type: "BODY", text: "About {{1}}" }])]);
      await line("WhatsApp", { a: { type: "send_whatsapp_template", templateId: whatsapp, label: "WhatsApp", variables: { "body.1": { source: "lead.company" } } } });
      const chat = await create(), [about] = await requestsOf(chat);
      check(!!(await open(about.id)).blocked && !(await open(about.id, admin)).blocked, "a blank filled from a hidden field counts as well");
      await reject(about.id);
      await q(`update "User" set "permissionTemplateId" = null where id = $1`, [rep.id]);
    });

    await part("a lead an AI app and a person touched", async () => {
      await q(`update "AutomationV2" set "isActive" = false where "tenantId" = $1`, [tenantId]);
      const listId = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, 'Nurture', 'STATIC', true, $3, now())`, [listId, tenantId, admin.id]);
      const journey: any = await as(admin, () => createJourneyForTenant(boss, { name: "Nurture", targetModule: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: listId }, continuousEnrollment: true }));
      await q(`update "AutomationV2" set workflow = $2 where id = $1`, [journey.automationId, JSON.stringify({ config: {}, nodes: [{ id: "t", data: { type: "trigger" } }, { id: "s", data: sms("From the journey", { to: "+919830099999" }) }], edges: [{ id: "1", source: "t", target: "s" }] })]);
      await as(admin, () => transitionJourneyStatus(boss, journey.id, "APPROVED"));
      await as(admin, () => transitionJourneyStatus(boss, journey.id, "ACTIVE"));
      const [theirs, touched, made, taken] = [await typeIn(), await typeIn(), await create(), await create()];
      for (const leadId of [theirs, touched]) check((await tool(pass, "add_note", { recordType: "LEAD", recordId: leadId, text: "x" })).ok && (await tool(pass, "log_activity", { typeId: make.of(tenantId).activityType, leadId, notes: "x" })).ok, "an AI app logs something on a person's lead");
      for (const leadId of [theirs, taken]) await as(rep, () => updateLeadForTenant(person, leadId, { status: "CONTACTED" }));
      for (const leadId of [theirs, touched, made, taken]) await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values (gen_random_uuid(), $1, $2, $3, $4, now())`, [tenantId, listId, leadId, admin.id]);
      await processDueJourneyEnrollmentRefresh();
      await worker();
      const sent = async (leadId: string) => (await messages(leadId)).length;
      check((await sent(theirs)) === 1 && (await sent(taken)) === 1, `a person's later change makes the lead theirs: ${await sent(theirs)}, ${await sent(taken)}`);
      check((await sent(touched)) === 0 && (await sent(made)) === 0, "without one, the journey waits for a person");
      await as(admin, () => transitionJourneyStatus(boss, journey.id, "PAUSED"));

      // A workspace that never had an AI app pays nothing, and a batch is one look at the day.
      const { aiOriginsAround } = await import("../src/lib/server/ai-origin") as any;
      const asked: string[] = [], real = pool.query.bind(pool);
      (pool as any).query = (...args: any[]) => { asked.push(String(typeof args[0] === "string" ? args[0] : args[0]?.text)); return (real as any)(...args); };
      const ofTheDay = () => asked.filter((sql) => /AuditLog/.test(sql)).length;
      const origins = await aiOriginsAround(tenantId, "LEAD", [theirs, touched, made, taken]);
      const looks = ofTheDay();
      await aiOriginsAround(quiet, "LEAD", [theirs, touched]);
      (pool as any).query = real;
      check(looks === 1 && origins.size === 2 && ofTheDay() === 1, `one query for a batch, none where no AI app was ever used: ${looks}, ${ofTheDay()}`);
    });

    const bot = randomUUID();
    await q(`insert into "VoiceBot" (id, "tenantId", name, status, config, "createdBy") values ($1, $2, 'Meera', 'LIVE', '{}', $3)`, [bot, tenantId, admin.id]);
    const botCalls = async (leadId: string) => (await q(`select id, "automationQueueId" from "VoiceBotCall" where "leadId" = $1`, [leadId])).length;
    /** Publishes other steps under the same automation. */
    const republish = async (id: string, change: (nodes: any[]) => any[]) => { const [row] = await q(`select workflow from "AutomationV2" where id = $1`, [id]); await q(`update "AutomationV2" set workflow = $2 where id = $1`, [id, { ...row.workflow, nodes: change(row.workflow.nodes) }]); };

    await part("confirmed steps and the runs an automation may have", async () => {
      const id = await line("Three on a change", { a: sms("One"), b: sms("Two"), c: sms("Three") });
      await q(`update "AutomationV2" set trigger = '{"type":"LEAD_UPDATED"}' where id = $1`, [id]);
      const leadId = await typeIn();
      for (const company of ["A", "B", "C"]) {
        check((await tool(pass, "update_lead", { leadId, company })).ok, "an AI app changes the lead");
        for (const entry of (await requestsOf(leadId)).filter((row) => row.state === "WAITING")) await confirm(entry.id);
        await worker();
      }
      check((await messages(leadId)).length === 9, `three confirmed changes: ${(await messages(leadId)).length}`);
      for (const company of ["D", "E"]) await as(rep, () => updateLeadForTenant(person, leadId, { company }));
      check((await messages(leadId)).length === 15, `a person's changes after them still send: ${(await messages(leadId)).length}`);
      const { listAutomationsForTenant, listAutomationExecutionsForTenant } = await import("../src/lib/repositories/automations-postgres");
      const { getAutomationPerformanceReportForTenant } = await import("../src/lib/server/inbuilt-reports");
      const shown = (await as(admin, () => listAutomationsForTenant(boss))).find((entry: any) => entry.id === id) as any, report = await as(admin, () => getAutomationPerformanceReportForTenant(boss)) as any;
      const line5 = report.rows.find((row: any) => row.automationId === id);
      check(shown._count.executions === 5 && line5.totalRuns === 5, `the list and the report count five runs: ${shown._count.executions}, ${line5.totalRuns}`);
      check((await as(admin, () => listAutomationExecutionsForTenant(boss, id))).length === 14, "the history has every step that was done");
    });

    await part("published again before the confirm", async () => {
      const call = (waitForOutcome: boolean) => ({ type: "call_with_voice_bot", botId: bot, waitForOutcome, label: "Call" });
      const set = (waitForOutcome: boolean) => (nodes: any[]) => nodes.map((node) => (node.id === "a" ? { ...node, data: call(waitForOutcome) } : node));
      const finish = async () => { await worker(); await q(`update "AutomationQueue" set "runAt" = now(), record = record || '{"voiceBotCall":{"outcome":"interested","status":"COMPLETED"}}' where "tenantId" = $1 and status = 'PENDING'`, [tenantId]); await worker(); };
      for (const [before, after] of [[false, true], [true, false], [true, true]]) for (const answer of ["confirm", "reject"]) {
        const id = await line(`Call ${before} ${after}`, { a: call(before!), b: task("After") });
        const leadId = await create();
        await republish(id, set(after!));
        const [asked] = await requestsOf(leadId);
        await (answer === "confirm" ? confirm(asked.id) : reject(asked.id));
        await finish();
        check((await tasks(leadId)) === "After" && (await botCalls(leadId)) === (answer === "confirm" ? 1 : 0), `waits ${before} → ${after}, ${answer}: the rest runs once: "${await tasks(leadId)}", calls ${await botCalls(leadId)}`);
      }
      // A step that isn't there any more, or is something else now.
      for (const [name, change] of [["taken out", (nodes: any[]) => nodes.filter((node) => node.id !== "a")], ["another step", (nodes: any[]) => nodes.map((node) => (node.id === "a" ? { ...node, data: task("Instead") } : node))]] as const) {
        const id = await line(`Gone ${name}`, { a: sms("Was here"), b: task("Beside") });
        const leadId = await create(), [asked] = await requestsOf(leadId);
        await republish(id, change);
        const opened = await open(asked.id);
        check(opened.blocked === "This step was taken out of the automation. Nothing will be sent." && !/new stage/.test(JSON.stringify(opened.view)), `${name}: the window says so: ${opened.blocked}`);
        await as(rep, () => confirmRequest(rep, asked.id, opened.shown)).then(() => check(false, "confirmed"), (error) => check(problem(error) === "BLOCKED", "and it can only be rejected"));
        await reject(asked.id);
        await worker();
        check((await tasks(leadId)) === "Beside" && !(await messages(leadId)).length, "nothing comes of it");
      }
      const id = await line("One of two", { a: sms("Taken out"), b: sms("Stays") });
      const leadId = await create(), [asked] = await requestsOf(leadId);
      await republish(id, (nodes) => nodes.map((node) => (node.id === "a" ? { ...node, data: task("Instead") } : node)));
      check(/taken out/.test(JSON.stringify((await open(asked.id)).view?.warnings)) && !(await open(asked.id)).blocked, "one of two: said, and the other can be confirmed");
      await confirm(asked.id);
      await worker();
      check((await messages(leadId)).join() === "Stays" && (await tasks(leadId)) === "", `only what was shown is done: ${await messages(leadId)} / ${await tasks(leadId)}`);
    });

    await part("what the window named", async () => {
      const deep = await line("Deep", { a: sms("D1") });
      const inner = await line("Inner", { a: sms("I1"), b: { type: "run_automation", targetAutomationId: deep, label: "Run Deep" } });
      const outer = await line("Outer", { a: sms("O1"), w: wait, b: { type: "run_automation", targetAutomationId: inner, label: "Run Inner" }, c: sms("O2") });
      const live = () => q(`update "AutomationV2" set "isActive" = true where id = any($1)`, [[deep, inner]]);
      for (const id of [deep, inner]) await q(`update "AutomationV2" set trigger = '{"type":"NEVER"}' where id = $1`, [id]);
      await live();
      const leadId = await create(), other2 = await create();
      const later = (await open((await requestsOf(leadId))[0].id)).view?.contacts?.[0]?.then ?? [];
      check(["I1", "D1", "O2"].every((name) => later.some((entry) => entry.startsWith(name))) && later.some((entry) => /Inner/.test(entry)), `the window names the steps of the automations it starts: ${later.join("; ")}`);
      for (const id of [leadId, other2]) await confirm((await requestsOf(id))[0].id);
      await worker();
      // Somebody adds a message afterwards: nobody was asked about that one.
      const [row] = await q(`select workflow from "AutomationV2" where id = $1`, [deep]);
      await q(`update "AutomationV2" set workflow = $2 where id = $1`, [deep, { nodes: [...row.workflow.nodes, { id: "new", data: sms("D2, added later") }], edges: [...row.workflow.edges, { source: "a", target: "new" }] }]);
      await skipWaits();
      await worker();
      check((await messages(leadId)).sort().join() === "I1,D1,O1,O2".split(",").sort().join(), `what was named goes out: ${await messages(leadId)}`);
      const asks = await requestsOf(leadId);
      check(asks.length === 2 && asks[1].state === "WAITING" && asks[1].payload.items.length === 1, "what wasn't is asked for again");
      await confirm(asks[1].id);
      await reject((await requestsOf(other2))[1].id);
      await worker();
      check((await messages(leadId)).filter((body) => /added later/.test(body)).length === 1 && (await messages(other2)).length === 4, "and follows its own decision");

      // The same after a bot call whose outcome the run waits for: the confirm isn't one for everything after it.
      const second2 = await line("Bot, then", { a: { type: "call_with_voice_bot", botId: bot, waitForOutcome: true, label: "Call" }, b: sms("Named") });
      const called = await create();
      await confirm((await requestsOf(called))[0].id);
      await worker();
      const [flow] = await q(`select workflow from "AutomationV2" where id = $1`, [second2]);
      await q(`update "AutomationV2" set workflow = $2 where id = $1`, [second2, { nodes: [...flow.workflow.nodes, { id: "new", data: sms("Not named") }], edges: [...flow.workflow.edges, { source: "b", target: "new" }] }]);
      await skipWaits();
      await worker();
      check((await messages(called)).join() === "Named" && (await requestsOf(called)).length === 2, `after a bot call: ${await messages(called)}`);
      // Two automations that start each other don't keep the window busy.
      const ping = await line("Ping", { a: sms("Ping"), b: { type: "run_automation", targetAutomationId: outer, label: "Run Outer" } });
      await q(`update "AutomationV2" set workflow = jsonb_set(workflow, '{nodes,3,data,targetAutomationId}', to_jsonb($2::text)), "isActive" = true, trigger = '{"type":"NEVER"}' where id = $1`, [outer, ping]);
      const round = await create();
      check(!!(await open((await requestsOf(round))[0].id)).view?.contacts?.length, "a circle ends");
      for (const entry of await waiting()) await reject(entry.id);
    });

    await part("nobody may read it", async () => {
      await line("For nobody", { a: sms("About {{lead.company}}") });
      const template = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Nobody sees the company', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { company: "hidden" } } })]);
      await q(`update "User" set "permissionTemplateId" = $2 where id = any($1)`, [[rep.id, admin.id, second.id], template]);
      const leadId = await create({ company: undefined }), [asked] = await requestsOf(leadId);
      await q(`update "AutomationQueue" set record = jsonb_set(record, '{company}', '"Topsecret Ltd"') where "entityId" = $1`, [leadId]);
      check(!!(await open(asked.id, admin)).blocked, "no admin may read it either");
      const told = async () => q(`select title, message from "Notification" where "tenantId" = $1 and title like '%wasn''t sent%'`, [tenantId]);
      await runMcpUpkeep();
      check((await told()).length === 0, "nothing is said while it waits");
      await q(`update "McpActionRequest" set "expiresAt" = now() - interval '1 second' where id = $1`, [asked.id]);
      await runMcpUpkeep();
      await runMcpUpkeep();
      const notes = await told();
      check(notes.length === 2 && !/Topsecret|company/i.test(JSON.stringify(notes)) && !notes.some((note) => note.message.includes("New ")), `it ran out: each admin hears it once, without the value: ${JSON.stringify(notes[0])}`);
      check((await messages(leadId)).length === 0 && (await requestsOf(leadId))[0].state === "EXPIRED", "and nothing went out");
      await q(`update "User" set "permissionTemplateId" = null where id = any($1)`, [[rep.id, admin.id, second.id]]);
      // One that somebody could have decided says nothing.
      const plain = await create(), [open1] = await requestsOf(plain);
      await q(`update "Lead" set "ownerId" = $2 where id = $1`, [plain, other.id]);
      await runMcpUpkeep();
      await q(`update "McpActionRequest" set "expiresAt" = now() - interval '1 second' where id = $1`, [open1.id]);
      await runMcpUpkeep();
      check((await told()).length === 2, "one the admins could decide isn't reported");
    });

    await part("what a task tells others", async () => {
      await line("Task only", { a: task("With a mark") });
      await q(`insert into "WebhookSubscription" (id, "tenantId", url, events, "updatedAt") values ($1, $2, 'https://hook.smoke.example/x', '["TASK_UPDATED"]', now())`, [randomUUID(), tenantId]);
      const leadId = await create(), [row] = await q(`select id, metadata from "Task" where "leadId" = $1`, [leadId]);
      check(!!row.metadata.aiOrigin && !("connectionId" in row.metadata.aiOrigin) && !("run" in row.metadata.aiOrigin), "the mark on a task holds no connection");
      const { updateTaskForTenant } = await import("../src/lib/repositories/tasks-postgres");
      await as(rep, () => updateTaskForTenant(person, row.id, { title: "By hand" }));
      const out = await q(`select payload::text as payload from "WebhookOutbox" where "tenantId" = $1`, [tenantId]);
      check(out.length > 0 && !out.some((entry) => /aiOrigin/.test(entry.payload)), `and it isn't told to other systems: ${out.length}`);
    });

    if (failed.length) console.error(`${failed.length} checks failed:\n- ${failed.map((label) => label.slice(0, 260)).join("\n- ")}`);
    console.log(`mcp-contact-decide-smoke: ${checks} checks passed`);
  } finally {
    dns.lookup = realLookup;
    // Children before parents, without a hand-kept list: again over every workspace table until nothing is left.
    const tables = (await q(`select c.table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
    let gone = false;
    for (let round = 0; round < 6 && !gone; round++) {
      for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [make.tenants]).catch(() => undefined);
      gone = await q(`delete from "Tenant" where id = any($1::text[])`, [make.tenants]).then(() => true, () => false);
    }
    if (!gone) console.error("clean-up: the temporary workspaces were not fully removed");
  }
  if (failed.length) process.exit(1);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
