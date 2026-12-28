/**
 * Local-only real-database check of the morning brief for AI apps and agents (28 Dec 2026,
 * docs/crm/modules/mcp.md): the numbers are of the records the account may see, and the finished brief only
 * reaches the account's own person, as plain text in the CRM. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-brief-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { createAgent } from "../src/lib/server/mcp/agents";
import { getMyDay } from "../src/lib/server/my-day";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { loadFirstResponses } from "../src/lib/server/reports/first-response";
import { getActingUserById } from "../src/lib/server/acting-user";
import { workspaceDay, addDays, startOfWorkspaceDay } from "../src/lib/server/reports/period";
import { refreshTarget } from "../src/lib/server/targets/refresh";
import { createTarget, setNumbers } from "../src/lib/server/targets/store";
import { appBaseUrlString } from "../src/lib/app-url";
import { periodStart } from "../src/lib/targets";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const PHONE = "+919833344477";
const EMAIL = "asha.brief@smoke.invalid";
const TOOLS = ["get_brief_numbers", "leave_brief"];

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const [tenantId, other] = [await make.workspace("MCP smoke brief"), await make.workspace("MCP smoke brief other")];
    for (const tenant of [tenantId, other]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'OPPORTUNITIES', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenant]);
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const colleague = await make.person(tenantId, "colleague", { recordAccess: "OWN" });
    const manager = await make.person(tenantId, "manager", { recordAccess: "TEAM" });
    const narrow = await make.person(tenantId, "narrow", { recordAccess: "OWN", modules: { opportunities: "none", tasks: "none" } });
    const partner = await make.person(tenantId, "partner", { recordAccess: "OWN", isPartnerRole: true });
    const [team, otherTeam, awayTeam] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, tenant, name] of [[team, tenantId, "Team North"], [otherTeam, tenantId, "Team Zorbsouth"], [awayTeam, other, "Team Zorbaway"]]) await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, $3, now())`, [id, tenant, name]);
    await q(`update "User" set "teamId" = $2 where id = any($1)`, [[rep.id, manager.id], team]);
    await q(`update "User" set "teamId" = $2 where id = $1`, [colleague.id, otherTeam]);
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { status: "hidden", company: "hidden" }, opportunity: { expectedCloseDate: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [narrow.id, template]);

    const timeZone = (await q(`select "defaultTimezone" as zone from "Tenant" where id = $1`, [tenantId]).catch(() => ({ rows: [] as any[] }))).rows[0]?.zone ?? "Asia/Kolkata";
    const today = workspaceDay(new Date(), timeZone);
    const noon = (day: string) => startOfWorkspaceDay(day, timeZone, 12);
    const [yesterday, before] = [addDays(today, -1), addDays(today, -2)];
    // The rep: two new leads (one answered yesterday), an old one, an opportunity that closes in three days, one past its date.
    const asha = await make.lead(rep, "Asha Brief", PHONE, EMAIL, { createdAt: noon(yesterday), status: "NEW", company: "Zorbcompany" });
    const bina = await make.lead(rep, "Bina Brief", null, null, { createdAt: noon(before), status: "NEW" });
    await q(`update "ActivityType" set "systemKey" = 'CALL', name = 'Phone Call' where id = $1`, [make.of(tenantId).activityType]);
    const call = await make.activity(rep, bina, "Spoke");
    await q(`update "Activity" set "createdAt" = $2 where id = $1`, [call, noon(yesterday)]);
    const theirs = await make.lead(colleague, "Zorbcolleague", PHONE, EMAIL, { createdAt: noon(yesterday), status: "NEW" });
    await make.lead(stranger, "Zorbelsewhere", PHONE, EMAIL, { createdAt: noon(yesterday), status: "NEW" });
    const soon = await make.opportunity(rep, bina, "Closes soon");
    const late = await make.opportunity(rep, bina, "Past its date");
    const won = await make.opportunity(rep, bina, "Won yesterday", { stage: 1 });
    const foreign = await make.opportunity(colleague, theirs, "Zorbdeal");
    await q(`update "Opportunity" set "expectedCloseDate" = $2 where id = any($1)`, [[soon, foreign], noon(addDays(today, 3))]);
    await q(`update "Opportunity" set "expectedCloseDate" = $2, "createdAt" = $3 where id = $1`, [late, noon(addDays(today, -4)), noon(addDays(today, -20))]);
    await q(`update "StageDefinition" set "isWon" = true where "tenantId" = $1 and "isClosed"`, [tenantId]);
    await q(`update "Opportunity" set "closedAt" = $2 where id = $1`, [won, noon(yesterday)]);
    await make.task(rep, "Call Asha back", asha, new Date(Date.now() - 86_400_000));
    await make.task(rep, "Send the fee list", bina, new Date(startOfWorkspaceDay(addDays(today, 1), timeZone).getTime() - 1_000));
    const done = await make.task(rep, "Finished", bina, null);
    await q(`update "Task" set status = 'COMPLETED', "completedAt" = $2 where id = $1`, [done, noon(yesterday)]);
    for (let index = 0; index < 3; index += 1) await make.task(colleague, `Zorbtask ${index}`, theirs, new Date(Date.now() - 86_400_000));

    // Nobody made a call count of a hundred. On the first day of a month nobody is behind yet.
    const month = periodStart(today, "MONTH");
    const adminUser = (await as(admin, () => getActingUserById(admin.id))) as any;
    await as(admin, async () => {
      const made = await createTarget(adminUser, { name: "Many calls", weekly: false, monthly: true, startsOn: month, definition: { kind: "READY", metric: "CALLS_MADE" } });
      await setNumbers(adminUser, made.id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: month, amount: 100 }]);
      await refreshTarget(tenantId, made.id);
    });
    const isFirstDay = today === month;

    await make.open(admin, [admin, rep, colleague, manager, narrow, partner], "CHANGE", { changesEnabled: true });
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true });
    const pass = Object.fromEntries(await Promise.all(Object.entries({ admin, rep, manager, narrow, stranger }).map(async ([name, who]) => [name, (await connect(who)).pass]))) as Record<string, string>;
    const works = async (key: string, name: string, args: Record<string, unknown> = {}) => {
      const answer = await tool(key, name, args);
      check(answer.ok, `${name} works: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.data;
    };
    const refuses = async (key: string, name: string, args: Record<string, unknown>, words: RegExp, label: string) => {
      const answer = await tool(key, name, args);
      check(!answer.ok && words.test(answer.text), `${label}: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.text;
    };
    const notes = async (who: Person) => (await q(`select title, message, data from "Notification" where "userId" = $1 and data ->> 'event' = 'MCP_BRIEF' order by "createdAt"`, [who.id])).rows;

    // --- The numbers of one person ---
    const own = await works(pass.rep, "get_brief_numbers");
    check(own.today === today && own.lastWorkingDay.day === yesterday && own.lastWorkingDay.comparedWith === before, `the workspace's days: ${JSON.stringify(own.lastWorkingDay)}`);
    check(own.overdueTasks.total === 1 && own.tasksDueToday.total === 1 && own.overdueTasks.first[0].url.startsWith(appBaseUrlString()), `tasks: ${JSON.stringify(own.overdueTasks)}`);
    const day = await as(rep, async () => getMyDay(await getActingUserById(rep.id) as any));
    check(day.overdue?.meta.total === own.overdueTasks.total && day.today?.meta.total === own.tasksDueToday.total, "the same numbers as My day");
    check(own.newLeadsNotContacted.total === 1 && own.newLeadsNotContacted.first[0].id === asha, `the new lead nobody called: ${JSON.stringify(own.newLeadsNotContacted)}`);
    check(own.opportunitiesClosingSoon.total === 1 && own.opportunitiesClosingSoon.first[0].id === soon && own.opportunitiesPastClosingDate.first[0].id === late && own.opportunitiesWithoutActivity.first.map((row: any) => row.id).join() === late, "opportunities by closing date and without activity");
    const results = own.lastWorkingDay;
    check(results.leadsAdded.count === 1 && results.leadsAdded.dayBefore === 1 && results.activitiesLogged.count === 1 && results.tasksCompleted.count === 1 && results.tasksCompleted.dayBefore === 0 && results.opportunitiesWon.count === 1, `the last working day: ${JSON.stringify(results)}`);
    check(!/Zorb|98333|smoke\.invalid/.test(JSON.stringify(own)), "nothing of a colleague, another workspace or a contact");
    const wide = await works(pass.rep, "get_brief_numbers", { whose: "all" });
    check(wide.overdueTasks.total === 1 && !/Zorb/.test(JSON.stringify(wide)), "all is only what this account sees");

    const behindIn = (answer: any): string[] => (answer.targetsBehind.first ?? []).flatMap((target: any) => (target.people ?? []).map((person: any) => person.name));
    check(isFirstDay ? own.targetsBehind.total === 0 : behindIn(own).join() === "Smoke rep", `behind on a target: ${JSON.stringify(own.targetsBehind)}`);
    check(!JSON.stringify(wide.targetsBehind).includes("colleague"), "a colleague's target isn't shown");

    check(/don't add/.test(own.howToRead), "tasks due earlier today are in both totals, and it says so");

    // --- Others ---
    const everyone = await works(pass.admin, "get_brief_numbers", { whose: "all" });
    check(everyone.overdueTasks.total === 4 && everyone.overdueTasks.mostOverdue[0].person === "Smoke colleague" && everyone.overdueTasks.mostOverdue[0].overdue === 3 && !/Zorbelsewhere|Zorbaway/.test(JSON.stringify(everyone)), `an admin sees everybody's, and who has most: ${JSON.stringify(everyone.overdueTasks)}`);
    const north = await works(pass.manager, "get_brief_numbers", { teamId: team });
    check(north.overdueTasks.total === 1 && north.newLeadsNotContacted.total === 1 && /Team North/.test(north.about) && !/Zorb/.test(JSON.stringify(north)), "a manager sees their team");
    check(isFirstDay || (behindIn(everyone).includes("Smoke colleague") && behindIn(north).sort().join() === "Smoke manager,Smoke rep"), `targets by team and for everybody: ${JSON.stringify([everyone.targetsBehind, north.targetsBehind])}`);
    const answers = await Promise.all([[pass.manager, otherTeam], [pass.rep, team], [pass.admin, awayTeam], [pass.admin, randomUUID()]].map(([key, teamId]) => refuses(key, "get_brief_numbers", { teamId }, /Not found/, "a team this account may not ask about")));
    check(new Set(answers).size === 1, "in the same words as a team that doesn't exist");
    const little = await works(pass.narrow, "get_brief_numbers", { whose: "all" });
    check(!little.overdueTasks && !little.opportunitiesClosingSoon && !little.newLeadsNotContacted && !little.lastWorkingDay.opportunitiesWon && little.notOpenToThisAccount.includes("tasksDueToday") && !/status|company|expectedClose/i.test(JSON.stringify(little)), `closed parts are left out: ${JSON.stringify(little)}`);
    await assert.rejects(() => connect(partner), "a partner can't connect"); checks++;

    // --- Leaving it ---
    const text = `Call Asha back first, on ${PHONE} or ${EMAIL}. One opportunity closes in three days.\n\nWell done: one enrolment yesterday. <b>Bold</b>`;
    const left = await works(pass.rep, "leave_brief", { text });
    const [note] = await notes(rep);
    check(left.left && /taken out/.test(left.note) && !/98333|smoke\.invalid|\n/.test(note.message) && note.message.includes("<b>Bold</b>") && note.title === "Morning brief from Claude", `plain text without contacts: ${JSON.stringify(note)}`);
    await refuses(pass.rep, "leave_brief", { text: "Look at https://elsewhere.invalid/login before you start" }, /other websites/, "another website");
    await refuses(pass.rep, "leave_brief", { text: "A brief for somebody else, please", userId: colleague.id }, /unknown input/, "somebody else");
    await Promise.all(Array.from({ length: 4 }, () => tool(pass.rep, "leave_brief", { text: "The same brief once more, please" })));
    check((await notes(rep)).length === 3, "three a day, also when sent at once");
    await refuses(pass.rep, "leave_brief", { text: "The same brief once more, please" }, /3 briefs today/, "a fourth");
    await q(`update "User" set preferences = '{"notifications":{"mutedCategories":["TASKS"]}}' where id = $1`, [admin.id]);
    await refuses(pass.admin, "leave_brief", { text: "A brief that won't arrive here" }, /switched off/, "a person who switched them off");
    check((await notes(colleague)).length === 0 && (await notes(manager)).length === 0 && (await notes(admin)).length === 0, "nobody else got anything");
    check(Number((await q(`select count(*)::int as count from "CommunicationOutbox" where "tenantId" = $1`, [tenantId])).rows[0].count) === 0, "nothing is sent");

    // --- Agents ---
    const agent = (name: string, more: Record<string, unknown>) => as(admin, () => createAgent(admin as any, { name, responsibleId: admin.id, confirmerId: null, records: "OWN", recordsOfId: colleague.id, templateId: null, tools: TOOLS, showContacts: false, limits: {}, ...more })) as Promise<any>;
    const desk = (await agent("Brief desk", {})).key;
    const numbers = await works(desk, "get_brief_numbers");
    check(numbers.for === "Smoke colleague" && numbers.overdueTasks.total === 3 && !/Asha|Bina|98333/.test(JSON.stringify(numbers)), "an agent gets the numbers of the person whose records it was given");
    check((await works(desk, "get_brief_numbers", { whose: "all" })).overdueTasks.total === 3, "and no more by asking for all");
    await refuses(desk, "get_brief_numbers", { teamId: team }, /Not found/, "an agent of one person asking for a team");
    await works(desk, "leave_brief", { text: `Start with your three overdue tasks. Number ${PHONE}` });
    const [fromAgent] = await notes(colleague);
    check(fromAgent.title === "Morning brief from Brief desk" && !/98333/.test(fromAgent.message) && (await notes(admin)).length === 0, "its brief goes to that person, not to who set it up");
    const prompts = (await rpc(desk, "prompts/list")).json.result.prompts as Array<{ name: string }>;
    check(prompts.some((prompt) => prompt.name === "morning_brief"), "the guided prompt is offered to it");
    const broad = (await agent("Broad desk", { records: "TEAM", recordsOfId: rep.id })).key;
    await refuses(broad, "leave_brief", { text: "Your colleagues have many overdue tasks" }, /can read more than/, "an agent that sees more than the person");
    const hides = (await agent("Open desk", { recordsOfId: narrow.id })).key;
    await refuses(hides, "leave_brief", { text: "Zorbcompany is waiting for your answer" }, /can read more than/, "an agent that sees fields hidden from the person");
    // A type whose View is off, and Reports: the person can't open them, an agent with their records can.
    const typeOff = await make.person(tenantId, "typeoff", { recordAccess: "OWN", modules: { reports: "none" } });
    const closedType = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Type off', $3, now())`, [closedType, tenantId, JSON.stringify({ actions: { [`opportunity:${make.of(tenantId).opportunityType}`]: { view: false } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [typeOff.id, closedType]);
    await refuses((await agent("Type desk", { recordsOfId: typeOff.id })).key, "leave_brief", { text: "A deal of a closed type closes in two days" }, /can read more than/, "an agent that sees a type the person can't");
    await refuses((await agent("Report desk", { recordsOfId: typeOff.id, templateId: closedType, tools: [...TOOLS, "run_report"] })).key, "leave_brief", { text: "The report says you are behind everybody" }, /can read more than/, "an agent that reads reports the person can't");
    await works((await agent("Same desk", { recordsOfId: typeOff.id, templateId: closedType })).key, "leave_brief", { text: "With the same template it may write to them" });
    const readOnly = (await agent("Reader", { tools: [TOOLS[0]] })).key;
    await refuses(readOnly, "leave_brief", { text: "A brief without being given the tool" }, /isn't available/, "an agent without the tool");

    // The brief looks up only its own leads' contacts, and comes to the reports' answer: calls and chats of
    // these leads and of others, before and after they were added, by the lead or by its opportunity.
    const wa = [randomUUID(), randomUUID()];
    await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Smoke', $3)`, [wa[0], tenantId, `6${Date.now()}`]);
    await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone") values ($1, $2, $1, $3, '+910000000000')`, [wa[0], tenantId, `7${Date.now()}`]);
    const contacted = async (name: string, day: string) => make.lead(rep, name, null, null, { createdAt: noon(day), status: "NEW" });
    const [called, calledBefore, byDeal, chatted, planned] = [await contacted("Called", before), await contacted("Called before", yesterday), await contacted("By deal", before), await contacted("Chatted", before), await contacted("Planned", before)];
    const old = await contacted("Old", addDays(today, -40));
    const dealOf = await make.opportunity(rep, byDeal, "Deal of a call");
    const aCall = (lead: string | null, deal: string | null, day: string, direction = "OUTBOUND") => q(`insert into "TelephonyCallLog" (id, "tenantId", "callId", "leadId", "opportunityId", direction, "startedAt") values ($1, $2, $7, $3, $4, $5, $6)`, [randomUUID(), tenantId, lead, deal, direction, noon(day), randomUUID()]);
    await aCall(called, null, yesterday); await aCall(calledBefore, null, before); await aCall(null, dealOf, yesterday); await aCall(planned, null, yesterday, "INBOUND"); await aCall(old, null, yesterday); await aCall(theirs, null, today);
    await q(`insert into "WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId") values ($1, $2, $3, '+910000000001', $4)`, [wa[1], tenantId, wa[0], chatted]);
    await q(`insert into "WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, status, source, "occurredAt") values ($1, $2, $3, 'OUT', 'TEXT', 'SENT', 'USER', $4)`, [randomUUID(), tenantId, wa[1], noon(yesterday)]);
    for (const [who, days] of [[rep, 7], [admin, 7], [admin, 60], [admin, 0]] as const) {
      const viewer = (await as(who, () => getActingUserById(who.id))) as any;
      const filters = { ...NO_REPORT_FILTERS, from: addDays(today, -days), to: today };
      const [reports, brief] = await as(who, async () => [await loadFirstResponses(viewer, filters), await loadFirstResponses(viewer, filters, { bounded: true })]);
      const sorted = (map: Map<string, unknown>) => JSON.stringify([...map].sort(([a], [b]) => a.localeCompare(b)));
      check(sorted(reports) === sorted(brief) && (days === 0 || [called, byDeal, chatted, bina].every((id) => brief.has(id))) && !brief.has(calledBefore) && !brief.has(planned), `first contacts as in the reports, ${days} days: ${sorted(reports)} ${sorted(brief)}`);
    }

    const log = JSON.stringify((await q(`select * from "McpActivity" where "tenantId" = $1`, [tenantId])).rows);
    check(log.includes("leave_brief") && !/Asha|Bina|98333|overdue tasks/.test(log), "the log holds no text");
    console.log(`mcp-brief-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["WhatsAppMessage", "WhatsAppConversation", "WhatsAppNumber", "WhatsAppConnection", "TelephonyCallLog"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]);
    await q(`delete from "Target" where "tenantId" = any($1)`, [make.tenants]);
    await q(`update "User" set "teamId" = null where "tenantId" = any($1)`, [make.tenants]);
    await q(`delete from "Team" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
