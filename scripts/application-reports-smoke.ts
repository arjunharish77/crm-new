/**
 * Local-only real-database check (30 Dec 2026, docs/crm/PORTALS_2_PLAN.md decision 11): applications in the report
 * builder, metrics, two-way tables, dashboards, files and the reports an AI app designs.
 *   - everybody gets the applications of their applications list, no more: own, team, all, and the reporting line;
 *   - without the right, by role, template, partner login or module, there is no such source;
 *   - a hidden field is in no result, filter, group, total or file, also in a report somebody else saved;
 *   - the eligibility a report works out is the one on the application's page, case by case;
 *   - 20,000 applications answer in under a second, without reading a whole table for every row.
 * Temporary workspaces, removed afterwards. Run: tsx scripts/application-reports-smoke.ts
 */
import { randomUUID } from "crypto";
import { createRequire } from "module";
import { Client } from "pg";
import assert from "node:assert/strict";
import { evaluateApplicationEligibility, eligibilityFactsSchema } from "../src/lib/application-eligibility";
import { listApplications } from "../src/lib/repositories/applications-postgres";
import { createDashboardTabForTenant } from "../src/lib/repositories/dashboard-tabs-postgres";
import { createCustomReportForTenant, createDashboardWidgetForTenant } from "../src/lib/repositories/reports-dashboards-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { ELIGIBILITY_SQL } from "../src/lib/server/application-report-sql";
import { applicationReportFields, applicationReportNames, readApplicationRows } from "../src/lib/server/application-report-rows";
import { exportCustomReportFileForTenant, getDashboardWidgetDataForTenant, runCustomReportForTenant } from "../src/lib/server/crm";
import { checkedDesign, DesignProblemError, designedReportSheets, getDesignedReportForTenant, runDesignFor } from "../src/lib/server/designed-reports";
import { assertExportAllowed } from "../src/lib/server/exports";
import { createMetricForTenant, getMetricRecordsForTenant, getMetricValueForTenant } from "../src/lib/server/metrics";
import { executeMetricQueryForTenant, executePivotQueryForTenant, executeReportQueryForTenant, getReportQueryCatalog } from "../src/lib/server/reporting-query";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const PHONE = "+919833344455";
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);

