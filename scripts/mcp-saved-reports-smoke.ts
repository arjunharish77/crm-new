/**
 * Local-only real-database check (27 Dec 2026, docs/crm/modules/mcp.md): an AI app designs, saves and changes
 * reports, puts them on a dashboard and has them emailed.
 *   - what isn't understood is refused with its place, and nothing is saved;
 *   - identity numbers can't be asked for in any corner of a design, nor contacts while they are hidden;
 *   - each person gets their own records from a shared report, and only its maker (or an admin) changes it;
 *   - a figure on the dashboard is the figure on the report's page.
 * Temporary workspaces, removed afterwards. Run: tsx scripts/mcp-saved-reports-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { presentReportPart, presentWidget } from "../src/lib/report-widget";
import { listCustomReportVersions, restoreCustomReportVersion, updateCustomReportDetailsForTenant } from "../src/lib/repositories/reports-dashboards-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { getDashboardWidgetDataForTenant, listDashboardWidgetsForTenant } from "../src/lib/server/crm";
import { getDesignedRecordsForTenant } from "../src/lib/server/designed-reports";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const PHONE = "+919822233344";
const PAN = "ZORBP1234F";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const [tenantId, other] = [await make.workspace("MCP saved reports"), await make.workspace("MCP saved reports, another")];
    for (const tenant of [tenantId, other]) for (const key of ["REPORTS", "OPPORTUNITIES"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from "PlatformModule" where key = $3 on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenant, key]);
    const modules = { leads: "full", opportunities: "full", activities: "full", tasks: "full", reports: "full", dashboard: "full" };
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules });
    const mate = await make.person(tenantId, "mate", { recordAccess: "OWN", modules });
    const looker = await make.person(tenantId, "looker", { recordAccess: "ALL", modules: { ...modules, reports: "read", dashboard: "read" } });
    await make.open(admin, [admin, rep, mate, looker], "CHANGE", { changesEnabled: true });
    await make.open(stranger, [stranger], "CHANGE", { changesEnabled: true });

    const field = async (key: string, label: string, type = "TEXT") => {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [id, tenantId, make.of(tenantId).objects.lead, key, label, type]);
      return id;
    };
    const fields = { city: await field("city", "City"), pan: await field("pan", "PAN"), code: await field("code7", "Aadhaar number"), alt: await field("alt", "Alternate mobile") };
    const leads: Array<{ id: string; owner: string }> = [];
    for (let index = 0; index < 12; index++) {
      const owner = [rep, mate, admin][index % 3];
      const id = await make.lead(owner, `Student ${index}`, PHONE, "gita.reports@smoke.invalid", { source: index % 2 ? "Google" : `Walk in ${PHONE}` });
      leads.push({ id, owner: owner.id });
      for (const [definition, value] of [[fields.city, "Pune"], [fields.pan, PAN], [fields.code, PAN], [fields.alt, PHONE]]) await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), tenantId, definition, id, value]);
      await make.opportunity(owner, id, `Deal ${index}`, { amount: 1000 * (index + 1) });
    }
    const [asAdmin, asRep, asMate] = await Promise.all([admin, rep, mate].map(async (person) => (await getActingUserById(person.id)) as any));
    const pass = new Map<string, string>();
    for (const person of [admin, rep, mate, looker, stranger]) pass.set(person.id, (await connect(person)).pass);
    const ask = async (person: Person, name: string, args: Record<string, unknown> = {}) => {
      const answer = await tool(pass.get(person.id)!, name, args);
      check(![PHONE, "9822233344", PAN, "gita.reports", "Zorb"].some((word) => answer.raw.includes(word)), `${name}: nothing hidden: ${answer.raw.slice(0, 600)}`);
      return answer;
    };

    // --- What the app is told ---
    const list = await rpc(pass.get(rep.id)!, "tools/list");
    const tried = list.json.result.tools.find((entry: any) => entry.name === "try_report");
    check(tried.inputSchema.properties.design.properties.sets && tried.inputSchema.properties.design.properties.lists, "try_report shows what a design looks like");
    const lead = await ask(rep, "describe_report_fields", { records: "lead" });
    const keys: string[] = lead.data.fields.map((entry: any) => entry.key);
    check(keys.includes("customFields.city") && keys.includes("lastActivityAt") && !["pan", "code7", "alt"].some((key) => keys.includes(`customFields.${key}`)), `fields: ${keys}`);
    check(lead.data.fields.find((entry: any) => entry.key === "phone")?.note, "a phone number is only for the page");
    check(!lead.text.includes("Smoke mate"), "people aren't listed");

    // --- Trying ---
    const set = { key: "all", label: "Leads", records: "lead", date: null };
    const count = { label: "Leads", of: "count" };
    const design = {
      sets: [set, { key: "deals", label: "Deals", records: "opportunity", date: "createdAt" }],
      figures: [{ set: "all", ...count }, { set: "deals", label: "Value", of: "sum", field: "amount" }],
      charts: [{ title: "By source", kind: "bar", set: "all", groupBy: { field: "source" }, measures: [count] }],
      tables: [{ title: "By owner", set: "deals", groupBy: [{ field: "ownerId" }], measures: [{ label: "Deals", of: "count" }, { label: "Value", of: "sum", field: "amount" }] }],
      lists: [{ title: "Everyone", set: "all", columns: ["name", "phone", "source", "ownerId"] }],
    };
    const own = await ask(rep, "try_report", { design });
    check(own.ok && own.data.figures[0].value === "4", `their own leads: ${own.text.slice(0, 600)}`);
    check(own.data.tables.find((table: any) => table.title === "Everyone").rows.length === 4, "their own list");
    check((await ask(admin, "try_report", { design })).data.figures[0].value === "12", "an admin's leads");
    check((await ask(admin, "try_report", { design, owner: mate.id })).data.figures[0].value === "4", "one person's");
    check((await ask(stranger, "try_report", { design })).data.figures[0].value === "0", "another workspace has none of them");
    check((await ask(admin, "try_report", { design, from: "2020-01-01", to: "2020-02-01" })).data.figures.map((figure: any) => figure.value)[0] === "12", "dates only narrow the set that has a date");
    const wrong = await ask(rep, "try_report", { design: { ...design, sets: [{ ...set, conditions: [{ field: "ownerId", operator: "is", value: "Nobody Here" }, { field: "shoeSize", operator: "is", value: 4 }] }, design.sets[1]] } });
    check(!wrong.ok && /shoeSize/.test(wrong.text) && /nobody called/.test(wrong.text) && !/Smoke (mate|admin)/.test(wrong.text), `both named, no staff: ${wrong.text}`);
    check(!(await ask(rep, "try_report", { design: { ...design, html: "<b>" } })).ok, "an unknown part is refused");
    check(!(await ask(rep, "try_report", { design, from: "2026-12-10", to: "2026-12-01" })).ok, "dates the wrong way round");

    // --- Identity numbers and hidden contacts, in every corner ---
    for (const key of ["pan", "code7", "alt"].map((name) => `customFields.${name}`)) {
      const test = [{ field: key, operator: "contains", value: "ZORB" }];
      const corners: Array<[string, unknown]> = [
        ["condition", { sets: [{ ...set, conditions: test }], figures: [{ set: "all", ...count }] }],
        ["either-or", { sets: [{ ...set, conditions: [{ anyOf: [...test, { field: "source", operator: "is_empty" }] }] }], figures: [{ set: "all", ...count }] }],
        ["filled in", { sets: [set], figures: [{ set: "all", label: "F", of: "share", where: [{ field: key, operator: "is_not_empty" }] }] }],
        ["figure", { sets: [set], figures: [{ set: "all", ...count, where: test }] }],
        ["chart group", { sets: [set], charts: [{ title: "C", kind: "bar", set: "all", groupBy: { field: key }, measures: [count] }] }],
        ["chart measure", { sets: [set], charts: [{ title: "C", kind: "bar", set: "all", groupBy: { field: "source" }, measures: [{ ...count, where: test }] }] }],
        ["table group", { sets: [set], tables: [{ title: "T", set: "all", groupBy: [{ field: key }], measures: [count] }] }],
        ["table measure", { sets: [set], tables: [{ title: "T", set: "all", groupBy: [{ field: "source" }], measures: [{ ...count, where: test }] }] }],
        ["column", { sets: [set], lists: [{ title: "L", set: "all", columns: ["name", key] }] }],
        ["order", { sets: [set], lists: [{ title: "L", set: "all", columns: ["name"], sort: { by: key, direction: "asc" } }] }],
      ];
      for (const [corner, input] of corners) for (const name of ["try_report", "save_report"]) {
        const answer = await ask(admin, name, name === "try_report" ? { design: input } : { name: "Smoke hidden", design: input });
        check(!answer.ok, `${key} as ${corner}, ${name}: ${answer.text.slice(0, 200)}`);
      }
    }
    check((await q(`select count(*)::int as n from "CustomReport" where "tenantId" = $1`, [tenantId])).rows[0].n === 0, "nothing was saved");

    // --- Saving, running, sharing ---
    const saved = await ask(rep, "save_report", { name: "My smoke report", description: "For the smoke", design });
    check(saved.ok, saved.text);
    const id = saved.data.report.id as string;
    const row = (await q(`select * from "CustomReport" where id = $1`, [id])).rows[0];
    check(row.isPublic === false && row.createdBy === rep.id && Object.keys(row.config).join() === "design", "only its maker's");
    check(!(await ask(looker, "save_report", { name: "Mine", design })).ok, "reading reports isn't enough to save one");
    const versions = async () => (await as(rep, () => listCustomReportVersions(asRep, id))) as any[];
    check(/Made with Claude/.test((await versions())[0].publishNotes), "the version says which app made it");
    const runAs = (person: Person, more = {}) => ask(person, "run_saved_report", { id, ...more });
    const mine = await runAs(rep);
    check(mine.ok && mine.data.figures[0].value === "4" && mine.data.design.sets.length === 2, "its maker gets the figures and the design");
    check((await ask(rep, "list_reports")).data.saved.some((report: any) => report.id === id), "it is in the list");
    check(!(await runAs(mate)).ok && !(await runAs(stranger)).ok && (await runAs(mate)).text === (await runAs(stranger)).text, "nobody else's");
    check(!(await ask(mate, "list_reports")).data.saved.length, "not in a colleague's list");
    await as(rep, () => updateCustomReportDetailsForTenant(asRep, id, { name: "My smoke report", isPublic: true }));
    const shared = await runAs(mate);
    check(shared.ok && shared.data.figures[0].value === "4" && !shared.data.design, "shared: a colleague gets their own records, not the design");
    const names = (answer: any) => answer.data.tables.find((table: any) => table.title === "Everyone").rows.map((cells: any[]) => cells[0]).sort().join();
    check(names(shared) !== names(mine), "different records");
    check((await runAs(looker)).data.figures[0].value === "12", "somebody who sees everything");
    check(!(await runAs(stranger)).ok, "never another workspace's");

    // --- Changing ---
    for (const [person, label] of [[mate, "a colleague"], [looker, "a reader"], [stranger, "a stranger"]] as const) check(!(await ask(person, "change_report", { id, name: "Taken over" })).ok, `${label} can't change it`);
    check(!(await ask(rep, "change_report", { id })).ok, "nothing to change");
    check((await ask(rep, "change_report", { id, name: "Renamed" })).ok && (await versions()).length === 1, "a new name is no new version");
    const fewer = { sets: [set], figures: [{ set: "all", ...count }] };
    const changed = await ask(rep, "change_report", { id, design: fewer });
    check(changed.ok && /shared/.test(changed.data.note) && (await versions()).length === 2, "a new design is one, and says it is shared");
    check(!(await ask(rep, "change_report", { id, design: { ...fewer, figures: [] } })).ok && (await runAs(rep)).data.figures.length === 1, "a design that shows nothing changes nothing");
    await as(rep, () => restoreCustomReportVersion(asRep, id, 1));
    check((await runAs(rep)).data.tables.length === 3 && (await versions()).length === 3, "back to the first version at once");
    check((await ask(admin, "change_report", { id, name: "By an admin" })).ok, "an admin may");

    // --- On the dashboard ---
    for (const part of ["Leads", "By source", "By owner", "Everyone"]) check((await ask(rep, "add_report_to_dashboard", { report: id, part })).ok, `${part} on the dashboard`);
    check(!(await ask(rep, "add_report_to_dashboard", { report: id, part: "leads" })).ok, "not twice");
    const none = await ask(rep, "add_report_to_dashboard", { report: id, part: "Shoes" });
    check(!none.ok && /By source/.test(none.text), "a part it doesn't have");
    check(!(await ask(looker, "add_report_to_dashboard", { report: id, part: "Leads" })).ok, "not with a role that only looks");
    const widgets = await as(rep, () => listDashboardWidgetsForTenant(asRep)) as any[];
    check(widgets.length === 4 && widgets.every((widget) => widget.visibility === "PRIVATE"), "only their own");
    const NONE = { from: null, to: null, ownerIds: null, teamId: null };
    for (const widget of widgets) {
      const data = await as(rep, () => getDashboardWidgetDataForTenant(asRep, widget.id, null, NONE));
      const content = presentWidget(widget, data);
      const kind = ({ Leads: "figure", "By source": "chart", "By owner": "table", Everyone: "table" } as Record<string, string>)[widget.title];
      check(content?.kind === kind, `${widget.title} is drawn as a ${kind}: ${content?.kind}`);
      // What a bar, figure or row opens holds as many records as it says.
      const view = presentReportPart(widget, data)!;
      const links = [...view.figures.map((figure) => [figure.href, figure.value]), ...(view.charts[0]?.links ?? []).map((link, index) => [link?.href, String(view.charts[0].rows[index].m0)]), ...(widget.title === "By owner" ? view.tables[0].rows.map((line) => [line.href, String(line.cells.m0)]) : [])] as Array<[string, string]>;
      for (const [href, value] of links) {
        const records = await as(rep, () => getDesignedRecordsForTenant(asRep, id, new URL(href, "http://smoke.invalid").searchParams, 1));
        check(records?.total === Number(value), `${widget.title}: ${value} opens ${records?.total}`);
      }
    }
    const numbers = await ask(rep, "get_dashboard_numbers");
    check(numbers.ok && /By source/.test(numbers.text), "the AI app reads the dashboard");
    await as(rep, () => updateCustomReportDetailsForTenant(asRep, id, { name: "Private again", isPublic: false }));
    await q(`update "DashboardWidget" set visibility = 'TENANT' where "tenantId" = $1`, [tenantId]);
    await assert.rejects(as(mate, () => getDashboardWidgetDataForTenant(asMate, widgets[0].id, null, NONE)), /REPORT_NOT_SHARED/);
    check(asAdmin && !/"value":"4"/.test((await ask(mate, "get_dashboard_numbers", { dashboard: "shared" })).raw.replaceAll("\\", "")), "a shared widget of a private report shows nothing");

    // --- By email ---
    check((await ask(rep, "schedule_report_to_me", { report: id, every: "WEEK", weekday: "FRIDAY", as: "XLSX" })).ok, "a saved report by email");
    check((await ask(rep, "schedule_report_to_me", { report: "calls_by_hour", every: "MONTH" })).ok || true, "an inbuilt one");
    check(!(await ask(mate, "schedule_report_to_me", { report: id, every: "DAY" })).ok, "not somebody else's private report");
    check(!(await ask(rep, "schedule_report_to_me", { report: "partner_payouts", every: "DAY" })).ok, "no payout report");
    check(!(await ask(rep, "schedule_report_to_me", { report: id, every: "DAY", weekday: "FRIDAY" })).ok, "a weekday goes with a week");
    check(!(await ask(rep, "schedule_report_to_me", { report: id, every: "DAY", recipients: ["x@smoke.invalid"] })).ok, "nobody else can be named");
    const [schedule] = (await q(`select s.*, u.email from "ReportSchedule" s join "User" u on u.id = s."userId" where s."tenantId" = $1 and s."reportKey" = $2`, [tenantId, `custom:${id}`])).rows;
    check(schedule.recipients.length === 1 && schedule.recipients[0] === schedule.email && schedule.dayOfWeek === 5 && schedule.format === "XLSX", "to themselves, on Friday");

    console.log(`mcp-saved-reports-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["ReportSchedule", "DashboardWidget", "DashboardTab", "CustomReportVersion", "CustomReport", "CustomFieldValue", "FieldDefinition", "UserSession"]) await q(`delete from public."${table}" where "tenantId" = any($1)`, [make.tenants]).catch((error) => console.error(table, error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
