/**
 * Local-only real-database check of the AI-app tools for views, My day, the to-do list, reports and
 * dashboards (26 Dec 2026, docs/crm/modules/mcp.md): the same numbers as the CRM gives the same person,
 * only their own records, nothing of a closed module, and no contact details anywhere. Temporary
 * workspaces, removed afterwards. Run: tsx scripts/mcp-insights-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { INBUILT_REPORT_OPTIONS } from "../src/lib/report-catalog";
import { presentReport } from "../src/lib/report-presentation";
import { createCustomReportForTenant, createDashboardWidgetForTenant, createSavedViewForTenant, getDashboardWidgetDataForTenant, listLeadsForTenant } from "../src/lib/server/crm";
import { createDashboardTabForTenant } from "../src/lib/repositories/dashboard-tabs-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import * as inbuilt from "../src/lib/server/inbuilt-reports";
import { resolveMcpPerson, type McpCaller } from "../src/lib/server/mcp/access";
import { LEFT_OUT_REPORTS } from "../src/lib/server/mcp/reports";
import { runTool, toolsFor } from "../src/lib/server/mcp/run-tool";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { listTasksPageForTenant } from "../src/lib/server/tasks";
import { dayModule } from "../src/mcp/modules/day";
import { reportsModule } from "../src/mcp/modules/reports";
import { viewsModule } from "../src/mcp/modules/views";
import { as, CLAUDE_IP, connect, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const TOOLS = [...viewsModule.tools, ...dayModule.tools, ...reportsModule.tools];
const find = (name: string) => TOOLS.find((item) => item.name === name) ?? null;
const NUMBER = "+919811122233";
const ADDRESS = "devi.mcp@smoke.invalid";
const MISSING = "Not found, or this account can't open it.";
const CLOSED = "This tool isn't available to this account.";
const HOUR = 3_600_000;

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace();
    const other = await make.workspace();
    const setModule = (key: string, status: string, tenant = tenantId) => q(
      `insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenant, key, status]);
    for (const key of ["VOICE_BOT", ...new Set(INBUILT_REPORT_OPTIONS.flatMap((option) => (option.module ? [option.module] : [])))]) await setModule(key, "ENABLED");

    const [admin, otherAdmin] = [await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const lead = await make.person(tenantId, "lead", { recordAccess: "TEAM" });
    const all = (label: string, modules: Record<string, string>) => make.person(tenantId, label, { recordAccess: "ALL", modules });
    const noLeads = await all("noleads", { leads: "none" });
    const noTasks = await all("notasks", { tasks: "none" });
    const noDeals = await all("nodeals", { opportunities: "none", activities: "none" });
    const noInsights = await all("noinsights", { views: "none", reports: "none", dashboard: "none" });
    const people = [admin, rep, lead, noLeads, noTasks, noDeals, noInsights];
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, 'Admissions', now())`, [team, tenantId]);
    await q(`update "User" set "teamId" = $1 where id = any($2)`, [team, [rep.id, lead.id]]);
    await make.open(admin, people);
    await make.open(otherAdmin, [otherAdmin]);

    const field = async (key: string, label: string) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', true, true, now())`, [id, tenantId, make.of(tenantId).objects.lead, key, label]);
      return id;
    };
    const [parent, city, aadhaar] = [await field("cf_1", "Parent mobile"), await field("city", "City"), await field("cf_2", "Aadhaar")];
    const devi = await make.lead(rep, "Devi Rao", NUMBER, ADDRESS, { source: "Website" });
    for (const [definition, value] of [[parent, "9700011122"], [city, "Pune"], [aadhaar, "SECRETID77"]]) {
      await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), tenantId, definition, devi, value]);
    }
    const ravi = await make.lead(rep, "Ravi", "+919811177777", null, { source: "Fair" });
    const tara = await make.lead(lead, "Tara", null, null, { source: "Website" });
    const hers = await make.lead(admin, "Esha Nair", "+919811199999", "esha.mcp@smoke.invalid", { source: "Referral" });
    await make.lead(otherAdmin, "Farah Khan", "+919811188888", null, { source: "Elsewhere" });
    const deal = await make.opportunity(rep, devi, "Devi 9400011122 MBA", { amount: 120000 });
    await make.opportunity(rep, ravi, "Ravi BCA", { amount: 50000, stage: 1 });
    const herDeal = await make.opportunity(admin, hers, "Esha BCA", { amount: 90000 });
    const followUp = await make.activity(rep, devi, `Call ${NUMBER} or write to ${ADDRESS}`);
    await q(`update "Activity" set "dueAt" = $2 where id = $1`, [followUp, new Date(Date.now() - HOUR)]);
    await make.activity(admin, hers, "Private talk");
    const late = await make.task(rep, "Send brochure", devi, new Date(Date.now() - 26 * HOUR));
    const later = await make.task(rep, `Ring ${NUMBER}`, ravi, new Date(Date.now() + 72 * HOUR));
    const done = await make.task(rep, "Old one", null, new Date(Date.now() - 48 * HOUR));
    await q(`update "Task" set status = 'COMPLETED', "completedAt" = now() where id = $1`, [done]);
    await make.task(admin, "Esha papers", hers, new Date(Date.now() - 26 * HOUR));
    const call = (agent: Person, leadId: string, number: string) => q(
      `insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "leadId", "toNumber", "startedAt", duration) values ($1, $2, 'plivo', $6, 'OUTBOUND', 'completed', $3, $4, $5, now() - interval '1 hour', 90)`, [randomUUID(), tenantId, agent.id, leadId, number, randomUUID()]);
    await call(rep, devi, NUMBER);
    await call(admin, hers, "+919811199999");

    const callers = new Map<string, McpCaller>();
    const callerOf = async (who: Person) => {
      let pass = passes.get(who.id);
      if (!pass) passes.set(who.id, pass = (await connect(who)).pass);
      return resolveMcpPerson(pass, CLAUDE_IP);
    };
    const passes = new Map<string, string>();
    const refresh = async () => { for (const who of [...people, otherAdmin]) callers.set(who.id, await callerOf(who)); };
    await refresh();
    const ask = (who: Person, name: string, args: Record<string, unknown> = {}) => runTool(callers.get(who.id)!, name, args, find);
    const leaks = (text: string) => /98111\s?(22233|77777|99999|88888)|devi\.mcp|esha\.mcp|9700011122|94000 ?11122|SECRETID77|@smoke\.invalid/.test(text);
    let areContactsShown = false;
    const answered = async (who: Person, name: string, args: Record<string, unknown> = {}) => {
      const answer = await ask(who, name, args);
      assert.ok(answer.ok, `${name} ${JSON.stringify(args)}: ${answer.text}`);
      check(areContactsShown || !leaks(answer.text), `${name} ${JSON.stringify(args)} holds no contact details`);
      check(!/Farah|Elsewhere/.test(answer.text) && !answer.text.includes(other), `${name}: nothing of another workspace`);
      return JSON.parse(answer.text);
    };
    const refused = async (who: Person, name: string, args: Record<string, unknown>, text?: string) => {
      const answer = await ask(who, name, args);
      check(!answer.ok && (!text || answer.text === text), `refused ${name} ${JSON.stringify(args)}: ${answer.text}`);
      return answer.text;
    };
    const crmUser = async (who: Person) => await getActingUserById(who.id) as any;

    // --- Views -------------------------------------------------------------------------------------
    const where = (conditions: object[], logic = "AND") => ({ conditions, logic });
    const tab = (id: string, name: string, module: string, filters: object = where([]), sort: object | null = null) => ({ id, name, module, filters, sort, columns: [], density: "comfortable" });
    const view = async (by: Person, name: string, tabs: any[], more: Record<string, unknown> = {}) => {
      const user = await crmUser(by);
      return (await as(by, () => createSavedViewForTenant(user, { name, module: tabs[0].module, filters: tabs[0].filters, tabs, ...more } as any))).id as string;
    };
    const mixed = await view(admin, "Everything", [
      tab("leads", "All leads", "LEADS", where([]), { field: "name", order: "asc" }),
      tab("site", "Website", "LEADS", where([{ field: "source", operator: "equals", value: "Website" }])),
      tab("mine", "My leads", "LEADS", where([{ field: "ownerSegment", operator: "equals", value: "CURRENT_USER" }])),
      tab("deals", "Deals", "OPPORTUNITIES"), tab("acts", "Activities", "ACTIVITIES"), tab("tasks", "Tasks", "TASKS"),
      tab("late", "Late tasks", "TASKS", where([{ field: "due", operator: "equals", value: "overdue" }])),
      tab("next", "Upcoming", "TASKS", where([{ field: "due", operator: "equals", value: "upcoming" }])),
      tab("mail", "By address", "LEADS", where([{ field: "email", operator: "starts_with", value: "devi" }])),
      tab("cf", "By parent", "LEADS", where([{ field: "customFields.cf_1", operator: "starts_with", value: "97" }])),
      tab("touch", "Touched", "LEADS", where([{ field: "activitySegment", operator: "equals", value: "TOUCHED" }])),
      tab("cases", "Cases", "CASES"),
    ], { scope: "TENANT_DEFAULT" });
    const hidden = await view(admin, "Admin only", [tab("one", "One", "LEADS")]);
    const named = await view(admin, "For the rep", [tab("one", "All leads", "LEADS")], { scope: "SHARED", sharedUserIds: [rep.id] });
    const foreign = await view(otherAdmin, "Foreign", [tab("one", "One", "LEADS")], { scope: "TENANT_DEFAULT" });

    const tabsOf = async (who: Person) => {
      const { views } = await answered(who, "list_views");
      return new Map<string, any>(views.find((item: any) => item.id === mixed).tabs.map((item: any) => [item.id, item]));
    };
    const totals = async (who: Person, ids: string[]) => { const tabs = await tabsOf(who); return ids.map((id) => tabs.get(id).total).join(); };
    const ids = ["leads", "site", "mine", "deals", "acts", "tasks", "late", "next"];
    check(await totals(rep, ids) === "2,1,2,2,1,3,1,1", `a rep's counts: ${await totals(rep, ids)}`);
    check(await totals(lead, ids) === "3,2,1,2,1,3,1,1", `a team lead's counts: ${await totals(lead, ids)}`);
    check(await totals(admin, ids) === "4,2,1,3,2,4,2,1", `an admin's counts: ${await totals(admin, ids)}`);
    const repViews = (await answered(rep, "list_views")).views.map((item: any) => item.id);
    check(repViews.includes(named) && !repViews.includes(hidden) && !repViews.includes(foreign), "only the views shared with them");
    check(!(await answered(lead, "list_views")).views.some((item: any) => item.id === named), "a view shared with one person isn't listed for another");
    const repTabs = await tabsOf(rep);
    check(["mail", "cf", "touch", "cases"].every((id) => repTabs.get(id).total === undefined && repTabs.get(id).note), "tabs that can't be counted here say why");
    check(!JSON.stringify([...repTabs.values()]).includes("starts_with"), "a view's filters are not in the answer");

    const opened = await answered(rep, "open_view_tab", { view: mixed, tab: "leads" });
    check(opened.total === 2 && opened.rows.map((row: any) => row.name).join() === "Devi Rao,Ravi", "own records, in the view's order");
    check(opened.rows[0].customFields.City === "Pune" && opened.rows[0].customFields["Parent mobile"] === null && !("Aadhaar" in opened.rows[0].customFields), "custom fields by the hiding rules");
    check((await answered(rep, "open_view_tab", { view: named })).total === 2, "a shared view gives no records of others");
    check((await answered(admin, "open_view_tab", { view: mixed, limit: 1, page: 2 })).rows[0].name === "Esha Nair", "pages");
    for (const id of ids) {
      const page = await answered(rep, "open_view_tab", { view: mixed, tab: id });
      check(page.total === repTabs.get(id).total && page.rows.length === page.total && page.rows.every((row: any) => row.id !== hers && row.id !== herDeal), `tab ${id}: as many records as counted`);
    }
    // A cancelled task isn't overdue: not counted, and not listed.
    await q(`update "Task" set status = 'CANCELLED' where id = $1`, [late]);
    check(await totals(rep, ["late", "tasks"]) === "0,3" && (await answered(rep, "open_view_tab", { view: mixed, tab: "late" })).rows.length === 0, "a cancelled task leaves the Overdue tab and its count");
    await q(`update "Task" set status = 'OPEN' where id = $1`, [late]);
    for (const id of ["mail", "cf", "touch", "cases"]) await refused(rep, "open_view_tab", { view: mixed, tab: id });
    for (const id of [hidden, foreign, randomUUID(), "x"]) await refused(rep, "open_view_tab", { view: id }, MISSING);
    await refused(rep, "open_view_tab", { view: mixed, tab: "nothing" }, MISSING);
    await refused(rep, "open_view_tab", { view: mixed, filters: [] });
    const closedTabs = async (who: Person) => [...(await tabsOf(who)).values()].filter((item) => ids.includes(item.id) && item.total === undefined).map((item) => item.id).join();
    check(await closedTabs(noLeads) === "leads,site,mine" && await closedTabs(noTasks) === "tasks,late,next" && await closedTabs(noDeals) === "deals,acts", "tabs of a module the role can't open aren't counted");
    for (const [who, id] of [[noLeads, "leads"], [noTasks, "tasks"], [noDeals, "deals"], [noDeals, "acts"]] as const) await refused(who, "open_view_tab", { view: mixed, tab: id });

    // --- My day and to-do --------------------------------------------------------------------------
    const PARTS = ["overdueTasks", "tasksDueToday", "followUpsDue", "newLeads", "openOpportunities"];
    const day = await answered(rep, "my_day");
    check(PARTS.map((part) => day[part].total).join() === "1,0,1,2,1", `My day: ${PARTS.map((part) => day[part].total)}`);
    check(day.overdueTasks.first[0].id === late && day.followUpsDue.first[0].id === followUp && day.openOpportunities.first[0].id === deal, "the right records");
    const missingParts = async (who: Person) => { const mine = await answered(who, "my_day"); return PARTS.filter((part) => !(part in mine)).join(); };
    check(await missingParts(rep) === "" && await missingParts(noTasks) === "overdueTasks,tasksDueToday" && await missingParts(noLeads) === "newLeads" && await missingParts(noDeals) === "followUpsDue,openOpportunities", "each part follows the role");
    const todo = await answered(rep, "my_todo");
    const user = await crmUser(rep);
    for (const [name, filters] of Object.entries({ open: { open: true }, overdue: { due: "overdue" }, today: { due: "today" }, upcoming: { due: "upcoming" }, completed: { due: "completed" }, all: {} })) {
      const crm = await as(rep, () => listTasksPageForTenant(user, { ownerId: rep.id, ...filters } as any, 1, 1));
      check(todo.counts[name] === crm.meta.total, `to-do ${name}: ${todo.counts[name]} as in the CRM`);
    }
    check(todo.tasks.map((task: any) => task.id).join() === [late, later].join(), "open tasks, soonest due first");
    check((await answered(rep, "my_todo", { show: "completed" })).tasks[0].id === done, "completed ones");
    check((await answered(lead, "my_todo")).total === 0, "a team lead's own list, not the team's");
    await refused(noTasks, "my_todo", {}, CLOSED);

    // --- Inbuilt reports ---------------------------------------------------------------------------
    const menu = async (who: Person) => (await answered(who, "list_reports")).inbuilt.map((item: any) => item.report) as string[];
    const adminMenu = await menu(admin);
    check(!Object.keys(LEFT_OUT_REPORTS).some((key) => adminMenu.includes(key)), "no partner or payout report");
    let ran = 0;
    for (const who of [admin, lead, rep]) {
      for (const key of await menu(who)) {
        const answer = await answered(who, "run_report", { report: key, from: "2026-01-01", to: "2027-12-31" });
        check(answer.report === key && Array.isArray(answer.figures ?? []) && answer.method, `${key} runs`);
        check(!/payout|commission|partner/i.test(JSON.stringify(answer)), `${key} names no partner or payout`);
        ran++;
      }
    }
    const notOffered = INBUILT_REPORT_OPTIONS.map((option) => option.value).filter((key) => !adminMenu.includes(key) && !Object.hasOwn(LEFT_OUT_REPORTS, key));
    const repMenu = await menu(rep);
    check(repMenu.length < adminMenu.length, "a rep is offered fewer reports than an admin");
    for (const key of adminMenu.filter((item) => !repMenu.includes(item))) await refused(rep, "run_report", { report: key }, MISSING);
    await refused(rep, "run_report", { report: "no_such_report" }, MISSING);
    check(await refused(rep, "run_report", { report: "payout_disputes" }) === await refused(admin, "run_report", { report: "partner_performance" }), "left-out reports: the same words for everybody");

    for (const who of [rep, lead, admin]) {
      const me = await crmUser(who);
      const mine = presentReport("rep_performance", await as(who, () => inbuilt.getRepPerformanceReportForTenant(me)));
      const theirs = (await menu(who)).includes("rep_performance") ? await answered(who, "run_report", { report: "rep_performance" }) : null;
      if (theirs) check(JSON.stringify(theirs.figures.map((item: any) => item.value)) === JSON.stringify(mine.figures.map((item) => item.value)) && theirs.tables[0].rows.length === mine.tables[0].rows.length, "the CRM's own figures for the same person");
      const stages = presentReport("funnel_conversion_by_stage", await as(who, () => inbuilt.getFunnelByStageReportForTenant(me)));
      check(JSON.stringify((await answered(who, "run_report", { report: "funnel_conversion_by_stage" })).figures.map((item: any) => item.value)) === JSON.stringify(stages.figures.map((item) => item.value)), "and for the pipeline");
    }
    const byOwner = await answered(admin, "run_report", { report: "funnel_conversion_by_stage", owner: rep.id });
    check(byOwner.tables[0].rows.reduce((sum: number, row: any) => sum + row[byOwner.tables[0].columns.indexOf("Now here")], 0) === 2, "one person's figures");
    const early = await answered(admin, "run_report", { report: "funnel_conversion_by_stage", from: "2020-01-01", to: "2020-01-31" });
    check(early.empty === true || !early.tables.length, "dates apply");
    check((await answered(admin, "run_report", { report: "forecast", from: "2026-01-01" })).notes.some((note: string) => note.includes("dates")), "a filter that changes nothing is named");
    for (const args of [{ report: "funnel_explorer", choice: "PARTNER" }, { report: "rep_performance", choice: "SOURCE" }, { report: "rep_performance", every: "day" }, { report: "rep_performance", records: "calls:all" }, { report: "call_log", records: "calls:nothing" }, { report: "rep_performance", from: "2026-02-31" }, { report: "rep_performance", from: "2026-02-02", to: "2026-02-01" }]) await refused(admin, "run_report", args);

    const callLog = async (who: Person) => (await answered(who, "run_report", { report: "call_log" })).tables.find((table: any) => table.pages);
    check((await callLog(rep)).total === 1 && (await callLog(admin)).total === 2, "a call log: own calls, or all");
    check(!(await callLog(rep)).columns.includes("Number"), "without the number called");
    check(!(await callLog(noLeads)) && !JSON.stringify(await answered(noLeads, "run_report", { report: "call_log" })).includes("Devi"), "no call records for a role without leads");
    await refused(noLeads, "run_report", { report: "call_log", records: "calls:all" });
    check(JSON.stringify(await answered(admin, "run_report", { report: "task_productivity" })).includes("Send brochure") && !JSON.stringify(await answered(noTasks, "run_report", { report: "task_productivity" })).includes("Send brochure"), "no task records for a role without tasks");

    // --- Saved reports -----------------------------------------------------------------------------
    const report = async (by: Person, name: string, definition: Record<string, unknown>, more: Record<string, unknown> = {}) => {
      const author = await crmUser(by);
      return (await as(by, () => createCustomReportForTenant(author, { name, module: "LEADS", chartType: "TABLE", isPublic: true, config: { queryDefinition: definition }, ...more } as any))).id as string;
    };
    const column = (object: string, name: string, label?: string) => ({ object, field: name, ...(label ? { label } : {}) });
    const byName = { object: "lead", field: "name", direction: "asc" };
    const contacts = await report(admin, "Leads with contacts", { root: "lead", orderBy: byName, fields: [column("lead", "name", "Name"), column("lead", "phone", "Ring"), column("lead", "email", "Write"), column("customField", parent, "Other"), column("customField", city, "Town"), column("customField", aadhaar, "Paper")] });
    const secret = await report(admin, "Private one", { root: "lead", fields: [column("lead", "name")] }, { isPublic: false });
    const draft = await report(admin, "Draft", { root: "lead", fields: [column("lead", "name")] }, { draft: true });
    const byPhone = await report(admin, "By phone", { root: "lead", fields: [column("lead", "name")], filters: [{ object: "lead", field: "phone", operator: "contains", value: "98111" }] });
    const deals = await report(admin, "Deals", { root: "opportunity", fields: [column("opportunity", "title", "Title"), column("opportunity", "amount", "Amount")] });
    const money = await report(admin, "Money", { root: "opportunity", fields: [column("opportunity", "title"), column("payout", "id")] });
    const moneyFilter = await report(admin, "Money in a filter", { root: "opportunity", fields: [column("opportunity", "title")], filters: [{ object: "payout", field: "id", operator: "isNotEmpty" }] });
    const abroad = await report(otherAdmin, "Abroad", { root: "lead", fields: [column("lead", "name")] });

    const saved = async (who: Person) => (await answered(who, "list_reports")).saved.map((item: any) => item.id) as string[];
    const repSaved = await saved(rep);
    check(repSaved.includes(contacts) && repSaved.includes(deals) && ![secret, draft, money, moneyFilter, abroad].some((id) => repSaved.includes(id)), "saved reports this person can open");
    check(!(await saved(noDeals)).includes(deals) && !(await saved(noLeads)).includes(contacts), "none about records the role can't open");
    const rows = await answered(rep, "run_saved_report", { id: contacts });
    check(rows.columns.join() === "Name,Ring,Write,Other,Town,Record", `the columns, without the secret one: ${rows.columns}`);
    check(rows.total === 2 && JSON.stringify(rows.rows) === JSON.stringify([["Devi Rao", null, null, null, "Pune", `lead:${devi}`], ["Ravi", null, null, null, null, `lead:${ravi}`]]), `own rows, contacts emptied: ${JSON.stringify(rows.rows)}`);
    check((await answered(lead, "run_saved_report", { id: contacts })).total === 3 && (await answered(admin, "run_saved_report", { id: contacts })).total === 4, "a team's and a workspace's rows");
    const second = await answered(admin, "run_saved_report", { id: contacts, limit: 3, page: 2 });
    check(second.rows.length === 1 && second.pages === 2 && second.rows[0][0] === "Tara", "pages of a saved report");
    for (const id of [secret, draft, abroad, randomUUID()]) await refused(rep, "run_saved_report", { id }, MISSING);
    for (const [who, id] of [[admin, draft], [admin, byPhone], [admin, money], [noDeals, deals], [noLeads, contacts]] as const) await refused(who, "run_saved_report", { id });

    // --- Dashboards --------------------------------------------------------------------------------
    const adminUser = await crmUser(admin);
    const [sales, second2] = [await as(admin, () => createDashboardTabForTenant(adminUser, "Sales")), await as(admin, () => createDashboardTabForTenant(adminUser, "Money"))];
    const widget = async (title: string, type: string, config: Record<string, unknown>, tabId: string, visibility = "PRIVATE") => (await as(admin, () => createDashboardWidgetForTenant(adminUser, { title, type, config, tabId, visibility } as any))).id as string;
    const leadCount = await widget("Leads", "STAT", { module: "LEADS", metric: "COUNT" }, sales.id, "TENANT");
    await widget("Leads by source", "BAR", { module: "LEADS", groupBy: "source" }, sales.id, "TENANT");
    await widget("Deals", "STAT", { module: "OPPORTUNITIES", metric: "COUNT" }, sales.id, "TENANT");
    await widget("Best people", "BAR", { reportKey: "rep_performance", metric: "leadsOwned" }, sales.id, "TENANT");
    await widget("Paid out", "STAT", { reportKey: "commission_payout_summary", metric: "netCommission" }, second2.id);

    const pivot = async (title: string, group: { object: string; field: string }, column: object) => {
      const id = randomUUID();
      await q(`insert into "Metric" (id, "tenantId", name, root, aggregation, filters, "groupByObject", "groupByField", "ownerId", visibility, "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, 'lead', 'COUNT', '[]', $4, $5, $6, 'TENANT', $6, now(), now())`, [id, tenantId, title, group.object, group.field, admin.id]);
      await widget(title, "PIVOT", { pivot: { metricId: id, columnGroupBy: column } }, third.id);
    };
    const third = await as(admin, () => createDashboardTabForTenant(adminUser, "Tables"));
    const source = { object: "lead", field: "source" };
    await pivot("Status by source", { object: "lead", field: "status" }, source);
    await pivot("Names by source", { object: "lead", field: "name" }, source);
    await pivot("Parents by source", { object: "customField", field: parent }, source);
    await pivot("Papers by source", source, { object: "customField", field: aadhaar });
    await widget("Next steps", "NBA", {}, third.id);
    const tables = await answered(admin, "get_dashboard_numbers", { dashboard: third.id });

    const board = await answered(admin, "get_dashboard_numbers");
    const valueOf = (answer: any, title: string) => answer.widgets.find((item: any) => item.title === title);
    check(board.dashboard.id === sales.id && board.dashboards.length === 3 && board.widgets.length === 4, "the first dashboard, and the list");
    check(/\b4$/.test(valueOf(board, "Leads").value) && /\b3$/.test(valueOf(board, "Deals").value), `an admin's numbers: ${valueOf(board, "Leads").value}`);
    check(valueOf(tables, "Status by source").rows.length === 1 && valueOf(tables, "Names by source").rows.length === 4 && valueOf(tables, "Next steps").value, "two-way tables and suggestions");
    check(["Parents by source", "Papers by source"].every((title) => valueOf(tables, title).note && !valueOf(tables, title).rows), "no table grouped by a contact or a secret field");
    const sharedBoard = await answered(rep, "get_dashboard_numbers");
    check(sharedBoard.dashboard.id === "shared" && /\b2$/.test(valueOf(sharedBoard, "Leads").value) && !JSON.stringify(sharedBoard).includes("Referral"), "a shared dashboard shows the viewer's own numbers");
    const repUser = await crmUser(rep);
    check(valueOf(sharedBoard, "Leads").value.endsWith(String(await as(rep, () => getDashboardWidgetDataForTenant(repUser, leadCount)))), "the CRM's own number for the same person");
    const paid = await answered(admin, "get_dashboard_numbers", { dashboard: second2.id });
    check(paid.widgets[0].note && paid.widgets[0].value === undefined, "a payout widget is left out, and says so");
    check(valueOf(await answered(noLeads, "get_dashboard_numbers"), "Leads").note && valueOf(await answered(noDeals, "get_dashboard_numbers"), "Deals").note, "no numbers of records the role can't open");
    check(/\b2$/.test(valueOf(await answered(admin, "get_dashboard_numbers", { owner: rep.id }), "Leads").value), "one person's numbers");
    for (const id of [sales.id, randomUUID()]) await refused(rep, "get_dashboard_numbers", { dashboard: id }, MISSING);

    // --- Role levels, modules and features ---------------------------------------------------------
    for (const [name, args] of [["list_views", {}], ["open_view_tab", { view: mixed }], ["list_reports", {}], ["run_report", { report: "rep_performance" }], ["run_saved_report", { id: contacts }], ["get_dashboard_numbers", {}]] as const) await refused(noInsights, name, args, CLOSED);
    check((await toolsFor(callers.get(noInsights.id)!, TOOLS)).map((item) => item.name).join() === "my_day,my_todo", "nor are they in the tool list");
    check((await toolsFor({ ...callers.get(admin.id)!, kind: "AGENT", tools: TOOLS.map((item) => item.name) } as McpCaller, TOOLS)).map((item) => item.name).join() === "list_reports,run_report,run_saved_report", "an agent gets no tool that means me");

    await setModule("OPPORTUNITIES", "DISABLED");
    await setModule("TELEPHONY", "DISABLED");
    await refresh();
    check(!("openOpportunities" in await answered(admin, "my_day")) && (await tabsOf(admin)).get("deals").note, "opportunities switched off: not in My day nor in a view");
    await refused(admin, "open_view_tab", { view: mixed, tab: "deals" });
    const without = await menu(admin);
    check(!without.includes("funnel_conversion_by_stage") && !without.includes("call_log") && !(await saved(admin)).includes(deals), "nor are their reports offered");
    for (const key of ["funnel_conversion_by_stage", "call_log"]) await refused(admin, "run_report", { report: key }, MISSING);
    await refused(admin, "run_saved_report", { id: deals });
    check(valueOf(await answered(admin, "get_dashboard_numbers"), "Deals").note, "nor on a dashboard");
    await setModule("REPORTS", "DISABLED");
    await refresh();
    for (const [name, args] of [["list_reports", {}], ["run_report", { report: "rep_performance" }], ["run_saved_report", { id: contacts }]] as const) await refused(admin, name, args, CLOSED);
    for (const key of ["REPORTS", "OPPORTUNITIES", "TELEPHONY"]) await setModule(key, "ENABLED");

    // --- Contacts shown by the workspace, hidden by the role ----------------------------------------
    areContactsShown = true;
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: true }));
    await refresh();
    const shown = await answered(rep, "run_saved_report", { id: contacts });
    check(shown.rows[0][1] === NUMBER && shown.rows[0][2] === ADDRESS && !shown.columns.includes("Paper") && !JSON.stringify(shown).includes("SECRETID77"), "contacts when the admin shows them, never a secret field");
    check((await answered(rep, "open_view_tab", { view: mixed, tab: "mail" })).total === 1, "and a view filtered by address opens");
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No contacts', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { phone: "hidden", email: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $1 where id = $2`, [template, rep.id]);
    await refresh();
    const again = await ask(rep, "run_saved_report", { id: contacts });
    check(again.ok && !again.text.includes(NUMBER) && !again.text.includes(ADDRESS), "a person whose role hides contacts still gets none");
    await refused(rep, "open_view_tab", { view: mixed, tab: "mail" });
    check((await as(rep, async () => listLeadsForTenant(await crmUser(rep), 1, 5, null))).data.every((row: any) => !row.phone), "as in the CRM itself");

    // --- The log -----------------------------------------------------------------------------------
    const log = (await q(`select tool, "recordCount" as count, row_to_json(a)::text as line from "McpActivity" a where "tenantId" = $1`, [tenantId])).rows;
    check(log.length > 100 && log.every((row: any) => !leaks(row.line) && !/Devi|Pune/.test(row.line)), "the log holds no contents");
    const counted = (name: string) => log.filter((row: any) => row.tool === name).map((row: any) => row.count as number);
    check(counted("list_views").every((count: number) => count === 0) && counted("list_reports").every((count: number) => count === 0) && counted("get_dashboard_numbers").filter((count: number) => count > 0).join() === "4", "totals count no records");
    check(Math.max(...counted("run_saved_report")) === 4 && counted("run_report").some((count: number) => count === 2), "rows that are records do");
    console.log(`mcp-insights-smoke: ${checks} checks passed; ${ran} report runs; not offered to this admin: ${notOffered.join(", ") || "none"}`);
    void tara;
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    for (const table of ["Metric", "DashboardWidget", "DashboardTab", "CustomReportVersion", "CustomReport", "TelephonyCallLog", "CustomFieldValue", "FieldDefinition"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(`${table}: ${error.message}`));
    await q(`update "User" set "teamId" = null where "tenantId" = any($1)`, [make.tenants]);
    await q(`delete from "Team" where "tenantId" = any($1)`, [make.tenants]);
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), () => process.exit(1));