/** What the database does by itself after a while, once tables were filled or emptied. Only their owner can ask. */
async function tidied(what: "analyze" | "vacuum", ...tables: string[]) {
  const owner = new Client({ connectionString: createRequire(import.meta.url)("./db-utils.js").directDatabaseUrl() });
  await owner.connect();
  try { for (const table of tables) await owner.query(`${what} "${table}"`); } finally { await owner.end(); }
}

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (value: unknown, expected: unknown, label: string) => { assert.deepEqual(value, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, reason: RegExp, label: string) => { await assert.rejects(work, (error: any) => reason.test(`${error.message} ${error.code ?? ""}`) || (console.error(label, error), false), label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace("Application reports smoke");
    const other = await make.workspace("Application reports smoke, another");
    for (const key of ["REPORTS", "OPPORTUNITIES", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from unnest(array[$4::text]) key union all select $3, $5, $4, 'ENABLED'`, [randomUUID(), tenantId, randomUUID(), key, other]);
    const full = { leads: "full", opportunities: "full", activities: "full", tasks: "full", reports: "full", exports: "full", applications: "full", metrics: "full", dashboards: "full" };
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const person = (label: string, recordAccess = "ALL", modules: Record<string, unknown> = full, more = {}) => make.person(tenantId, label, { recordAccess, modules, ...more });
    const [rep, mate, teamLead, boss, noRole, closed, shy, noFiles, partner] = [await person("rep", "OWN"), await person("mate", "OWN"), await person("team", "TEAM"), await person("boss", "OWN"), await person("none", "ALL", { ...full, applications: "none" }), await person("closed"), await person("shy"), await person("nofiles"), await person("partner", "ALL", full, { isPartnerRole: true })];
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'North')`, [team, tenantId]);
    await q(`update "User" set "teamId" = $1 where id = any($2)`, [team, [rep.id, teamLead.id]]);
    await q(`update "User" set "managerId" = $1 where id = $2`, [boss.id, mate.id]);
    const template = async (who: Person, permissions: unknown) => {
      const id = randomUUID();
      await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `T ${id.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [who.id, id]);
    };
    await template(closed, { actions: { application: { view: false, export: false } } });
    await template(shy, { fieldPermissions: { application: { secret: "hidden", bonus: "hidden" }, lead: { phone: "hidden", email: "hidden", name: "hidden" } } });
    await template(noFiles, { actions: { application: { view: true, export: false } } });

    // --- The catalogue: two programmes whose stages have the same names, and rules of every kind ---
    const catalogue = async (tenant: string, names: string[]) => {
      const university = randomUUID();
      await q(`insert into "ProductCatalog" (id, "tenantId", name) select $1, $2, 'Catalogue' where not exists (select 1 from "ProductCatalog" where "tenantId" = $2)`, [randomUUID(), tenant]);
      await q(`insert into "University" (id, "tenantId", name, "catalogId") select $1, $2, $3, id from "ProductCatalog" where "tenantId" = $2`, [university, tenant, names.length > 3 ? "South University" : "North University"]);
      return Promise.all(names.map(async (name) => {
        const [id, course, intake, open, won, lost] = Array.from({ length: 6 }, () => randomUUID());
        await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, $4)`, [id, tenant, university, name]);
        await q(`insert into "Course" (id, "tenantId", "programId", name) values ($1, $2, $3, 'Finance')`, [course, tenant, id]);
        await q(`insert into "Intake" (id, "tenantId", "programId", name) values ($1, $2, $3, 'July 2027')`, [intake, tenant, id]);
        await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order", "isClosed", "isWon") values ($1, $4, $5, 'Applied', 1, false, false), ($2, $4, $5, 'Enrolled', 2, true, true), ($3, $4, $5, 'Rejected', 3, true, false)`, [open, won, lost, tenant, id]);
        return { id, course, intake, stages: [open, won, lost] };
      }));
    };
    const [mba, bca, plain] = await catalogue(tenantId, ["MBA", "BCA", "Diploma"]);
    const [theirs] = await catalogue(other, ["Their MBA"]);
    const rule = (program: { id: string; course: string }, name: string, change: { level?: string | null; marks?: number | null; exam?: string | null; criteria?: unknown; course?: boolean; off?: boolean }) =>
      q(`insert into "EligibilityRule" (id, "tenantId", "programId", "courseId", name, "minEducationLevel", "minPercentage", "requiredEntranceExam", criteria, "isActive") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [randomUUID(), tenantId, program.id, change.course ? program.course : null, name, change.level ?? null, change.marks ?? null, change.exam ?? null, JSON.stringify(change.criteria ?? {}), !change.off]);
    await rule(mba, "Degree", { level: "bachelors", marks: 50 });
    await rule(mba, "Exam", { exam: " CAT " });
    await rule(mba, "Off", { marks: 99, off: true });
    await rule(bca, "School", { level: "Class 12", marks: 45.5 });
    await rule(bca, "Finance only", { marks: 60, course: true });

    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'application', 'Application', now())`, [objectId, tenantId]);
    const own: Record<string, string> = {};
    for (const [key, type, program, options] of [["city", "TEXT", null, null], ["secret", "TEXT", null, null], ["score", "NUMBER", null, null], ["bonus", "CURRENCY", null, null], ["visit", "DATE", null, null], ["hostel", "BOOLEAN", null, null], ["mode", "DROPDOWN", null, ["Online", "On campus"]], ["alt", "PHONE", null, null], ["only", "TEXT", mba.id, null]] as const) {
      own[key] = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "entityType", "entityTypeId", "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, true, now())`,
        [own[key], tenantId, objectId, key, `Own ${key}`, type, options ? JSON.stringify(options) : null, program ? "PROGRAM" : null, program]);
    }

    // --- Applications ---
    type Made = { id: string; owner: Person; program: typeof mba; stage: number; facts: unknown };
    const made: Made[] = [];
    let number = 0;
    const apply = async (owner: Person, program: typeof mba, stage: number, more: { lead?: string; deal?: string; facts?: unknown; course?: boolean; key?: string; ago?: number } = {}) => {
      const id = randomUUID();
      const at = day(more.ago ?? number);
      await q(`insert into "Application" (id, "tenantId", "applicationNumber", "leadId", "opportunityId", "programId", "courseId", "intakeId", "stageId", "ownerId", "requestKey", "eligibilityFacts", "submittedAt", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13, $13)`,
        [id, owner.tenantId, `APP-${String(++number).padStart(5, "0")}`, more.lead ?? null, more.deal ?? null, program.id, more.course ? program.course : null, program.intake, program.stages[stage], owner.id, more.key ?? null, JSON.stringify(more.facts ?? {}), at]);
      made.push({ id, owner, program, stage, facts: more.facts ?? {} });
      return id;
    };
    const value = (id: string, key: string, column: string, content: unknown) => q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "${column}", "updatedAt") values ($1, $2, $3, $4, 'APPLICATION', $5, now())`, [randomUUID(), tenantId, own[key], id, content]);
    for (let index = 0; index < 12; index++) {
      const owner = [rep, mate, admin][index % 3];
      const lead = await make.lead(owner, `Applicant ${index}`, `+9198000100${String(index).padStart(2, "0")}`, `applicant${index}@example.invalid`, { source: index % 2 ? "Google" : "Walk in" });
      const deal = await make.opportunity(owner, lead, `Deal ${index}`, { amount: 1000 * (index + 1) });
      const id = await apply(owner, index % 2 ? mba : bca, index % 4 === 3 ? 2 : index % 4 === 2 ? 1 : 0, { lead, deal, key: index === 0 ? "import:abc:1" : undefined });
      await value(id, "city", "valueString", index % 2 ? "Pune" : index === 0 ? `Call ${PHONE}` : "Delhi");
      await value(id, "secret", "valueString", `Classified ${index % 3}`);
      await value(id, "score", "valueNumber", index);
      await value(id, "bonus", "valueNumber", 100 * index);
      await value(id, "visit", "valueDate", day(index));
      await value(id, "hostel", "valueBoolean", index % 2 === 0);
      await value(id, "mode", "valueString", index % 3 ? "Online" : "On campus");
      await value(id, "alt", "valueString", `+9198111000${String(index).padStart(2, "0")}`);
      if (index % 2) await value(id, "only", "valueString", "x");
    }
    const outside = await apply(stranger, theirs, 0);
    made.pop();

    const load = async (who: Person) => (await getActingUserById(who.id)) as any;
    const [asAdmin, asRep, asMate, asTeam, asBoss, asNoRole, asClosed, asShy, asNoFiles, asPartner, asStranger] = await Promise.all([admin, rep, mate, teamLead, boss, noRole, closed, shy, noFiles, partner, stranger].map(load));
    const within = <T>(user: any, run: () => Promise<T>) => as({ id: user.id, tenantId: user.tenantId, roleId: user.roleId }, run);
    const report = (user: any, input: any) => within(user, () => executeReportQueryForTenant(user, { root: "application", ...input }));
    const metric = (user: any, input: any) => within(user, () => executeMetricQueryForTenant(user, { root: "application", aggregation: "COUNT", ...input }));
    const pivot = (user: any, input: any) => within(user, () => executePivotQueryForTenant(user, { root: "application", aggregation: "COUNT", ...input }));
    const f = (field: string, object = "application") => ({ object, field });
    const mine = (key: string) => f(own[key], "customField");
    const numbers = (rows: any[]) => rows.map((row) => row["application.applicationNumber"]).sort();
    const groups = (result: any) => Object.fromEntries(result.groups.map((group: any) => [group.key, group.value]));

    // --- Who gets which applications: those of their applications list, in both kinds of report ---
    const designed = (user: any, more: Record<string, unknown> = {}) => ({ version: 1, period: "ALL_TIME", sets: [{ key: "all", label: "All", records: "application", date: "createdAt" }], figures: [{ set: "all", label: "Applications", of: "count" }], ...more });
    const design = async (user: any, more: Record<string, unknown> = {}) => within(user, async () => runDesignFor(user, await checkedDesign(user, designed(user, more)), NO_REPORT_FILTERS));
    for (const [user, count, label] of [[asAdmin, 12, "an admin: all"], [asRep, 4, "own"], [asMate, 4, "own, another"], [asTeam, 4, "their team's"], [asBoss, 4, "their people's"], [asShy, 12, "all, with hidden fields"], [asStranger, 1, "another workspace: its own"]] as const) {
      const list = await within(user, () => listApplications(user, "", 1, { limit: 200 }));
      const rows = (await report(user, { fields: [f("applicationNumber")] })).rows;
      same([rows.length, numbers(rows)], [count, list.data.map((row: any) => row.applicationNumber).sort()], `the report has the applications of the list: ${label}`);
      same((await metric(user, {})).value, count, `the metric counts them: ${label}`);
      same((await design(user)).figures[0].value, count, `the AI app's report counts them: ${label}`);
    }
    for (const [user, label] of [[asNoRole, "a role without applications"], [asClosed, "a template without View"], [asPartner, "a partner's login"]] as const) {
      check(!getReportQueryCatalog(user).application, `${label}: not on offer`);
      same([await applicationReportFields(user), await applicationReportNames(user)], [[], {}], `${label}: no fields and no names`);
      const answer = await report(user, { fields: [f("applicationNumber"), f("name", "lead")] }).then((result) => result.rows.length, () => 0);
      same(answer, 0, `${label}: no applications`);
      same(await metric(user, {}).then((result) => result.value, () => 0), 0, `${label}: nothing to count`);
      const drawn = await design(user).then((result) => result.figures.map((item) => item.value).filter(Boolean).length, () => 0);
      same(drawn, 0, `${label}: nothing in the AI app's report`);
    }
    check(!JSON.stringify(await report(asAdmin, { fields: [f("id"), f("applicationNumber")] })).includes(outside), "another workspace's application isn't there");
    check(!(await within(asAdmin, () => applicationReportNames(asAdmin))).programName.includes("Their MBA"), "nor its programme's name");

    // --- Every field; filters, groups, figures and links ---
    const catalog = getReportQueryCatalog(asAdmin);
    const everything = [...catalog.application.map((field) => f(field)), ...catalog.applicationOwner.map((field) => f(field, "applicationOwner")), ...Object.keys(own).map(mine), f("name", "lead"), f("title", "opportunity"), f("name", "stage"), f("name", "leadOwner")];
    const all = await report(asAdmin, { fields: everything, orderBy: { ...f("createdAt"), direction: "asc" } });
    const oldest = all.rows[0] as any;
    same([oldest["application.programName"], oldest["application.intakeName"], oldest["application.stageName"], oldest["application.stageState"], oldest["application.applicantName"], oldest["application.opportunityTitle"], oldest["lead.name"], oldest["opportunity.title"], oldest["application.universityName"]],
      ["MBA", "July 2027", "Rejected", "CLOSED", "Applicant 11", "Deal 11", "Applicant 11", "Deal 11", "North University"], "an application with its names, lead and opportunity");
    same([oldest[`customField.${own.city}`], Number(oldest[`customField.${own.score}`]), oldest[`customField.${own.hostel}`], oldest[`customField.${own.mode}`]], ["Pune", 11, false, "Online"], "and the workspace's own fields");
    same(all.links!.map((link: any) => [link?.type, made.some((one) => one.id === link?.id)]).filter(([type, known]) => type !== "application" || !known), [], "every row opens its application");
    same(all.columns.find((column) => column.field === own.bonus)?.type, "money", "a column of an own field says what it holds");
    const found = async (filter: any) => (await report(asAdmin, { fields: [f("applicationNumber")], filters: [filter] })).rows.length;
    same(await Promise.all([
      found({ ...f("programName"), operator: "equals", value: "MBA" }), found({ ...f("stageName"), operator: "equals", value: "Applied" }), found({ ...f("stageState"), operator: "not_equals", value: "OPEN" }), found({ ...f("cameIn"), operator: "equals", value: "IMPORTED_FILE" }),
      found({ ...f("ageDays"), operator: "greater_than", value: 9.5 }), found({ ...mine("city"), operator: "contains", value: "pun" }), found({ ...mine("score"), operator: "gte", value: 10 }), found({ ...mine("hostel"), operator: "equals", value: "true" }), found({ ...mine("only"), operator: "is_empty" }), found({ ...f("source", "lead"), operator: "equals", value: "Google" }),
    ]), [6, 6, 6, 1, 2, 6, 2, 6, 6, 6], "filters by programme, stage, how it came in, days, own fields and the lead");
    same(groups(await metric(asAdmin, { groupBy: f("stageName") })), { Applied: 6, Enrolled: 3, Rejected: 3 }, "by stage over all programmes");
    same(groups(await metric(asAdmin, { groupBy: mine("mode") })), { Online: 8, "On campus": 4 }, "by an own field");
    same([(await metric(asAdmin, { aggregation: "SUM", aggregateField: mine("bonus") })).value, (await metric(asAdmin, { aggregation: "AVG", aggregateField: mine("score") })).value, (await metric(asAdmin, { aggregation: "MAX", aggregateField: f("amount", "opportunity") })).value], [6600, 5.5, 12000], "sum, average and highest");
    const table = await pivot(asAdmin, { rowGroupBy: f("programName"), columnGroupBy: f("stageState") });
    same([table.cells.MBA, table.cells.BCA], [{ OPEN: 3, CLOSED: 3, WON: 0 }, { OPEN: 3, CLOSED: 0, WON: 3 }], "a two-way table");
    await refused(report(asAdmin, { fields: [f("applicationNumber"), f("name", "partner")] }), /can only be combined/, "applications come with their lead and opportunity only");
    await refused(within(asAdmin, () => executeReportQueryForTenant(asAdmin, { root: "lead", fields: [f("applicationNumber")] } as any)), /can only be combined/, "and leads don't come with applications");

    // --- A lead or opportunity that can't be opened isn't named ---
    const farLead = await make.lead(admin, "Zorbina Kapoor", "+919811100033", null);
    const near = await apply(rep, plain, 0, { lead: farLead, deal: await make.opportunity(admin, farLead, "Zorb deal") });
    const nearRow = (await report(asRep, { fields: [f("id"), f("applicantName"), f("opportunityTitle"), f("name", "lead"), f("title", "opportunity")] })).rows;
    check(nearRow.some((row) => row["application.id"] === near) && !/Zorb/.test(JSON.stringify(nearRow)), "nor its name, in either place");
    check(!/Zorb/.test(JSON.stringify(await metric(asRep, { groupBy: f("applicantName") }))), "nor as the name of a group");
    check(!/Zorb/.test(JSON.stringify(await design(asRep, { lists: [{ title: "L", set: "all", columns: ["number", "lead", "opportunity"] }] }))), "nor in an AI app's report");
    await q(`delete from "Application" where id = $1`, [near]);

    // --- Hidden fields, also in what somebody else saved ---
    const leaks = (what: unknown) => /Classified|Applicant \d|applicant\d+@|98000100|98111000|98333/.test(JSON.stringify(what));
    check(!(await within(asShy, () => applicationReportFields(asShy))).some((field) => [own.secret, own.bonus, own.alt].includes(field.id)), "hidden own fields aren't on offer, nor a phone field where phones are hidden");
    const shyAll = await report(asShy, { fields: everything });
    check(shyAll.rows.length === 12 && !leaks(shyAll.rows), "nothing hidden in the rows");
    check(shyAll.rows.every((row: any) => row[`customField.${own.bonus}`] == null), "nor a hidden amount");
    check(leaks((await report(asAdmin, { fields: everything })).rows), "which an admin does see");
    for (const [filter, label] of [[{ ...mine("secret"), operator: "contains", value: "Classified" }, "an own field"], [{ ...f("applicantName"), operator: "contains", value: "Applicant" }, "the applicant's name"], [{ ...mine("alt"), operator: "contains", value: "98" }, "an own phone field"]] as const) {
      await refused(report(asShy, { fields: [f("applicationNumber")], filters: [filter] }), /REPORT_USES_HIDDEN_FIELD|can't see/, `a filter can't find out ${label}`);
      await refused(metric(asShy, { filters: [filter] }), /REPORT_USES_HIDDEN_FIELD|can't see/, `nor can a metric: ${label}`);
    }
    const quiet = async (work: Promise<any>, label: string) => { const answer = await work.catch((error) => ({ refused: error.message })); check(answer.refused || (!leaks(answer) && !/6600|1100/.test(JSON.stringify(answer))), label); };
    await quiet(metric(asShy, { groupBy: mine("secret") }), "no hidden value names a group");
    await quiet(metric(asShy, { groupBy: f("applicantName") }), "nor does a hidden name");
    await quiet(metric(asShy, { aggregation: "SUM", aggregateField: mine("bonus") }), "a hidden amount isn't added up");
    await quiet(metric(asShy, { aggregation: "MAX", aggregateField: mine("bonus") }), "nor its highest");
    await quiet(pivot(asShy, { rowGroupBy: mine("secret"), columnGroupBy: f("stageState") }), "nor in a two-way table");
    const saved = async (config: unknown, name = "Shared") => (await within(asAdmin, () => createCustomReportForTenant(asAdmin, { name, module: "APPLICATIONS", config, chartType: "TABLE", isPublic: true } as any))).id as string;
    const shared = await saved({ queryDefinition: { root: "application", fields: [f("applicationNumber"), mine("secret"), mine("bonus"), mine("city"), f("applicantName")] } });
    const filtered = await saved({ queryDefinition: { root: "application", fields: [f("applicationNumber")], filters: [{ ...mine("secret"), operator: "equals", value: "Classified 1" }] } }, "Filtered");
    check(!leaks(await within(asShy, () => runCustomReportForTenant(asShy, shared))), "a report an admin shared hides them from this person");
    const file = await within(asShy, () => exportCustomReportFileForTenant(asShy, shared));
    check(file.csv.includes("APP-00001") && !leaks(file.csv) && !/1100/.test(file.csv), "and so does its file");
    check(leaks((await within(asAdmin, () => exportCustomReportFileForTenant(asAdmin, shared))).csv), "the admin's file has them");
    await refused(within(asShy, () => runCustomReportForTenant(asShy, filtered)), /can't see|HIDDEN/, "one that filters by a hidden field isn't shown");
    await refused(within(asShy, () => exportCustomReportFileForTenant(asShy, filtered)), /can't see|HIDDEN/, "nor made into a file");
    same((await within(asRep, () => runCustomReportForTenant(asRep, shared))).rows.length, 4, "somebody else's report shows a counsellor their own applications");
    for (const user of [asNoRole, asClosed]) same(await within(user, () => runCustomReportForTenant(user, shared)).then((result) => result.rows.filter((row: any) => row["application.applicationNumber"]).length, () => 0), 0, "and nobody without the right anything");
    // The number inside a text field, where numbers are hidden.
    check(!JSON.stringify(await metric(asShy, { groupBy: mine("city") })).includes("98333"), "a number typed in a text is covered too");

    // The same for what an AI app designs.
    const makeDesign = (more: Record<string, unknown>) => within(asAdmin, () => checkedDesign(asAdmin, designed(asAdmin, more)));
    const listed = await makeDesign({ lists: [{ title: "L", set: "all", columns: ["number", "lead", "customFields.secret", "customFields.bonus", "customFields.city"] }], tables: [{ title: "T", set: "all", groupBy: [{ field: "customFields.secret" }], measures: [{ label: "N", of: "count" }, { label: "Sum", of: "sum", field: "customFields.bonus" }] }], charts: [{ title: "C", kind: "bar", set: "all", groupBy: { field: "stage" }, measures: [{ label: "N", of: "count" }] }] });
    const listedId = await saved({ design: listed }, "Designed");
    const params = new URLSearchParams();
    check(leaks(await within(asAdmin, () => getDesignedReportForTenant(asAdmin, listedId, params))), "an AI app's report shows an admin everything");
    const shyDesign = await within(asShy, () => getDesignedReportForTenant(asShy, listedId, params));
    check(!leaks(shyDesign) && !/6600|1100/.test(JSON.stringify(shyDesign)) && JSON.stringify(shyDesign).includes("Applied"), "and hides them, with the rest still there");
    const sheets = await within(asShy, () => designedReportSheets(asShy, listedId, params, "Asia/Kolkata", "data"));
    check(sheets && !leaks(sheets), "also in its file");
    await refused(design(asAdmin, { figures: [{ set: "all", label: "X", of: "count", where: [{ field: "stage", operator: "is", value: "No such stage" }] }] }).catch((error) => { throw error instanceof DesignProblemError ? new Error(error.problems.join()) : error; }), /stage/i, "a stage nobody has is refused by name");

    // --- Metrics, their records, dashboards and files ---
    const byProgramme = await within(asAdmin, () => createMetricForTenant(asAdmin, { name: "Applications by programme", root: "application", aggregation: "COUNT", groupBy: f("programName"), visibility: "TENANT" } as any));
    same(groups(await within(asRep, () => getMetricValueForTenant(asRep, byProgramme.id))), { MBA: 2, BCA: 2 }, "a shared metric counts what this person may see");
    const behind = await within(asRep, () => getMetricRecordsForTenant(asRep, byProgramme.id, "MBA"));
    same([behind.rows.length, (behind as any).links?.every((link: any) => link.type === "application")], [2, true], "and opens exactly those");
    const tab = await within(asAdmin, () => createDashboardTabForTenant(asAdmin, "Applications"));
    const widget = await within(asAdmin, () => createDashboardWidgetForTenant(asAdmin, { title: "By programme", type: "PIVOT", tabId: tab.id, config: { pivot: { metricId: byProgramme.id, columnGroupBy: f("stageState") } } } as any));
    const drawn = async (filters: any) => Object.values((await within(asAdmin, () => getDashboardWidgetDataForTenant(asAdmin, widget.id, null, filters)) as any).cells as Record<string, Record<string, number>>).flatMap((row) => Object.values(row)).reduce((sum, one) => sum + one, 0);
    same([await drawn(NO_REPORT_FILTERS), await drawn({ ...NO_REPORT_FILTERS, ownerIds: [rep.id] }), await drawn({ ...NO_REPORT_FILTERS, teamId: team })], [12, 4, 4], "a dashboard widget follows the owner and team");
    const mayFile = (user: any) => within(user, () => assertExportAllowed(user, "REPORTS", { reportKind: "CUSTOM", customReportId: shared }) as Promise<unknown>).then(() => true, () => false);
    same([await mayFile(asAdmin), await mayFile(asRep), await mayFile(asNoFiles), await mayFile(asClosed)], [true, true, false, false], "a file needs the right to export applications");

    // --- Eligibility, case by case: the report's SQL against the page's own function ---
    await rule(plain, "Odd level", { level: "Eight years of school" });
    const odd = await catalogue(tenantId, ["Odd marks", "Nothing asked", "Other conditions", "Exam only", "Only for a course", "Both kinds"]);
    await rule(odd[0], "Marks over 100", { marks: 140 });
    await rule(odd[1], "Empty", {});
    await rule(odd[2], "More", { marks: 40, criteria: { interview: true } });
    await rule(odd[3], "Exam", { exam: "GATE" });
    await rule(odd[4], "Course", { marks: 70, course: true });
    await rule(odd[5], "Fails", { marks: 80 });
    await rule(odd[5], "By hand", { criteria: ["x"], level: "MASTERS" });
    const facts: unknown[] = [{}, { educationLevel: "CLASS_12", percentage: 80 }, { educationLevel: "BACHELORS", percentage: 50, entranceExams: ["cat"], examInformationProvided: true }, { educationLevel: "BACHELORS", percentage: 49.9, entranceExams: [], examInformationProvided: true }, { educationLevel: "DOCTORATE", percentage: null, examInformationProvided: false }, { educationLevel: "MASTERS", percentage: 95, entranceExams: ["GATE "], examInformationProvided: true }, { educationLevel: null, percentage: 0, entranceExams: ["MAT"], examInformationProvided: true }];
    const cases: string[] = [];
    for (const program of [mba, bca, plain, ...odd]) for (const said of facts) for (const course of [false, true]) cases.push(await apply(admin, program, 0, { facts: said, course }));
    const rules = (await q(`select * from "EligibilityRule" where "tenantId" = $1 and "isActive"`, [tenantId])).rows;
    const inSql = new Map((await q(`select a.id, a."programId", a."courseId", a."eligibilityFacts" as facts, ${ELIGIBILITY_SQL} as result from "Application" a where a.id = any($1)`, [cases])).rows.map((row: any) => [row.id, row]));
    const seen = new Set<string>();
    for (const id of cases) {
      const row = inSql.get(id)!;
      const expected = evaluateApplicationEligibility(eligibilityFactsSchema.parse(row.facts), rules.filter((one: any) => one.programId === row.programId && (!one.courseId || one.courseId === row.courseId))).status;
      seen.add(expected);
      same(row.result, expected, `eligibility of ${JSON.stringify(row.facts)}`);
    }
    same(seen.size, 5, "every result was met");
    same(Object.values(groups(await metric(asAdmin, { groupBy: f("eligibility") }))).reduce((sum: number, one: any) => sum + one, 0), 12 + cases.length, "and a report groups by it");

    // --- The module off: no such source ---
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PRODUCT_CATALOG'`, [tenantId]);
    const offUser = await load(admin);
    check(!getReportQueryCatalog(offUser).application && !(await within(offUser, () => applicationReportFields(offUser))).length, "Programmes and applications off: the source isn't there");
    await refused(report(offUser, { fields: [f("applicationNumber")] }), /switched off|REPORT_DATASET/, "nor does a saved report get at it");
    same(await design(offUser).then((result) => result.figures.map((item) => item.value).filter(Boolean).length, () => 0), 0, "nor an AI app's report");
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'PRODUCT_CATALOG'`, [tenantId]);

    // --- 20,000 applications of 2,000 leads ---
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "ownerId", tags, "createdAt", "updatedAt") select $2 || n, $1, $3, 'Bulk ' || n, 'Website', $4, '{}', now(), now() from generate_series(1, 2000) n`, [tenantId, `${tenantId}-`, make.of(tenantId).objects.lead, rep.id]);
    // Counted before rows that point to them: with old figures ("no rows") each of the many new rows may read the whole table, for minutes.
    await tidied("analyze", "Lead");
    await q(`insert into "Application" (id, "tenantId", "leadId", "applicationNumber", "programId", "intakeId", "stageId", "ownerId", "createdAt", "updatedAt")
      select gen_random_uuid()::text, $1, $6 || (1 + n % 2000), 'BULK-' || n, $2, $3, $4, $5, now() - n * interval '1 minute', now() from generate_series(1, 20000) n`, [tenantId, mba.id, mba.intake, mba.stages[0], rep.id, `${tenantId}-`]);
    await tidied("analyze", "Application");
    await q(`insert into "ApplicationStageHistory" (id, "tenantId", "applicationId", "toStageId", "changedAt") select gen_random_uuid()::text, "tenantId", id, "stageId", "createdAt" from "Application" where "tenantId" = $1`, [tenantId]);
    await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") select gen_random_uuid()::text, "tenantId", $2, id, 'APPLICATION', 'Bulk', now() from "Application" where "tenantId" = $1 and "applicationNumber" like 'BULK-%'`, [tenantId, own.city]);
    await tidied("analyze", "Lead", "Application", "ApplicationStageHistory", "CustomFieldValue");
    const times: string[] = [];
    const quick = async (label: string, run: () => Promise<unknown>) => {
      await run(); // the first one also warms the database up
      const started = Date.now();
      await run();
      const took = Date.now() - started;
      times.push(`${label} ${took} ms`);
      check(took < 1000, `${label}: ${took} ms`);
    };
    await quick("a list of rows", () => report(asAdmin, { fields: [f("applicationNumber"), f("programName"), f("stageName"), f("stageDays"), mine("city")], limit: 100 }));
    await quick("by stage", () => metric(asAdmin, { groupBy: f("stageName") }));
    await quick("by eligibility", () => metric(asAdmin, { groupBy: f("eligibility") }));
    await quick("one counsellor's", () => metric(asRep, { groupBy: f("programName") }));
    await quick("an AI app's report", () => design(asAdmin, { tables: [{ title: "T", set: "all", groupBy: [{ field: "stage" }], measures: [{ label: "N", of: "count" }, { label: "Days", of: "average", field: "stageDays" }] }] }));
    // The plan of the longest one: what is read once for each application must come from an index.
    const statements: Array<[string, unknown[]]> = [];
    const spy = { query: (sql: any, values?: any) => { statements.push([String(sql?.text ?? sql), values ?? sql?.values ?? []]); return pool.query(sql, values); } };
    await within(asAdmin, () => readApplicationRows(asAdmin, { fields: ["programName", "stageName", "stageDays", "eligibility", "cameIn", "applicantName"], own: [own.city] }, null, 20_000, spy as any));
    const main = statements.find(([sql]) => sql.includes('from "Application" a'))!;
    const plan = (await q(`explain (analyze, format json) ${main[0]}`, main[1])).rows[0]["QUERY PLAN"][0].Plan;
    const repeated: string[] = [];
    const walk = (node: any) => { if (node["Node Type"] === "Seq Scan" && node["Actual Loops"] > 50 && node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) > 200) repeated.push(`${node["Relation Name"]} × ${node["Actual Loops"]}`); (node.Plans ?? []).forEach(walk); };
    walk(plan);
    same(repeated, [], "no table is read from end to end for every application");
    console.log(`application-reports-smoke: ${checks} checks passed (${times.join(", ")})`);
  } finally {
    const mine = make.tenants;
    for (const table of ["DashboardWidget", "DashboardTab", "CustomReportVersion", "CustomReport", "MetricDefinitionHistory", "MetricDefinition", "CustomFieldValue", "FieldDefinition", "ApplicationStageHistory", "Application", "EligibilityRule", "ApplicationStage", "Intake", "Course", "Program", "University", "ProductCatalog"]) {
      await q(`delete from "${table}" where "tenantId" = any($1)`, [mine]).catch((error: any) => { if (error.code !== "42P01" && error.code !== "42703") throw error; });
    }
    await q(`update "User" set "managerId" = null, "teamId" = null where "tenantId" = any($1)`, [mine]);
    await q(`delete from "Team" where "tenantId" = any($1)`, [mine]);
    await tidied("vacuum", "Application"); // a lead that goes looks for its applications in the whole table
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
