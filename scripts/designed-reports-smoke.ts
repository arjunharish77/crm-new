/**
 * Local-only real-database check (27 Dec 2026, docs/crm/modules/mcp.md): the saved reports an AI app designs.
 *   - every field works with every comparison, group, measure and list it says it takes;
 *   - a figure, bar and row always equal the number of records they open;
 *   - each person gets their own records, and nothing that uses a field hidden from them;
 *   - what isn't understood is refused with its place, whoever sends it, and files follow the same rules.
 * Temporary workspace, removed afterwards. Run: tsx scripts/designed-reports-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { designFilterSupport, designOf, DESIGN_RECORDS, presentDesignedReport, type DesignCondition, type ReportDesign } from "../src/lib/designed-report";
import { cloneCustomReportForTenant, createCustomReportForTenant, restoreCustomReportVersion, updateCustomReportForTenant } from "../src/lib/repositories/reports-dashboards-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { getCustomReportForTenant, listCustomReportsForTenant } from "../src/lib/server/crm";
import { checkedDesign, designedReportSheets, DesignProblemError, getDesignedPartForTenant, getDesignedRecordsForTenant, getDesignedReportForTenant, runDesignFor } from "../src/lib/server/designed-reports";
import { OPERATORS } from "../src/lib/server/designed-reports/check";
import { fieldCatalog } from "../src/lib/server/designed-reports/fields";
import { assertExportAllowed, sensitiveColumnsForExport, sheetsToXlsxBuffer } from "../src/lib/server/exports";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const PHONE = "+919822233344";
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (value: unknown, expected: unknown, label: string) => { assert.deepEqual(value, expected, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace("Designed reports smoke");
    const other = await make.workspace("Designed reports smoke, another");
    for (const key of ["REPORTS", "OPPORTUNITIES", "CASES", "SERVICE_DESK", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from "PlatformModule" where key = $3 on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId, key]);
    const full = { leads: "full", opportunities: "full", activities: "full", tasks: "full", reports: "full", exports: "full", cases: "full" };
    const admin = await make.admin(tenantId);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules: full });
    const mate = await make.person(tenantId, "mate", { recordAccess: "OWN", modules: full });
    const lead = await make.person(tenantId, "team-lead", { recordAccess: "TEAM", modules: full });
    const noMoney = await make.person(tenantId, "no-money", { recordAccess: "ALL", modules: full });
    const noPhone = await make.person(tenantId, "no-phone", { recordAccess: "ALL", modules: full });
    const noLeads = await make.person(tenantId, "no-leads", { recordAccess: "ALL", modules: { ...full, leads: "none" } });
    const noFiles = await make.person(tenantId, "no-files", { recordAccess: "ALL", modules: full });
    const stranger = await make.admin(other);
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'North')`, [team, tenantId]);
    await q(`update "User" set "teamId" = $1 where id = any($2)`, [team, [rep.id, mate.id, lead.id]]);
    const hide = async (person: Person, fieldPermissions: unknown, more: Record<string, unknown> = {}) => {
      const id = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Smoke ${id.slice(0, 6)}`, JSON.stringify({ fieldPermissions, ...more })]);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [person.id, id]);
    };
    await hide(noMoney, { opportunity: { amount: "hidden" } });
    await hide(noFiles, {}, { actions: { lead: { view: true, export: false } } });
    await hide(noPhone, { lead: { phone: "hidden", email: "hidden" } });

    // --- Records ---
    const kind = make.of(tenantId);
    const leads: string[] = [];
    const deals: string[] = [];
    const sources = ["Google", "Walk in", `Ask ${PHONE}`, null];
    for (let index = 0; index < 24; index++) {
      const owner = [rep, mate, admin][index % 3];
      const id = await make.lead(owner, `Student ${index}${index === 2 ? ` ${PHONE}` : ""}`, `+9198000000${String(index).padStart(2, "0")}`, `student${index}@smoke.invalid`, { source: sources[index % 4], status: index % 5 === 0 ? "CONVERTED" : "NEW", score: index * 3, createdAt: day(index * 4) });
      leads.push(id);
      const deal = await make.opportunity(owner, id, `Deal ${index}`, { stage: index % 4 === 0 ? 1 : 0, amount: 1000 * (index + 1) });
      deals.push(deal);
      await q(`update "Opportunity" set "createdAt" = $2, "closedAt" = $3, "expectedCloseDate" = $4 where id = $1`, [deal, day(index * 4), index % 4 === 0 ? day(index) : null, day(index - 10)]);
      if (index % 2 === 0) {
        const said = await make.activity(owner, id, "Called", deal);
        await q(`update "Activity" set "createdAt" = $2 where id = $1`, [said, day(index)]);
      }
      if (index % 3 === 0) await make.task(owner, `Call ${index}`, id, day(index - 5));
    }
    await q(`update "StageDefinition" set "isWon" = "isClosed", probability = 40 where "tenantId" = $1`, [tenantId]);
    // The rep's own deal, on a lead only the admin can open.
    const closedLead = await make.lead(admin, "Zorbina Kapoor", "+919811100022", "zorbina@smoke.invalid", { source: "Zorbsource" });
    const shared = await make.opportunity(rep, closedLead, "Linked deal", { amount: 77 });
    for (const [key, label, type, column, value] of [["city", "City", "TEXT", "valueString", "Pune"], ["fee", "Fee", "NUMBER", "valueNumber", 500], ["visit", "Visit", "DATE", "valueDate", day(3)], ["hostel", "Hostel", "BOOLEAN", "valueBoolean", true], ["alt", "Alternate mobile", "PHONE", "valueString", "9811100011"], ["likes", "Likes", "MULTI_SELECT", "valueJson", JSON.stringify(["a", "b"])]] as const) {
      const id = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, true, true, now())`, [id, tenantId, kind.objects.lead, key, label, type]);
      await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "${column}", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), tenantId, id, leads[0], value]);
    }

    const user = async (person: Person) => (await getActingUserById(person.id)) as any;
    const [asAdmin, asRep, asMate, asLead, asNoMoney, asNoPhone, asNoLeads, asNoFiles, asStranger] = await Promise.all([admin, rep, mate, lead, noMoney, noPhone, noLeads, noFiles, stranger].map(user));
    const personOf = (acting: any) => ({ id: acting.id, tenantId: acting.tenantId, roleId: acting.roleId }) as Person;
    const within = <T>(acting: any, run: () => Promise<T>) => as(personOf(acting), run);
    const design = (acting: any, input: unknown) => within(acting, () => checkedDesign(acting, input));
    const run = (acting: any, input: ReportDesign, filters = NO_REPORT_FILTERS) => within(acting, () => runDesignFor(acting, input, filters));
    const problems = async (acting: any, input: unknown): Promise<string> => {
      try { await design(acting, input); } catch (error) { if (error instanceof DesignProblemError) return error.problems.join("\n"); throw error; }
      return "";
    };

    // --- Every field, in every way it says it can be used ---
    const operand = (type: string, operator: string, codes?: readonly string[]): DesignCondition["value"] => {
      if (operator === "is_empty" || operator === "is_not_empty") return undefined;
      if (["in_last_days", "not_in_last_days", "older_than_days", "in_next_days"].includes(operator)) return 14;
      if (operator === "in_period") return "@this_month";
      if (type === "date") return "2026-12-01";
      if (type === "yesno") return true;
      if (["number", "money", "days", "minutes"].includes(type)) return 5;
      return codes?.[0] ?? "x";
    };
    const tries: Array<{ label: string; input: ReportDesign }> = [];
    for (const records of DESIGN_RECORDS) {
      const catalog = await within(asAdmin, () => fieldCatalog(tenantId, records));
      const set = { key: "all", label: "All", records, date: null };
      const count = { label: "Records", of: "count" as const };
      for (const field of catalog.fields.values()) {
        const label = `${records}.${field.key}`;
        const conditions: DesignCondition[] = [];
        if (field.uses.includes("filter")) {
          for (const operator of OPERATORS[field.type] ?? []) {
            // Ids are looked up when a design is checked; here only the SQL is on trial, so an unknown one is fine.
            const value = operand(field.type, operator, field.codes);
            conditions.push({ field: field.key, operator, ...(value === undefined ? {} : { value }) });
            if (operator === "is" && !["yesno", "date"].includes(field.type)) conditions.push({ field: field.key, operator, value: [value as string, value as string] });
          }
        }
        // Six figures to a report, as the design allows.
        for (let index = 0; index < conditions.length; index += 6) tries.push({ label: `${label} conditions ${index}`, input: { version: 1, period: "ALL_TIME", sets: [set], figures: conditions.slice(index, index + 6).map((item, place) => ({ set: "all", label: `F${place}`, of: "count", where: [item] })) } });
        if (field.uses.includes("group")) {
          const groupings = field.type === "date" ? (["day", "week", "month"] as const).map((by) => ({ field: field.key, by })) : [{ field: field.key }];
          tries.push({ label: `${label} groups`, input: { version: 1, period: "ALL_TIME", sets: [set], tables: groupings.map((group, place) => ({ title: `T${place}`, set: "all", groupBy: [group], measures: [count] })) } });
        }
        if (field.uses.includes("measure")) tries.push({ label: `${label} measures`, input: { version: 1, period: "ALL_TIME", sets: [set], figures: (["sum", "average", "lowest", "highest"] as const).map((of) => ({ set: "all", label: of, of, field: field.key })) } });
        if (field.uses.includes("column")) tries.push({ label: `${label} column`, input: { version: 1, period: "ALL_TIME", sets: [set], lists: [{ title: "L", set: "all", columns: [field.key], sort: { by: field.key, direction: "asc" } }] } });
        if (field.type === "date") tries.push({ label: `${label} as the page's dates`, input: { version: 1, period: "ALL_TIME", sets: [{ ...set, date: field.key }], figures: [{ set: "all", ...count }] } });
      }
    }
    const totals = new Map<string, number>();
    for (const [records, table] of [["lead", "Lead"], ["opportunity", "Opportunity"], ["activity", "Activity"], ["task", "Task"], ["case", "Case"], ["application", "Application"]] as const) totals.set(records, Number((await q(`select count(*) as n from "${table}" where "tenantId" = $1`, [tenantId])).rows[0].n));
    const attempt = async ({ label, input }: (typeof tries)[number]) => {
      try {
        const result = await run(asAdmin, input, label.endsWith("dates") ? { ...NO_REPORT_FILTERS, from: "2020-01-01", to: "2030-01-01" } : NO_REPORT_FILTERS);
        same(result.notes, [], `${label}: nothing left out`);
        // Groups together hold every record exactly once.
        for (const table of input.tables ? result.tables : []) same(table.rows.reduce((sum, row) => sum + Number(row.cells.m0), 0), totals.get(input.sets[0].records), `${label}: ${table.title} adds up`);
        // And so do the two halves of "filled in or not".
        const halves = (input.figures ?? []).flatMap((figure, index) => (["is_empty", "is_not_empty"].includes((figure.where?.[0] as DesignCondition | undefined)?.operator ?? "") ? [Number(result.figures[index].value)] : []));
        if (halves.length === 2) same(halves[0] + halves[1], totals.get(input.sets[0].records), `${label}: empty and filled in add up`);
      } catch (error: any) {
        throw new Error(`${label}: ${error?.message}`, { cause: error });
      }
    };
    for (let index = 0; index < tries.length; index += 6) await Promise.all(tries.slice(index, index + 6).map(attempt));

    // --- A real report ---
    const risk = {
      period: "ALL_TIME",
      sets: [
        { key: "risk", label: "Deals at risk", records: "opportunity", date: null, conditions: [{ field: "stageCategory", operator: "is", value: "OPEN" }, { field: "lastActivityAt", operator: "not_in_last_days", value: 14 }] },
        { key: "deals", label: "Deals", records: "opportunity", date: "createdAt" },
      ],
      figures: [{ set: "risk", label: "At risk", of: "count" }, { set: "risk", label: "Value at risk", of: "sum", field: "amount" }, { set: "deals", label: "Won", of: "share", where: [{ field: "stageCategory", operator: "is", value: "won" }] }],
      charts: [
        { title: "By stage", kind: "bar", set: "deals", groupBy: { field: "stageId" }, measures: [{ label: "Deals", of: "count" }] },
        { title: "By month", kind: "line", set: "deals", groupBy: { field: "createdAt", by: "month" }, measures: [{ label: "Deals", of: "count" }] },
        { title: "Steps", kind: "funnel", set: "deals", measures: [{ label: "All", of: "count" }, { label: "Enrolled", of: "count", where: [{ field: "stageId", operator: "is", value: "Enrolled" }] }] },
      ],
      tables: [{ title: "By owner", set: "risk", groupBy: [{ field: "ownerId" }], measures: [{ label: "Deals", of: "count" }, { label: "Amount", of: "sum", field: "amount" }], sort: { by: "Amount", direction: "desc" } }, { title: "Owner and source", set: "deals", groupBy: [{ field: "ownerId" }, { field: "leadSource" }], measures: [{ label: "Deals", of: "count" }] }],
      lists: [{ title: "The deals", set: "risk", columns: ["title", "lead", "amount", "ownerId", "lastActivityAt"], sort: { by: "amount", direction: "desc" }, limit: 5 }],
    };
    const checked = await design(asAdmin, risk);
    check(JSON.stringify(checked).includes(kind.stages[1]) && checked.version === 1 && JSON.stringify(checked).includes('"WON"'), "names became ids, and choices their own spelling");
    const expected = async (owner: string | null) => (await q(
      `select count(*)::int as n, coalesce(sum(amount), 0)::float8 as total from "Opportunity" o join "StageDefinition" s on s.id = o."stageId"
        where o."tenantId" = $1 and not s."isClosed" and ($2::text is null or o."ownerId" = $2)
          and not exists (select 1 from "Activity" a where a."opportunityId" = o.id and a."createdAt" >= (date_trunc('day', now() at time zone 'Asia/Kolkata') - interval '14 days') at time zone 'Asia/Kolkata')`, [tenantId, owner])).rows[0];
    const show = async (acting: any, id: string, value: string, more = "") => within(acting, () => getDesignedRecordsForTenant(acting, id, new URLSearchParams(`range=ALL_TIME${more}&${new URLSearchParams({ show: value })}`), 1));

    const saved = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Pipeline at risk", module: "ANYTHING", config: { design: risk as any, extra: "no" }, chartType: "SAVED_VIEW", isPublic: true }));
    same([saved.module, saved.chartType, Object.keys(saved.config), Number(saved.currentVersion)], ["OPPORTUNITIES", "TABLE", ["design"], 1], "only what was checked is stored, and published");
    const open = (acting: any, address = "range=ALL_TIME", id = saved.id) => within(acting, () => getDesignedReportForTenant(acting, id, new URLSearchParams(address)));

    // Each person's own records, and every number equal to what it opens.
    for (const [acting, owner, name] of [[asAdmin, null, "admin"], [asRep, rep.id, "rep"], [asMate, mate.id, "mate"]] as const) {
      const result = (await open(acting))!;
      const want = await expected(owner);
      same([result.figures[0].value, result.figures[1].value], [want.n, want.total], `${name}: the figures match the database`);
      same(result.notes, [], `${name}: nothing left out`);
      const opens = [
        ...result.figures.slice(0, 1).map((item) => ({ of: item.label, show: item.show!, count: item.value })),
        ...result.charts.flatMap((chart) => chart.rows.map((row) => ({ of: `${chart.title} ${row.label}`, show: row.show!, count: row.values.m0 }))),
        ...result.tables.filter((table) => !table.key.startsWith("list")).flatMap((table) => table.rows.map((row) => ({ of: `${table.title} ${row.id}`, show: row.show!, count: row.cells.m0 as number }))),
      ].filter((item) => item.show);
      check(opens.length > 8, `${name}: most of it opens`);
      for (const item of opens) {
        const found = (await show(acting, saved.id, item.show))!;
        same(found.total, item.count, `${name}: "${item.of}" opens as many records as it counts`);
        if (owner) check(found.rows.every((row) => [...deals, shared].includes(row.id)), `${name}: "${item.of}" are deals`);
      }
      const list = result.tables.find((table) => table.key === "list0")!;
      check(list.rows.length <= 5 && (want.n > 5) === !!list.showAll, `${name}: a long list says there is more`);
      if (list.showAll) same((await show(acting, saved.id, list.showAll))!.total, want.n, `${name}: and opens all of them`);
    }
    const teamWide = (await open(asLead))!;
    const [own, others] = [await expected(rep.id), await expected(mate.id)];
    same(teamWide.figures[0].value, own.n + others.n, "a team lead gets the team's");
    same((await open(asLead, `range=ALL_TIME&owner=${rep.id}`))!.figures[0].value, own.n, "and one person's with the owner filter");
    same((await open(asRep, `range=ALL_TIME&owner=${mate.id}`))!.figures[0].value, 0, "the owner filter never widens what a rep sees");
    same((await open(asAdmin, `range=ALL_TIME&team=${team}`))!.figures[0].value, own.n + others.n, "the team filter");
    const recent = (await open(asAdmin, `from=${day(10).toISOString().slice(0, 10)}&to=${day(-1).toISOString().slice(0, 10)}`))!;
    check(recent.figures[0].value === (await expected(null)).n && recent.charts[0].rows.reduce((sum, row) => sum + Number(row.values.m0), 0) < 6, "dates narrow what goes by dates, and leave what is about now");

    // A lead they can't open: their own deal on it gives its name, and nothing else of it, nor a link to it.
    const repSees = JSON.stringify([await open(asRep), await show(asRep, saved.id, JSON.stringify({ p: "f", i: 0 }))]);
    check(repSees.includes("Zorbina Kapoor"), "a lead known through their own deal is named");
    check(!repSees.includes(closedLead) && !/Zorbsource|98111000|zorbina@/.test(repSees), "but not linked, nor is anything else of it shown");
    check(/Zorbina/.test(JSON.stringify(await show(asAdmin, saved.id, JSON.stringify({ p: "t", i: 0, g: [rep.id] })))), "the admin does see its name");

    // Hidden fields: the parts that need them go, and say so; nothing gives the value away.
    const poor = (await open(asNoMoney))!;
    same(poor.figures.map((item) => item.label), ["At risk", "Won"], "the amount's figure is gone");
    check(poor.notes.some((note) => /Value at risk.*hidden from you/.test(note)) && poor.notes.some((note) => /By owner.*hidden/.test(note)) && poor.notes.some((note) => /The deals.*without Amount/.test(note)), `and the page says why: ${poor.notes.join(" | ")}`);
    check(!/"money"|"amount"|24000/.test(JSON.stringify({ ...poor, notes: [], sets: [] })), "no amount anywhere in the answer");
    await assert.rejects(() => show(asNoMoney, saved.id, JSON.stringify({ p: "f", i: 1 })), /REPORT_PART_CLOSED/); checks++;
    const bySource = await design(asAdmin, { sets: [{ key: "l", label: "Leads", records: "lead", date: "createdAt" }], tables: [{ title: "Sources", set: "l", groupBy: [{ field: "source" }], measures: [{ label: "Leads", of: "count" }] }], lists: [{ title: "Leads", set: "l", columns: ["name", "phone", "email", "source"], limit: 100 }] });
    const shy = JSON.stringify(await run(asNoPhone, bySource));
    check(!/98222|33344|\+9198|student\d+@/.test(shy) && /Student 2/.test(shy) && /shown without Phone, Email/.test(shy), "a hidden number is not in a name, a source or a column");
    const byNumber: ReportDesign = { version: 1, period: "ALL_TIME", sets: [{ key: "l", label: "Leads", records: "lead", date: null }], figures: ["98222", "9822233344", "33344"].map((value) => ({ set: "l", label: value, of: "count", where: [{ field: "source", operator: "contains", value }] })) };
    same((await run(asNoPhone, byNumber)).figures.map((item) => item.value), [0, 0, 0], "nor can it be found out piece by piece");
    check((await run(asAdmin, byNumber)).figures.every((item) => item.value === 6) && /9822233344/.test(JSON.stringify(await run(asAdmin, bySource))), "while someone who may see it finds and reads it");
    const none = await run(asNoLeads, bySource);
    check(!none.tables.length && none.notes.length === 2 && !/Student|Google/.test(JSON.stringify(none)), "a role without leads gets nothing of a report on leads");
    const viaDeals = JSON.stringify(await open(asNoLeads));
    check(/Student/.test(viaDeals) && !/Google|Walk in/.test(viaDeals), "of a deal they can open, the student's name and nothing else of the lead");
    const students: ReportDesign = { version: 1, period: "ALL_TIME", sets: [{ key: "o", label: "Deals", records: "opportunity", date: null }], lists: [{ title: "Students", set: "o", columns: ["title", "lead", "phone", "email", "leadSource"] }] } as any;
    const [dealsNoLeads, dealsNoPhone] = [JSON.stringify(await run(asNoLeads, students)), JSON.stringify(await run(asNoPhone, students))];
    check(/student5@smoke\.invalid/.test(dealsNoLeads) && /9198000000/.test(dealsNoLeads) && !/Google|Walk in/.test(dealsNoLeads), "a deal has its student's phone and email, without access to leads");
    check(!/student\d+@|9198000000/.test(dealsNoPhone) && /Phone/.test(dealsNoPhone), "and the Leads field rules still hide them");
    check(!/9198000001"|student1@/.test(JSON.stringify(await run(asRep, students))), "only of deals the person can open");
    check(/can't be used in a condition/.test(await problems(asAdmin, { ...students, figures: [{ set: "o", label: "N", of: "count", where: [{ field: "phone", operator: "contains", value: "98" }] }] })), "a number can't be searched for piece by piece");

    // "Me" and "my team" are the person looking.
    const mine = await design(asAdmin, { sets: [{ key: "m", label: "Mine", records: "lead", date: null, conditions: [{ field: "ownerId", operator: "is", value: "@me" }] }, { key: "t", label: "Team", records: "lead", date: null, conditions: [{ field: "ownerId", operator: "is", value: "@myteam" }] }], figures: [{ set: "m", label: "Mine", of: "count" }, { set: "t", label: "Team", of: "count" }] });
    same((await run(asLead, mine)).figures.map((item) => item.value), [0, 16], "a team lead's own and their team's");
    same((await run(asAdmin, mine)).figures.map((item) => item.value), [9, 0], "an admin without a team has nobody in it, not everybody");

    // --- Refusals ---
    const base = { sets: [{ key: "a", label: "A", records: "lead", date: null }], figures: [{ set: "a", label: "N", of: "count" }] };
    const withWhere = (where: unknown) => ({ ...base, figures: [{ set: "a", label: "N", of: "count", where: [where] }] });
    for (const [label, input, words] of [
      ["an unknown field", withWhere({ field: "salary", operator: "is", value: "1" }), /no field "salary"/],
      ["SQL in a field's name", withWhere({ field: 'id" or 1=1 --', operator: "is", value: "1" }), /figures\.0\.where/],
      ["a field of the language", withWhere({ field: "constructor", operator: "is", value: "1" }), /no field "constructor"/],
      ["a phone in a condition", withWhere({ field: "phone", operator: "contains", value: "98" }), /can't be used in a condition/],
      ["a phone field of the workspace", withWhere({ field: "customFields.alt", operator: "is", value: "98" }), /can't be used in a condition/],
      ["several choices", withWhere({ field: "customFields.likes", operator: "is", value: "a" }), /several choices/],
      ["a comparison the field doesn't take", withWhere({ field: "source", operator: "more_than", value: 3 }), /can't be compared with more_than/],
      ["a status nobody has", withWhere({ field: "status", operator: "is", value: "Sleeping" }), /there is no "Sleeping"/],
      ["a condition without its value", withWhere({ field: "source", operator: "is" }), /needs a value/],
      ["an extra word", { ...base, sql: "select 1" }, /sql/i],
      ["a set nobody uses", { ...base, sets: [...base.sets, { key: "b", label: "B", records: "lead", date: null }] }, /nothing uses "b"/],
      ["payout figures", { ...base, sets: [{ key: "a", label: "A", records: "payout", date: null }] }, /sets\.0\.records/],
      ["an empty report", { sets: base.sets }, /shows nothing/],
      ["adding up words", { ...base, figures: [{ set: "a", label: "N", of: "sum", field: "source" }] }, /isn't a number/],
    ] as const) check(words.test(await problems(asAdmin, input)), `refused with its place: ${label}: ${await problems(asAdmin, input)}`);
    check(/hidden from you/.test(await problems(asNoMoney, risk)) && /can't open/.test(await problems(asNoLeads, base)), "nobody can design with what is closed to them");
    for (const [label, config] of [["a raw design", { design: { version: 1, sets: [{ key: "a", label: "A", records: "lead", date: null }], figures: [{ set: "a", label: "N", of: "count", where: [{ field: "1=1", operator: "is", value: "1" }] }] } }], ["another version", { design: { version: 2, sets: [] } }], ["a word for a design", { design: "drop" }]] as const) {
      await assert.rejects(() => within(asRep, () => createCustomReportForTenant(asRep, { name: "Bad", module: "LEADS", config: config as any })), DesignProblemError, label);
      await assert.rejects(() => within(asAdmin, () => updateCustomReportForTenant(asAdmin, saved.id, { name: "Bad", module: "LEADS", config: config as any })), DesignProblemError, label);
      checks += 2;
    }
    // A row changed behind the CRM's back is not run either.
    const planted = randomUUID();
    await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "isActive", "createdBy", "createdAt", "updatedAt", "currentVersion") values ($1, $2, 'Planted', 'LEADS', $3, 'TABLE', true, true, $4, now(), now(), 1)`, [planted, tenantId, JSON.stringify({ design: { version: 1, period: "ALL_TIME", sets: [{ key: "a", label: "A", records: "lead", date: "1; drop" }], figures: [{ set: "a", label: "N", of: "count" }] } }), admin.id]);
    await assert.rejects(() => open(asAdmin, "", planted), /REPORT_DESIGN_INVALID/); checks++;

    // --- Whose report it is ---
    const secret = await within(asRep, () => createCustomReportForTenant(asRep, { name: "Mine only", module: "LEADS", config: { design: base as any }, isPublic: false }));
    check(await open(asRep, "", secret.id) && !(await open(asMate, "", secret.id)) && await open(asAdmin, "", secret.id), "a private report opens for its maker and admins only");
    check(!(await open(asStranger)) && !(await show(asStranger, saved.id, JSON.stringify({ p: "f", i: 0 }))), "another workspace gets nothing");
    await assert.rejects(() => within(asMate, () => updateCustomReportForTenant(asMate, saved.id, { name: "Taken", module: "LEADS", config: { design: base as any } })), /FORBIDDEN/); checks++;
    const renamed = await within(asAdmin, () => updateCustomReportForTenant(asAdmin, saved.id, { name: "Deals at risk", module: "OPPORTUNITIES", config: saved.config }));
    same([renamed.name, Number(renamed.currentVersion)], ["Deals at risk", 1], "a new name is not a new version");
    const changed = await within(asAdmin, () => updateCustomReportForTenant(asAdmin, saved.id, { name: "Deals at risk", module: "X", config: { design: base as any }, versionNote: "Changed by an AI app" }));
    same([changed.module, Number(changed.currentVersion)], ["LEADS", 2], "a new design is");
    await within(asAdmin, () => restoreCustomReportVersion(asAdmin, saved.id, 1));
    same((await open(asAdmin))!.figures.length, 3, "a restored version is what runs at once: its page has no draft");

    // --- What no longer exists ---
    const gone = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "By city", module: "LEADS", config: { design: { ...base, tables: [{ title: "Cities", set: "a", groupBy: [{ field: "customFields.city" }], measures: [{ label: "Leads", of: "count" }] }] } as any } }));
    same((await open(asAdmin, "", gone.id))!.tables[0].rows.length, 2, "a custom field works");
    await q(`update "FieldDefinition" set "isActive" = false where "tenantId" = $1 and key = 'city'`, [tenantId]);
    const without = (await open(asAdmin, "", gone.id))!;
    check(without.figures.length === 1 && !without.tables.length && /no longer in this workspace/.test(without.notes.join()), "a field that was removed takes only its own part with it");

    // --- Files ---
    const sheets = (acting: any, address: string, id = saved.id) => within(acting, () => designedReportSheets(acting, id, new URLSearchParams(address), "Asia/Kolkata", "data"));
    const file = (await sheets(asAdmin, "range=ALL_TIME"))!;
    const all = (await expected(null)).n;
    check(file.sheets[0].title === "Summary" && file.sheets.find((sheet) => sheet.title.startsWith("The deals"))!.rows.length === all, "a file has the figures and every record of a list");
    same((await sheets(asRep, "range=ALL_TIME"))!.sheets.find((sheet) => sheet.title.startsWith("The deals"))!.rows.length, own.n, "and only their own for a rep");
    same((await sheets(asAdmin, `range=ALL_TIME&${new URLSearchParams({ show: JSON.stringify({ p: "f", i: 0 }) })}`))!.sheets[0].rows.length, all, "one figure's records");
    for (const bad of ["show=", "show=all", `show=${encodeURIComponent('{"p":"x","i":0}')}`, `show=${encodeURIComponent('{"p":"f","i":9}')}`]) { await assert.rejects(() => sheets(asAdmin, `range=ALL_TIME&${bad}`), /EXPORT_NOT_ALLOWED/, bad); checks++; }
    await assert.rejects(() => sheets(asNoMoney, `range=ALL_TIME&${new URLSearchParams({ show: JSON.stringify({ p: "f", i: 1 }) })}`), /EXPORT_NOT_ALLOWED/); checks++;
    check((await sheets(asNoMoney, "range=ALL_TIME"))!.sheets.some((sheet) => sheet.title === "Notes") && !/Amount/.test(JSON.stringify((await sheets(asNoMoney, "range=ALL_TIME"))!.sheets.filter((sheet) => sheet.title !== "Notes"))), "a file leaves out hidden fields and says so");
    const custom = (id: string, reportFilters: Record<string, string> = {}) => ({ reportKind: "CUSTOM", customReportId: id, reportFilters });
    await within(asAdmin, () => assertExportAllowed(asAdmin, "REPORTS", custom(saved.id))); checks++;
    await assert.rejects(() => within(asMate, () => assertExportAllowed(asMate, "REPORTS", custom(secret.id))), /EXPORT_NOT_ALLOWED/); checks++;
    const totalsOnly = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Totals", module: "LEADS", config: { design: base as any }, isPublic: true }));
    await within(asNoFiles, () => assertExportAllowed(asNoFiles, "REPORTS", custom(totalsOnly.id))); checks++;
    for (const refused of [custom(totalsOnly.id, { show: JSON.stringify({ p: "f", i: 0 }) }), custom(saved.id)]) { await assert.rejects(() => within(asNoFiles, () => assertExportAllowed(asNoFiles, "REPORTS", refused)), /EXPORT_NOT_ALLOWED/, "no Export for leads: no file that names them"); checks++; }
    await q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey") values ($1, $2, 'LEADS', 'phone')`, [randomUUID(), tenantId]).catch(async () => q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdBy", "updatedAt") values ($1, $2, 'LEADS', 'phone', $3, now())`, [randomUUID(), tenantId, admin.id]));
    const asks = (filters: Record<string, unknown>) => within(asAdmin, () => sensitiveColumnsForExport(tenantId, "REPORTS", filters));
    same(await asks(custom(secret.id)), [], "totals alone need no approval");
    same(await asks(custom(secret.id, { show: JSON.stringify({ p: "f", i: 0 }) })), ["phone"], "the leads behind a figure do");
    const rule = (moduleName: string, fieldKey: string) => q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, moduleName, fieldKey]).catch(async () => q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdBy", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [randomUUID(), tenantId, moduleName, fieldKey, admin.id]));
    const contacts = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Contacts", module: "LEADS", config: { design: bySource as any } }));
    same(await asks(custom(contacts.id)), ["phone"], "and so does a list with phones");

    const studentList = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Students of deals", module: "OPPORTUNITIES", config: { design: students as any } }));
    same(await asks(custom(studentList.id)), ["phone"], "and a list of deals with their phones");

    await rule("OPPORTUNITIES", "amount");
    await rule("LEADS", "Fee");
    same((await asks(custom(saved.id))).sort(), ["amount"], "an amount that is only added up asks for approval by the opportunities' own rule");
    const fees = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Fees", module: "LEADS", config: { design: { ...base, figures: [{ set: "a", label: "Fees", of: "sum", field: "customFields.fee" }] } as any } }));
    same(await asks(custom(fees.id)), ["Fee"], "a custom field by what it is called");
    same(await asks(custom(secret.id)), [], "and totals of neither still need none");

    // --- What an earlier review found (27 Dec 2026) ---
    check(!fees.isPublic && !(await open(asMate, "", fees.id)), "a design saved without a word about sharing is its maker's");
    const people = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Of the rep", module: "OPPORTUNITIES", isPublic: true, config: { design: { sets: [{ key: "d", label: "Zebra deals", records: "opportunity", date: "createdAt", conditions: [{ field: "ownerId", operator: "is", value: rep.id }, { field: "amount", operator: "more_than", value: 4321 }] }], figures: [{ set: "d", label: "Deals", of: "count" }] } as any } }));
    for (const acting of [asMate, asNoMoney]) {
      const listed = (await within(acting, () => listCustomReportsForTenant(acting))).find((item: any) => item.id === people.id);
      const opened = await within(acting, () => getCustomReportForTenant(acting, people.id));
      check(listed && opened && !/4321|Zebra/.test(JSON.stringify([listed, opened])) && !JSON.stringify([listed.config, opened.config]).includes(rep.id), "who can't change a report doesn't get its conditions");
      same([designFilterSupport(designOf(opened.config)!).dates, designOf(opened.config)!.sets[0].records], [true, "opportunity"], "but what its page needs");
    }
    check(/4321/.test(JSON.stringify(await within(asAdmin, () => getCustomReportForTenant(asAdmin, people.id)))), "its maker gets all of it");
    await assert.rejects(() => within(asNoMoney, () => cloneCustomReportForTenant(asNoMoney, people.id, "Copy")), /ACCESS_DENIED/, "nor can they read them in a copy"); checks++;
    check((await within(asMate, () => cloneCustomReportForTenant(asMate, people.id, "Copy"))).isPublic === false, "someone who may see all of it can copy it");

    const [noReports, noOwner] = [await make.person(tenantId, "no-reports", { recordAccess: "ALL", modules: { ...full, reports: "none" } }), await make.person(tenantId, "no-owner", { recordAccess: "ALL", modules: full })];
    await hide(noOwner, { opportunity: { ownerId: "hidden" } });
    const [asNoReports, asNoOwner] = [await user(noReports), await user(noOwner)];
    const part = { kind: "figure" as const, title: "At risk" };
    await assert.rejects(() => within(asNoReports, () => getDesignedPartForTenant(asNoReports, saved.id, part, NO_REPORT_FILTERS)), /REPORT_ACCESS_DENIED/, "no Reports: not on a dashboard either"); checks++;
    await assert.rejects(() => open({ ...asRep, isPartner: true }), /REPORT_ACCESS_DENIED/, "a partner's login opens none"); checks++;
    check(!(await within(asRep, () => listCustomReportsForTenant({ ...asRep, isPartner: true }))).some((item: any) => item.config?.design), "and has none in its list");
    check((await open(asNoOwner))!.figures.length === 3, "with the owner hidden the totals are there");
    for (const address of [`range=ALL_TIME&owner=${rep.id}`, `range=ALL_TIME&team=${team}`]) {
      const veiled = (await open(asNoOwner, address))!;
      check(!veiled.figures.length && !veiled.charts.length && !veiled.tables.length && veiled.notes.every((note) => /owner|Owner/.test(note)), "but not for one person or team, which would say whose they are");
      await assert.rejects(() => show(asNoOwner, saved.id, JSON.stringify({ p: "f", i: 0 }), address.slice("range=ALL_TIME".length)), /REPORT_PART_CLOSED/); checks++;
    }

    await q(`update "CustomFieldValue" set "valueNumber" = 9822233355 where "tenantId" = $1 and "valueNumber" = 500`, [tenantId]);
    const feeList: ReportDesign = { version: 1, period: "ALL_TIME", sets: [{ key: "l", label: "Leads", records: "lead", date: null }], lists: [{ title: "Leads", set: "l", columns: ["name", "customFields.fee"], limit: 100 }] };
    check(/98222/.test(JSON.stringify(await run(asAdmin, feeList))) && !/98222/.test(JSON.stringify(await run(asNoPhone, feeList))) && /number hidden/.test(JSON.stringify(await run(asNoPhone, feeList))), "a phone number in a number field is hidden with the phones");

    // Second review (27 Dec 2026).
    const feeSum: ReportDesign = { version: 1, period: "ALL_TIME", sets: [{ key: "l", label: "Leads", records: "lead", date: null }], figures: [{ set: "l", label: "Fees", of: "sum", field: "customFields.fee" }] };
    check((await run(asNoPhone, feeSum)).notes.some((note) => /"Fee" are not counted/.test(note)) && !(await run(asAdmin, feeSum)).notes.length, "a total without such a number says so");
    const turnover = randomUUID();
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'turnover', 'Turnover', 'CURRENCY', true, true, now())`, [turnover, tenantId, kind.objects.lead]);
    await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueNumber", "updatedAt") values ($1, $2, $3, $4, 'LEAD', 1500000000, now())`, [randomUUID(), tenantId, turnover, leads[0]]);
    same((await run(asNoPhone, { ...feeSum, figures: [{ set: "l", label: "Turnover", of: "sum", field: "customFields.turnover" }] })).figures[0].value, 1500000000, "a large amount is an amount, not a phone number");
    const shareable = (name: string, conditions: unknown[]) => within(asAdmin, () => createCustomReportForTenant(asAdmin, { name, module: "LEADS", isPublic: true, config: { design: { ...feeSum, sets: [{ key: "salary_over_9", label: "Leads", records: "lead", date: null, conditions }], figures: [{ set: "salary_over_9", label: "Leads", of: "count" }] } as any } }));
    const called = await shareable("Called", [{ field: "company", operator: "contains", value: "call 9811122233" }]);
    await assert.rejects(() => within(asNoPhone, () => cloneCustomReportForTenant(asNoPhone, called.id, "Copy")), /ACCESS_DENIED/, "a number in a condition isn't read in a copy"); checks++;
    check(!/salary_over_9|98111/.test(JSON.stringify((await within(asMate, () => getCustomReportForTenant(asMate, called.id))).config)), "what a set was called stays with its maker");
    const leaver = await make.person(tenantId, "leaver", { recordAccess: "OWN", modules: full });
    const ofGone = await shareable("Of someone who left", [{ field: "ownerId", operator: "is", value: leaver.id }]);
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [leaver.id]);
    check(await within(asMate, () => cloneCustomReportForTenant(asMate, ofGone.id, "Copy of it")), "someone who has left doesn't stop a copy");
    await rule("TASKS", "dueAt");
    await rule("TASKS", "status");
    const planned = await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name: "Planned", module: "LEADS", config: { design: { ...feeSum, figures: undefined, lists: [{ title: "Next", set: "l", columns: ["name", "nextTaskAt", "openTaskCount"], limit: 5 }] } as any } }));
    same((await asks(custom(planned.id))).sort(), ["dueAt", "status"], "a lead's next task asks by the tasks' own rules");
    await q(`update "Opportunity" set "expectedCloseDate" = '12026-01-05' where id = $1`, [deals[1]]);
    const farDates = await run(asAdmin, { version: 1, period: "ALL_TIME", sets: [{ key: "d", label: "Deals", records: "opportunity", date: null }], charts: [{ title: "Closing", kind: "line", set: "d", groupBy: { field: "expectedCloseDate", by: "month" }, measures: [{ label: "Deals", of: "count" }] }] });
    check(farDates.charts[0].rows.reduce((sum, row) => sum + Number(row.values.m0), 0) === 24, "a year typed wrongly doesn't break a line chart");
    check((await sheetsToXlsxBuffer([{ title: "History", rows: [{ A: 1 }] }, { title: "history", rows: [{ A: 1 }] }, { title: `${"x".repeat(30)}'s`, rows: [] }], "Asia/Kolkata")).length > 0, "nor a title Excel keeps for itself a file");
    const many = Array.from({ length: 10 }, () => ({ anyOf: Array.from({ length: 10 }, () => ({ field: "source", operator: "is", value: "Google" })) }));
    check(/too many conditions/.test(await problems(asAdmin, { ...base, figures: Array.from({ length: 6 }, (_, index) => ({ set: "a", label: `N${index}`, of: "count", where: many })) })), "nor more conditions than anyone needs the database");

    // --- As the page draws it ---
    const view = presentDesignedReport((await open(asAdmin))!, (value) => `/open?${value.length}`);
    check(view.figures.length === 3 && view.figures.every((item) => item.href) && view.charts.length === 3 && view.charts.every((chart) => chart.links?.length === chart.rows.length) && view.tables.some((table) => table.more) && !view.empty, "figures, charts and rows all open something");
    check(!presentDesignedReport((await open(asAdmin))!).figures.some((item) => item.href), "and nothing opens from a file");
    const months = (await open(asAdmin))!.charts[1].rows.map((row) => String(row.label));
    check(months.length >= 3 && [...months].sort().join() === months.join(), "months in order");
    console.log(`designed-reports smoke: ${checks} checks passed (${tries.length} field designs)`);
  } finally {
    for (const table of ["ExportSensitiveFieldRule", "CustomReportVersion", "CustomReport", "CustomFieldValue", "FieldDefinition"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]).catch(() => undefined);
    await q(`update "User" set "teamId" = null where "tenantId" = any($1)`, [make.tenants]).catch(() => undefined);
    await q(`delete from "Team" where "tenantId" = any($1)`, [make.tenants]).catch(() => undefined);
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
