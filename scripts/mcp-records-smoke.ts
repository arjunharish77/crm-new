/**
 * Local-only real-database check of the AI-app tools that read leads, opportunities, activities, tasks and
 * notes (26 Dec 2026, docs/crm/modules/mcp.md): own records only, hidden fields and contact details, and no
 * way to guess a hidden number. Temporary workspaces, removed afterwards. Run: tsx scripts/mcp-records-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { listLeadsForTenant, searchTenantData } from "../src/lib/server/crm";
import { getActingUserById } from "../src/lib/server/acting-user";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { as, connect, localPool, mcpFixtures, tool } from "./lib/mcp-smoke";

const NUMBER = "+919811122233";
const ADDRESS = "devi.mcp@smoke.invalid";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace();
    const other = await make.workspace();
    const admin = await make.admin(tenantId);
    const otherAdmin = await make.admin(other);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const noLeads = await make.person(tenantId, "noleads", { recordAccess: "ALL", modules: { leads: "none" } });
    const noTasks = await make.person(tenantId, "notasks", { recordAccess: "ALL", modules: { tasks: "none" } });
    await make.open(admin, [admin, rep, noLeads, noTasks]);
    await make.open(otherAdmin, [otherAdmin]);

    const field = async (object: "lead" | "opportunity", key: string, label: string, type: string) => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [id, tenantId, make.of(tenantId).objects[object], key, label, type]);
      return id;
    };
    const parentMobile = await field("lead", "cf_1", "Parent mobile", "TEXT");
    const second = await field("lead", "second_contact", "Second contact", "TEXT");
    const roll = await field("lead", "roll", "Roll", "NUMBER");
    const city = await field("lead", "city", "City", "TEXT");
    const value = (definition: string, recordId: string, column: "valueString" | "valueNumber", content: unknown) =>
      q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "${column}", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), tenantId, definition, recordId, content]);

    const devi = await make.lead(rep, "Devi Rao", NUMBER, ADDRESS, { source: "Website", company: "Acme" });
    await value(parentMobile, devi, "valueString", "9700011122");
    await value(second, devi, "valueString", "9600011122 (father)");
    await value(roll, devi, "valueNumber", 9500011122);
    await value(city, devi, "valueString", "Pune");
    const numbered = await make.lead(rep, "+91 94000 11122", "+919400011122", null);
    const hers = await make.lead(admin, "Esha Nair", "+919811199999", "esha.mcp@smoke.invalid");
    const outside = await make.lead(otherAdmin, "Farah Khan", "+919811188888", null);
    const deal = await make.opportunity(rep, devi, "Devi 9400011122 MBA", { amount: 120000 });
    const herDeal = await make.opportunity(admin, hers, "Esha BCA", { amount: 90000, stage: 1 });
    await make.activity(rep, devi, `Asked to call ${NUMBER} or write to ${ADDRESS}`);
    await make.activity(admin, hers, "Private talk with Esha");
    const todo = await make.task(rep, "Send brochure", devi, new Date(Date.now() - 86_400_000));
    const herTask = await make.task(admin, "Esha papers", hers);
    for (const [entityId, by, text] of [[devi, rep.id, `Father's number is 98111 22233`], [hers, admin.id, "Esha note"]]) {
      await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "isPinned", "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, '{}', false, now(), now())`, [randomUUID(), tenantId, entityId, text, by]);
    }

    const pass = (await connect(rep)).pass;
    const boss = (await connect(admin)).pass;
    const ask = async (name: string, args: Record<string, unknown> = {}, who = pass) => {
      const answer = await tool(who, name, args);
      assert.ok(answer.ok, `${name}: ${answer.text || answer.raw}`);
      return answer;
    };
    const missing = "Not found, or this account can't open it.";
    const leaks = (text: string) => /98111\s?22233|9811122233|devi\.mcp|9700011122|9600011122|9500011122|94000 ?11122/.test(text);

    // Lists: own records, with totals of own records.
    const leads = await ask("list_leads");
    check(leads.data.total === 2 && leads.data.leads.map((row: any) => row.id).sort().join() === [devi, numbered].sort().join(), "own leads and their total");
    check((await ask("list_leads", {}, boss)).data.total === 3, "an admin sees the workspace's, not another workspace's");
    check(!leaks(leads.text), "no number or address anywhere in a list");
    const shownDevi = leads.data.leads.find((row: any) => row.id === devi);
    check(shownDevi.customFields.City === "Pune" && shownDevi.customFields["Parent mobile"] === null && shownDevi.customFields["Second contact"] === "[number hidden] (father)", "custom fields: by label, numbers hidden by name and by content");
    check(shownDevi.owner.id === rep.id && shownDevi.url.endsWith(`/dashboard/leads/${devi}`), "owner and link");
    check((await ask("list_opportunities")).data.total === 1 && (await ask("list_opportunities", { outcome: "WON" }, boss)).data.total === 0, "opportunities, own and by outcome");
    check((await ask("list_opportunities", { outcome: "LOST" }, boss)).data.opportunities[0].id === herDeal, "closed without being won");
    check((await ask("list_activities")).data.total === 1 && !leaks((await ask("list_activities")).text), "activities of own records, notes without contacts");
    check((await ask("list_tasks", { due: "overdue" })).data.tasks[0].id === todo && (await ask("list_tasks")).data.total === 1, "tasks");

    // One record.
    const lead = await ask("get_lead", { leadId: `lead:${devi}` });
    check(lead.data.name === "Devi Rao" && !leaks(lead.text) && !("phone" in lead.data), "a lead, contacts hidden");
    check(!leaks((await ask("get_opportunity", { opportunityId: deal })).text), "a number in an opportunity's title is hidden");
    const notes = await ask("list_notes", { recordType: "LEAD", recordId: devi });
    check(notes.data.notes.length === 1 && !leaks(notes.text), "notes, without the number");
    check((await ask("get_task", { taskId: todo })).data.lead.name === "Devi Rao", "a task");
    const fetched = await ask("fetch", { id: `lead:${devi}` });
    check(JSON.parse(fetched.data.text).name === "Devi Rao" && fetched.data.url && !leaks(fetched.text), "fetch, the same rules");

    // Someone else's record and one that doesn't exist look the same.
    for (const [name, args] of [
      ["get_lead", { leadId: hers }], ["get_lead", { leadId: outside }], ["get_lead", { leadId: randomUUID() }], ["get_lead", { leadId: "x" }],
      ["get_opportunity", { opportunityId: herDeal }], ["get_task", { taskId: herTask }], ["list_notes", { recordType: "LEAD", recordId: hers }], ["list_notes", { recordType: "ACTIVITY", recordId: randomUUID() }],
      ["fetch", { id: `lead:${hers}` }], ["fetch", { id: `opportunity:${herDeal}` }], ["fetch", { id: `task:${herTask}` }],
    ] as const) {
      const answer = await tool(pass, name, args);
      check(!answer.ok && answer.text === missing, `${name} ${JSON.stringify(args)}: ${answer.text}`);
    }
    check((await tool(boss, "get_lead", { leadId: outside })).text === missing, "nor an admin from another workspace");
    check((await ask("list_activities", { leadId: hers })).data.total === 0 && (await ask("list_tasks", { leadId: hers })).data.total === 0 && (await ask("list_opportunities", { leadId: hers })).data.total === 0, "a colleague's lead as a filter gives nothing");

    // Guessing a hidden number or address: by filter, search, sort or custom field. The total is what would tell.
    const total = async (args: Record<string, unknown>, name = "list_leads") => (await ask(name, args)).data.total;
    const where = (fieldName: string, operator: string, content: unknown) => ({ filters: [{ field: fieldName, operator, value: content }] });
    for (const [fieldName, operator, content] of [
      ["phone", "starts_with", "+9198"], ["phone", "contains", "2233"], ["phone", "equals", NUMBER], ["phone", "in", [NUMBER]], ["phone", "greater_than", "+91"], ["email", "starts_with", "devi"], ["email", "ends_with", "smoke.invalid"],
      ["name", "contains", "94000"], ["name", "starts_with", "+91"], ["customFields.cf_1", "starts_with", "97"], ["customFields.second_contact", "contains", "96"], ["customFields.roll", "greater_than", 9_000_000_000], ["customFields.roll", "less_than", 9_900_000_000],
    ] as const) {
      const answer = await tool(pass, "list_leads", where(fieldName, operator, content));
      // A hidden field is refused like one that doesn't exist; inside a name or another field it just isn't found.
      check(["phone", "email", "customFields.cf_1"].includes(fieldName) ? !answer.ok && answer.text === `This list can't be filtered by "${fieldName}" that way.` : answer.data.total === 0, `${fieldName} ${operator} ${content} finds nothing: ${answer.text}`);
    }
    check(!(await tool(pass, "list_leads", { ...where("phone", "starts_with", "+9198"), match: "any" })).ok, "nor with match any");
    check(await total({ search: "94000" }) === 0 && await total({ search: "devi.mcp" }) === 0 && await total({ search: "11122233" }) === 0, "searching a list");
    check(await total({ search: "94000" }, "list_opportunities") === 0 && await total({ search: "devi.mcp" }, "list_opportunities") === 0 && await total(where("title", "contains", "94000"), "list_opportunities") === 0, "or opportunities");
    check(await total({ search: "2233" }, "list_activities") === 0 && await total(where("notes", "contains", "98111"), "list_activities") === 0 && await total({ search: "devi.mcp" }, "list_activities") === 0, "or notes of activities");
    check((await tool(pass, "search", { query: "94000" })).data.results.length === 0, "or the search tool");
    // What isn't hidden still works.
    check(await total({ search: "Devi" }) === 1 && await total(where("customFields.city", "equals", "Pune")) === 1 && await total(where("name", "contains", "Rao")) === 1 && await total(where("customFields.second_contact", "contains", "father")) === 1, "names and other fields can be searched");
    check(await total(where("phone", "is_not_empty", undefined)) === 2, "whether a lead has a phone may be asked");
    check(await total({ source: "Website", owner: "me", sort: "name", direction: "asc" }) === 1, "simple filters and sorting");

    // The same gap closed for staff whose role hides phones, and nothing changed for the others.
    const staff = async (hidden: boolean) => {
      const user: any = await getActingUserById(rep.id);
      return hidden ? { ...user, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { phone: "hidden", email: "hidden" } } } }] } : user;
    };
    for (const hidden of [true, false]) {
      const user = await staff(hidden);
      const seen = await as(rep, () => listLeadsForTenant(user, 1, 10, null, { search: "94000" }));
      check(seen.meta.total === (hidden ? 0 : 1), `the CRM's own list search, phones ${hidden ? "hidden" : "shown"}`);
      const all = await as(rep, () => searchTenantData(user, "94000"));
      check(all.leads.length === (hidden ? 0 : 1) && all.opportunities.length === (hidden ? 0 : 1), `the CRM's global search, phones ${hidden ? "hidden" : "shown"}`);
    }

    // Inputs that can't be applied are refused, never widened.
    for (const args of [where("nothing", "equals", 1), where("tenantId", "equals", other), where("createdAt", "before", "someday"), { limit: 500 }, { page: 0 }, { sort: "phone" }, { extra: 1 }]) check(!(await tool(pass, "list_leads", args)).ok, `refused: ${JSON.stringify(args)}`);

    // The role's own levels.
    const closed = (await connect(noLeads)).pass;
    for (const [name, args] of [["list_leads", {}], ["get_lead", { leadId: devi }], ["list_notes", { recordType: "LEAD", recordId: devi }], ["fetch", { id: `lead:${devi}` }]] as const) check(!(await tool(closed, name, args)).ok, `${name} without the leads module`);
    const tasksClosed = (await connect(noTasks)).pass;
    for (const [name, args] of [["list_tasks", {}], ["get_task", { taskId: todo }], ["fetch", { id: `task:${todo}` }]] as const) check(!(await tool(tasksClosed, name, args)).ok, `${name} without the tasks module`);
    check(!(await tool(tasksClosed, "search", { query: "Send brochure" })).data.results.length, "nor by search");

    // Contacts shown to AI apps.
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: true }));
    const open = await ask("get_lead", { leadId: devi });
    check(open.data.phone === NUMBER && open.data.email === ADDRESS && open.data.customFields["Parent mobile"] === "9700011122", "shown when the admin says so");

    const log = (await q(`select row_to_json(a)::text as line from "McpActivity" a where "tenantId" = $1`, [tenantId])).rows;
    check(log.length > 50 && log.every((row: any) => !leaks(row.line) && !/Devi|Pune|94000|\+9198/.test(row.line)), "the log names records and filters, not what was typed");
    console.log(`mcp-records-smoke: ${checks} checks passed`);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    for (const table of ["Note", "CustomFieldValue", "FieldDefinition"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]);
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), () => process.exit(1));
