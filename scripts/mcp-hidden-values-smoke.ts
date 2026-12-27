/**
 * Local-only real-database check (26 Dec 2026, docs/crm/modules/mcp.md): what an AI app may not see can't be
 * worked out either: not by searching for pieces of it, not by filtering, not through a linked record, a
 * report or an odd way of writing it. From the findings of the security review of 26 Dec 2026.
 * Temporary workspace, removed afterwards. Run: tsx scripts/mcp-hidden-values-smoke.ts
 */
import { randomUUID } from "crypto";
import Redis from "ioredis";
import assert from "node:assert/strict";
import { createSavedViewForTenant, searchTenantData } from "../src/lib/server/crm";
import { getActingUserById } from "../src/lib/server/acting-user";
import { messageText } from "../src/lib/server/mcp/messages";
import { as, connect, localPool, mcpFixtures, tool } from "./lib/mcp-smoke";

const PHONE = "+919822233344";
const EMAIL = "gita.values@smoke.invalid";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
  try {
    const tenantId = await make.workspace("MCP smoke values");
    for (const key of ["TELEPHONY", "REPORTS", "OPPORTUNITIES", "PRODUCT_CATALOG"]) {
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from "PlatformModule" where key = $3 on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId, key]);
    }
    const admin = await make.admin(tenantId);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write", reports: "full", exports: "full", applications: "full" }, exports: true });
    const blind = await make.person(tenantId, "blind", { recordAccess: "OWN" });
    const noLeads = await make.person(tenantId, "no-leads", { recordAccess: "ALL", modules: { leads: "none" } });
    const nameless = await make.person(tenantId, "nameless", { recordAccess: "OWN" });
    const kind = make.of(tenantId);
    const namesHidden = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No names', $3, now())`, [namesHidden, tenantId, JSON.stringify({ fieldPermissions: { lead: { name: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [nameless.id, namesHidden]);
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Values', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { status: "hidden" }, opportunity: { stageId: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [blind.id, template]);

    const lead = await make.lead(rep, `Gita Rao ${PHONE}`, PHONE, EMAIL, { company: "Zenith 98222 33344" });
    const note = `Offer: 50% off, plan_b. To: ${PHONE}`;
    const deal = await make.opportunity(rep, lead, `Welcome deal 98222-33344`, { amount: 10 });
    const said = await make.activity(rep, lead, note, deal);
    await make.task(rep, `Welcome call 98222/33344`, lead, new Date());
    // A colleague's lead, with this person's own opportunity, activity and task on it.
    const hers = await make.lead(admin, "Zorbina Kapoor", "+919822200001", "zorbina@smoke.invalid", { company: "Zorbcorp" });
    const herDeal = await make.opportunity(rep, hers, "Linked deal", { amount: 20 });
    await make.activity(rep, hers, "Linked note", herDeal);
    const linkedTask = await make.task(rep, "Linked task", hers, new Date());
    // One they have work on, and no opportunity.
    const far = await make.lead(admin, "Yolanda Farr", "+919822200009", "yolanda@smoke.invalid", { company: "Farrcorp" });
    await make.activity(rep, far, "Linked far note");
    await make.task(rep, "Linked far task", far, new Date());
    const notTheirs = /Zorbcorp|Zorbdeal|zorbina@|Yolanda|Farrcorp/i, hersPage = `/leads/${hers}`;
    const adminDeal = await make.opportunity(admin, hers, "Zorbdeal", { amount: 30 });
    await q(`update "Task" set "opportunityId" = $2 where id = $1`, [linkedTask, adminDeal]);
    const fields: Array<[string, string, string, string]> = [["pan", "PAN", "TEXT", "ABCDE1234F"], ["field_7", "Bank account number", "TEXT", "55667788"], ["alt", "Alternate mobile", "TEXT", "9811100011"], ["reach", "Reach", "PHONE", "9811100022"], ["city", "City", "TEXT", "Pune"], ["roll", "StudentId", "TEXT", "S-9811100033"]];
    for (const [key, label, type, value] of fields) {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [id, tenantId, kind.objects.lead, key, label, type]);
      await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), tenantId, id, lead, value]);
    }
    await make.open(admin, [rep, blind, noLeads, nameless], "CHANGE", { changesEnabled: true });
    const [pass, blindPass] = [(await connect(rep)).pass, (await connect(blind)).pass];
    const ask = async (key: string, name: string, args: Record<string, unknown> = {}) => {
      for (let attempt = 0; ; attempt++) {
        const answer = await tool(key, name, args);
        if (answer.status !== 429) return answer;
        assert.ok(attempt < 3 && redis, "too many requests");
        const keys = await redis.keys(`ratelimit:mcp:${tenantId}:*`);
        if (keys.length) await redis.del(...keys);
      }
    };

    // --- A hidden number, piece by piece ---
    const total = async (name: string, args: Record<string, unknown>) => {
      const answer = await ask(pass, name, args);
      assert.ok(answer.ok, `${name} ${JSON.stringify(args)}: ${answer.text}`);
      check(!/22233|33344|gita\.values/.test(answer.raw), `${name}: no number in the answer: ${answer.raw.slice(0, 600)}`);
      return name === "search" ? answer.data.results.length : answer.data.total;
    };
    const SEARCHES: Array<[string, (term: string) => Record<string, unknown>]> = [
      ["search", (query) => ({ query })], ["list_leads", (search) => ({ search })], ["list_opportunities", (search) => ({ search })], ["list_activities", (search) => ({ search })], ["list_tasks", (search) => ({ search, status: "ANY" })],
    ];
    for (const [name, args] of SEARCHES) {
      for (const piece of ["982", "223", "344", "98222", "98%44", "9_2", "%982", "222-33", "+91", "2/3", "0_%", "9%", "gita.v", "values@", "@smoke"]) check((await total(name, args(piece))) === 0, `${name}: "${piece}" finds nothing`);
    }
    check((await total("list_leads", { search: "Gita" })) === 1 && (await total("list_opportunities", { search: "Welcome" })) === 1 && (await total("list_tasks", { search: "Welcome", status: "ANY" })) === 1, "words are still found");
    check((await total("list_activities", { search: "50% off" })) === 1 && (await total("list_activities", { search: "plan_b" })) === 1 && (await total("list_activities", { search: "planxb" })) === 0 && (await total("search", { query: "%%" })) === 0, "% and _ mean themselves");
    check((await total("search", { query: PHONE })) > 0, "the whole number still finds its lead");
    for (const field of ["name", "company", "notes"]) {
      const list = field === "notes" ? "list_activities" : "list_leads";
      for (const [operator, value] of [["contains", "982"], ["contains", "344"], ["ends_with", "44"], ["ends_with", "4"], ["contains", "9_2"]]) check((await total(list, { filters: [{ field, operator, value }] })) === 0, `${field} ${operator} ${value}: nothing`);
    }

    // --- However it is written ---
    const odd = ["9822233344/9822233355", "Mob.9822233344", "#9822233344", "a_9822233344x", "98222 - 33344", "98222,33344", "98222\u200B33344", "९८२२२३३३४४", "９８２２２３３３４４", "9822233344@upi", "gita.values(at)smoke.invalid"];
    for (const text of odd) await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, '{}', now(), now())`, [randomUUID(), tenantId, lead, `Reach on ${text} please`, rep.id]);
    const notes = await ask(pass, "list_notes", { recordType: "LEAD", recordId: lead, limit: 50 });
    check(notes.ok && notes.data.notes.length === odd.length && notes.data.notes.every((entry: any) => /^Reach on .*hidden\].* please$/.test(entry.text) && !/\p{Nd}{3}|gita/u.test(entry.text)), `odd ways of writing a number: ${notes.text}`);
    check(notes.data.notes.every((entry: any) => /^[0-9a-f-]{36}$/.test(entry.id) && !Number.isNaN(Date.parse(entry.createdAt))), "ids and dates stay whole");

    // --- Identity numbers and contacts in custom fields ---
    const unknown = (await ask(pass, "list_leads", { filters: [{ field: "customFields.nothing", operator: "starts_with", value: "A" }] })).text;
    for (const [key, value] of [["pan", "ABC"], ["field_7", "556"], ["alt", "981"], ["reach", "981"]]) {
      for (const operator of ["starts_with", "contains", "equals", "not_contains"]) {
        const answer = await ask(pass, "list_leads", { filters: [{ field: `customFields.${key}`, operator, value }] });
        check(!answer.ok && answer.text === unknown.replaceAll("nothing", key), `${key} ${operator}: refused like a field that doesn't exist: ${answer.text} | ${unknown}`);
      }
      check(!(await ask(pass, "export_records", { recordType: "lead", filters: [{ field: `customFields.${key}`, operator: "starts_with", value }] })).ok, `${key}: not in an export either`);
      const change = await ask(pass, "update_records", { recordType: "lead", recordIds: [lead], field: `customFields.${key}`, value: fields.find((field) => field[0] === key)![3] });
      check(!change.ok && !/this value already/.test(change.text), `${key}: a change doesn't confirm the value: ${change.text}`);
    }
    check((await ask(pass, "list_leads", { filters: [{ field: "customFields.city", operator: "starts_with", value: "Pu" }] })).data?.total === 1, "other custom fields can be filtered");
    check(!/ABCDE1234F|55667788|98111000/.test((await ask(pass, "get_lead", { leadId: lead })).raw), "and none of them is shown");

    // --- A linked record that isn't theirs ---
    for (const [name, args] of [["list_activities", {}], ["list_tasks", { status: "ANY" }], ["get_task", { taskId: linkedTask }], ["fetch", { id: `task:${linkedTask}` }], ["my_day", {}], ["my_todo", { show: "all" }], ["search", { query: "Linked" }], ["list_opportunities", {}], ["get_opportunity", { opportunityId: herDeal }]] as Array<[string, Record<string, unknown>]>) {
      const answer = await ask(pass, name, args);
      check(answer.ok && /Linked/.test(answer.raw) && !notTheirs.test(answer.raw) && !answer.raw.includes(hersPage), `${name}: only the name of a colleague's lead they have an opportunity of: ${answer.text.slice(0, 900)}`);
    }
    for (const [name, args] of SEARCHES) for (const word of ["Yolanda", "Farrcorp", "Zorbcorp", "zorbina@"]) check((await total(name, args(word))) === 0, `${name}: "${word}" finds nothing`);
    check((await total("list_opportunities", { search: "Zorbina" })) === 1 && (await total("list_leads", { search: "Zorbina" })) === 0, "their own opportunity is found by its student's name, the lead isn't");
    const herRow = (await ask(pass, "get_opportunity", { opportunityId: herDeal })).data;
    check(/"lead":\{"name":"Zorbina Kapoor"\}/.test(JSON.stringify(herRow)), `the student's name without an id: ${JSON.stringify(herRow).slice(0, 400)}`);
    check((await ask(pass, "list_activities", { leadId: lead })).data.activities.find((row: any) => row.id === said)?.lead?.id === lead, "their own lead is named");

    // The views, and what a change answers with.
    const user = await getActingUserById(rep.id) as any;
    const tabs = ["ACTIVITIES", "TASKS", "OPPORTUNITIES"].map((module) => ({ id: module.toLowerCase(), name: module, module, filters: [], sort: null, columns: [], density: "comfortable" }));
    const view = await as(rep, () => createSavedViewForTenant(user, { name: "Values", module: "ACTIVITIES", filters: [], tabs } as any)) as any;
    for (const tab of tabs) {
      const answer = await ask(pass, "open_view_tab", { view: view.id, tab: tab.id });
      check(answer.ok && /Linked/.test(answer.raw) && !notTheirs.test(answer.raw) && !answer.raw.includes(hersPage), `open_view_tab ${tab.id}: only the name of a colleague's lead they have an opportunity of: ${answer.text.slice(0, 900)}`);
    }
    const adminTask = await make.task(admin, "A secret errand", hers);
    const ownBlocker = await make.task(rep, "My first step");
    for (const blocker of [adminTask, ownBlocker]) await q(`insert into "TaskDependency" (id, "tenantId", "taskId", "blockedByTaskId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, linkedTask, blocker]);
    for (const [name, args] of [["get_task", { taskId: linkedTask }], ["fetch", { id: `task:${linkedTask}` }]] as Array<[string, Record<string, unknown>]>) {
      const answer = await ask(pass, name, args);
      check(answer.ok && /My first step/.test(answer.raw) && /can't open/.test(answer.raw) && !notTheirs.test(answer.raw) && !/errand/i.test(answer.raw) && !answer.raw.includes(adminTask), `${name}: a task it waits for that isn't open: ${answer.text}`);
    }
    await q(`delete from "TaskDependency" where "tenantId" = $1`, [tenantId]);
    for (const [name, args] of [["update_task", { taskId: linkedTask, title: "Linked task again" }], ["complete_task", { taskId: linkedTask }], ["update_opportunity", { opportunityId: herDeal, amount: 21 }]] as Array<[string, Record<string, unknown>]>) {
      const answer = await ask(pass, name, args);
      check(answer.ok && /Linked/.test(answer.raw) && !notTheirs.test(answer.raw), `${name}: the answer tells nothing else of the colleague's lead: ${answer.text}`);
    }
    // An application on the colleague's lead.
    const [catalog, university, program, stage] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Smoke')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'Smoke university')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'Smoke program')`, [program, tenantId, university]);
    await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name) values ($1, $2, $3, 'New')`, [stage, tenantId, program]);
    for (const [number, about] of [["APP-2026-000123", far], ["APP-2026-000124", lead]]) await q(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "leadId", "ownerId") values ($1, $2, $3, $4, $5, $6, $7)`, [randomUUID(), tenantId, number, program, stage, about, rep.id]);
    const applications = (await ask(pass, "search", { query: "APP-2026" })).data.results;
    check(applications.length === 2 && applications.some((row: any) => row.title === "APP-2026-000123" && row.detail === "Smoke program") && applications.some((row: any) => row.title === "APP-2026-000124" && /^Gita Rao .*Smoke program$/.test(row.detail)), `applications by number, the applicant named only where the lead is open: ${JSON.stringify(applications)}`);
    check((await total("search", { query: "Yolanda" })) === 0 && (await ask(pass, "search", { query: "Gita" })).data.results.some((row: any) => row.type === "application"), "and found by the applicant only there");
    check((await as(rep, () => searchTenantData(user, "Yolanda"))).applications.length === 0, "nor by the CRM's own search (27 Dec 2026)");

    // A role without the Leads module, whatever its record access.
    const closedPass = (await connect(noLeads)).pass;
    for (const [name, args] of [["get_opportunity", { opportunityId: herDeal }], ["list_opportunities", {}], ["search", { query: "Linked" }], ["fetch", { id: `opportunity:${herDeal}` }], ["list_activities", {}], ["list_tasks", { status: "ANY" }]] as Array<[string, Record<string, unknown>]>) {
      const answer = await ask(closedPass, name, args);
      check(answer.ok && /Linked/.test(answer.raw) && !/Zorbcorp|zorbina@|Yolanda|"lead":\{"id"/i.test(answer.raw), `${name} without Leads: only the names of their opportunities' students, no lead is opened: ${answer.text.slice(0, 900)}`);
    }
    for (const [name, args] of SEARCHES.filter(([name]) => name !== "list_leads")) {
      const answer = await ask(closedPass, name, args("Yolanda"));
      check(answer.ok && (answer.data.results ?? []).length === 0 && !answer.data.total, `${name} without Leads: a lead's name finds nothing: ${answer.text.slice(0, 500)}`);
    }
    // A template that hides the lead's name, with a role that sees its own records.
    const mine = await make.lead(nameless, "Quentin Hidden");
    await make.activity(nameless, mine, "Spoke about fees");
    const namelessPass = (await connect(nameless)).pass;
    for (const [word, count] of [["Spoke", 1], ["Quentin", 0]] as const) {
      const answer = await ask(namelessPass, "list_activities", { search: word });
      check(answer.ok && answer.data.total === count, `list_activities "${word}" with names hidden: ${answer.text}`);
    }

    // --- More ways to work a value out ---
    await make.activity(rep, lead, "Pays from asha@okaxis, or ৯৮২২২৩৩৩৪৪");
    for (const [name, args] of SEARCHES) for (const piece of ["asha@", "okaxis", "৯৮২", "৯৮"]) check((await total(name, args(piece))) === 0, `${name}: "${piece}" finds nothing`);
    check((await total("list_activities", { search: "Pays from" })) === 1, "the words around them are found");
    for (const guess of ["Welcome call 1", "Welcome call 98222/33343", "Welcome call 98222/33345"]) await make.task(rep, guess === "Welcome call 1" ? guess : guess.slice(0, 18), lead);
    const order = (await ask(pass, "list_tasks", { sort: "title", search: "Welcome call", status: "ANY" })).data.tasks.map((row: any) => row.title);
    const place = order.findIndex((title: string) => /hidden/.test(title));
    check(order.length === 4 && (place === 0 || place === 3), `sorted by title, a hidden number isn't placed among guesses: ${order.join(" | ")}`);
    const hiding = { id: rep.id, tenantId, permissionTemplates: [{ id: "x", permissions: { fieldPermissions: { lead: { phone: "hidden", email: "hidden" } } } }] } as any;
    for (let length = 10; length < 34; length++) check(!/\d{3}/.test(messageText(hiding, "Please call 98222/33344 today", null, length) ?? "") || length >= 23, `a message cut at ${length} leaves no half number`);
    // A field whose label looks like the CRM's own ids, and sums of money.
    const shownLead = await ask(pass, "get_lead", { leadId: lead });
    check(shownLead.ok && !/98111/.test(shownLead.raw) && shownLead.data.id === lead, `a field called StudentId: ${shownLead.text}`);
    const big = await make.opportunity(rep, lead, "Block of ₹1,23,45,678.00", { amount: 9_811_122_233 });
    const bigDeal = await ask(pass, "get_opportunity", { opportunityId: big });
    check(bigDeal.data?.amount === 9_811_122_233 && bigDeal.data.title === "Block of ₹1,23,45,678.00", `sums of money stay: ${bigDeal.text}`);

    // --- A hidden stage and status ---
    const own = await make.lead(blind, "Blind lead", null, null, { status: "NEW" });
    const ownDeal = await make.opportunity(blind, own, "Blind deal");
    await q(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById") values ($1, $2, $3, $4, $5, $6)`, [randomUUID(), tenantId, ownDeal, kind.stages[1], kind.stages[0], blind.id]);
    const opened = await ask(blindPass, "get_opportunity", { opportunityId: ownDeal });
    check(opened.ok && !/Applied|Enrolled/.test(opened.raw), `no stage, now or before: ${opened.text}`);
    const menu = await ask(blindPass, "list_reports", {});
    const closed = ["funnel_conversion_by_stage", "funnel_explorer", "cohort_funnel_progression", "lead_coverage"];
    check(menu.ok && menu.data.inbuilt.length > 5 && !menu.data.inbuilt.some((entry: any) => closed.includes(entry.report)), "reports made of a hidden field aren't offered");
    for (const report of closed) check(!(await ask(blindPass, "run_report", { report })).ok, `run_report ${report}: refused`);
    check(!(await ask(blindPass, "get_call_report", { report: "lead_coverage" })).ok, "get_call_report lead_coverage: refused");
    check((await ask(pass, "get_call_report", { report: "lead_coverage" })).ok && (await ask(pass, "run_report", { report: "funnel_conversion_by_stage" })).ok, "open to someone who sees the fields");
    for (const entry of menu.data.inbuilt) {
      const answer = await ask(blindPass, "run_report", { report: entry.report });
      check(!/"Applied"|"Enrolled"/.test(answer.raw.replaceAll("\\", "")), `run_report ${entry.report}: no stage: ${answer.text.slice(0, 500)}`);
    }
    console.log(`mcp-hidden-values-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["Application", "ApplicationStage", "Program", "University", "ProductCatalog", "CustomReportVersion", "CustomReport", "TaskDependency", "OpportunityStageHistory", "Note", "CustomFieldValue", "FieldDefinition", "UserSession"]) await q(`delete from public."${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
