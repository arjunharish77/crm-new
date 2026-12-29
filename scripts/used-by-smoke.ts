/**
 * Local-only real-database check of "where is this custom field used", asked before an admin deletes it (27 Dec 2026):
 * every kind of setup that can name a field is found, with its name; what is over, deleted or in the archive isn't;
 * another record's field with the same key, another field's longer key and another workspace don't count; somebody
 * else's private view or card counts without its name; only live records with a value are counted.
 * And what is set up with a team, a sales group, a permission template, a script, an outcome, a playbook, an activity
 * type, an integration, a snippet or an app, asked before that one is deleted.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/used-by-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCustomFieldUsageForTenant } from "../src/lib/server/custom-field-usage";
import { getUsedByForTenant, getViewUsedByForTenant } from "../src/lib/server/used-by";
import { DELETABLE_THINGS, type DeletableThing } from "../src/lib/used-by";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  // Rows are put in as their owner without the rows they point at (foreign keys are not what is checked here).
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 1 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID(); const otherTenant = randomUUID(); const me = randomUUID(); const colleague = randomUUID();

  const columns = new Map<string, any[]>();
  const allowed = new Map<string, Map<string, string>>();
  /** One row: what is given, and something harmless in every other column that needs a value. */
  const put = async (table: string, values: Record<string, unknown>) => {
    if (!columns.has(table)) columns.set(table, (await q(`select column_name as name, data_type as type, is_nullable = 'NO' and column_default is null as needed from information_schema.columns where table_schema = 'public' and table_name = $1`, [table])).rows);
    if (!allowed.has(table)) allowed.set(table, new Map((await q(`select pg_get_constraintdef(c.oid) as rule from pg_constraint c where c.contype = 'c' and c.conrelid = format('%I', $1::text)::regclass`, [table])).rows
      .flatMap(({ rule }: { rule: string }) => { const found = rule.match(/\(+"?(\w+)"?\)?(?:::text)? = ANY \(+ARRAY\['([^']+)'/); return found ? [[found[1], found[2]] as [string, string]] : []; })));
    const row: Record<string, unknown> = { tenantId, ...values };
    for (const column of columns.get(table)!) {
      if (!column.needed || column.name in row) continue;
      row[column.name] = /json/.test(column.type) ? "{}" : /timestamp|date/.test(column.type) ? new Date() : /int|numeric|double/.test(column.type) ? 1 : column.type === "boolean" ? false : column.type === "ARRAY" ? [] : allowed.get(table)!.get(column.name) ?? randomUUID();
    }
    const names = Object.keys(row);
    await q(`insert into "${table}" (${names.map((name) => `"${name}"`).join(", ")}) values (${names.map((_, index) => `$${index + 1}`).join(", ")})`,
      names.map((name) => { const value = row[name]; const json = /json/.test(columns.get(table)!.find((column) => column.name === name)?.type ?? ""); return json && typeof value !== "string" ? JSON.stringify(value) : value; }));
    return row.id as string;
  };
  const usage = (id: string, user = { id: me, tenantId }) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => getCustomFieldUsageForTenant(user, id));
  const named = async (id: string) => Object.fromEntries((await usage(id)).uses.map((use) => [use.kind, use.count === use.names.length ? use.names : [use.count, ...use.names]]));

  try {
    await q("set session_replication_role = replica");
    for (const id of [tenantId, otherTenant]) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Field usage smoke', now())`, [id]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity"]) objects[name] = await put("ObjectDefinition", { id: randomUUID(), name, label: name });
    const field = (object: string, key: string, extra: Record<string, unknown> = {}) => put("FieldDefinition", { id: randomUUID(), objectId: objects[object], key, label: key, type: "TEXT", isCustom: true, isActive: true, ...extra });
    const city = await field("lead", "city");

    equal(await usage(city), { records: 0, sharedKey: false, uses: [] }, "a new field is used nowhere");

    // What must not count: a longer key, another record's field, what is deleted, over or put away, another workspace.
    const twin = await field("opportunity", "city");
    const longer = await field("lead", "city_name");
    const filter = (key: string) => ({ logic: "AND", conditions: [{ field: `customFields.${key}`, operator: "equals", value: "Pune" }] });
    await put("LeadList", { id: randomUUID(), name: "Longer key", type: "SMART", filters: filter("city_name") });
    await put("LeadList", { id: randomUUID(), name: "Elsewhere", type: "SMART", filters: filter("city"), tenantId: otherTenant });
    await put("Form", { id: randomUUID(), name: "Deleted form", fields: [{ mapping: "lead.city" }], deletedAt: new Date() });
    await put("Form", { id: randomUUID(), name: "Opportunity form", fields: [{ mapping: "opportunity.city", label: "city" }] });
    await put("MarketingCampaign", { id: randomUUID(), name: "Sent campaign", body: "{{lead.city}}", status: "COMPLETED" });
    await put("CallCampaign", { id: randomUUID(), name: "Finished calls", module: "LEAD", audienceConfig: { filters: filter("city") }, status: "COMPLETED" });
    await put("CustomReport", { id: randomUUID(), name: "Archived view", module: "LEADS", chartType: "SAVED_VIEW", config: { tabs: [{ module: "LEADS", columns: ["customField:city"] }] }, isArchived: true });
    equal(await usage(city), { records: 0, sharedKey: true, uses: [] }, "none of those count, and it says the key isn't its own");
    equal((await usage(longer)).uses, [{ kind: "list", count: 1, names: ["Longer key"] }], "the longer key has its own list");
    equal((await usage(twin)).uses, [{ kind: "form", count: 1, names: ["Opportunity form"] }], "the opportunity's field its own form");

    // One of each kind.
    await put("Form", { id: randomUUID(), name: "Enquiry form", fields: [{ mapping: "lead.city" }] });
    await put("Form", { id: randomUUID(), name: "Draft form", fields: [], draft: { fields: [{ mapping: "lead.customFields.city" }] } });
    await put("AutomationV2", { id: randomUUID(), name: "Set the city", steps: [{ type: "update_lead", customFields: { city: "Pune" } }] });
    const inner = await put("AutomationV2", { id: randomUUID(), name: "Behind the journey", workflow: { conditions: [{ field: "lead.city" }] } });
    await put("MarketingJourney", { id: randomUUID(), automationId: inner, name: "Welcome journey", status: "ACTIVE" });
    await put("LeadList", { id: randomUUID(), name: "Pune leads", type: "SMART", filters: filter("city") });
    await put("CustomReport", { id: randomUUID(), name: "Leads by city", module: "LEAD", config: { design: { rows: [{ field: "customFields.city" }] } } });
    await put("CustomReport", { id: randomUUID(), name: "Two tabs", module: "OPPORTUNITIES", chartType: "SAVED_VIEW", isPublic: true, createdBy: colleague, config: { tabs: [{ module: "OPPORTUNITIES", filters: filter("city") }, { module: "LEADS", filters: filter("city") }] } });
    await put("CustomReport", { id: randomUUID(), name: "Somebody's own", module: "LEADS", chartType: "SAVED_VIEW", isPublic: false, createdBy: colleague, config: { tabs: [{ module: "LEADS", columns: ["customField:city"] }] } });
    await put("CustomReport", { id: randomUUID(), name: "Opportunities only", module: "OPPORTUNITIES", chartType: "SAVED_VIEW", isPublic: true, createdBy: me, config: { tabs: [{ module: "OPPORTUNITIES", filters: filter("city") }] } });
    await put("DashboardWidget", { id: randomUUID(), title: "Private card", userId: colleague, visibility: "PRIVATE", config: { groupBy: "customFields.city" } });
    await put("DashboardWidget", { id: randomUUID(), title: "My card", userId: me, visibility: "PRIVATE", config: { groupBy: "customFields.city" } });
    await put("Metric", { id: randomUUID(), name: "Cities", root: "lead", groupByField: "city", filters: [] });
    const target = await put("Target", { id: randomUUID(), name: "Pune enrolments", archivedAt: null });
    await put("TargetDefinition", { id: randomUUID(), targetId: target, definition: { conditions: [{ field: "customFields.city" }] } });
    await put("MarketingCampaign", { id: randomUUID(), name: "Open day", body: "Hello from {{lead.city}}", status: "DRAFT" });
    await put("CallCampaign", { id: randomUUID(), name: "Call Pune", module: "LEAD", audienceConfig: { filters: filter("city") }, status: "ACTIVE" });
    await put("CommunicationTemplate", { id: randomUUID(), name: "By field id", isActive: true, variableSchema: [{ key: "town", source: "lead", fieldId: city }] });
    await put("WhatsAppTemplate", { id: randomUUID(), name: "city_offer", language: "en", status: "APPROVED", variables: { "1": { source: "lead.city" } }, isHidden: false });
    await put("DispositionField", { id: randomUUID(), key: "q", label: "Which city?", targetEntity: "LEAD", targetField: "customFields.city", isActive: true });
    await put("DispositionField", { id: randomUUID(), key: "r", label: "For the opportunity", targetEntity: "OPPORTUNITY", targetField: "customFields.city", isActive: true });
    const rule = await put("AssignmentRule", { id: randomUUID(), name: "Pune team", entityType: "LEAD" });
    await put("DistributionCondition", { id: randomUUID(), ruleId: rule, field: "city", operator: "equals", value: "\"Pune\"" });
    await put("LeadScoringRule", { id: randomUUID(), name: "Local lead", fieldKey: "city" });
    await put("NextBestActionRule", { id: randomUUID(), name: "Ask the city", actionConfig: { fieldKey: "city" } });
    await put("ExportSensitiveFieldRule", { id: randomUUID(), moduleName: "LEADS", fieldKey: "city" });
    await put("ImportTemplate", { id: randomUUID(), name: "Fair sheet", module: "LEAD", mapping: { Town: "customFields.city" } });
    await put("ExportTemplate", { id: randomUUID(), name: "Lead sheet", moduleName: "LEADS", columns: ["customFields.city"] });
    await put("ExternalIntegration", { id: randomUUID(), name: "Student system", config: { body: "{\"town\":\"{{lead.city}}\"}" } });
    await put("VoiceBot", { id: randomUUID(), name: "Caller", config: { saveTo: "lead.city" } });
    await put("InternalTicketCategory", { id: randomUUID(), name: "Letters", config: { questions: [{ id: "town", label: "Town", type: "TEXT", leadField: "city" }] } });
    await put("InternalTicketCategory", { id: randomUUID(), name: "No city", config: { leadCardFields: ["city_name"] } });
    await put("PermissionTemplate", { id: randomUUID(), name: "Counsellors", permissions: { fieldPermissions: { lead: { city: "readonly" } } } });
    await put("Role", { id: randomUUID(), name: "Partner", permissions: { fieldPermissions: { leads: { city: "hidden" }, opportunities: { city: "hidden" } } } });
    const area = await field("lead", "area", { label: "Area" });
    await put("FieldDependencyRule", { id: randomUUID(), sourceFieldId: city, targetFieldId: area, action: "FILTER_OPTIONS" });
    await put("TenantConfig", { id: randomUUID(), featureFlags: { recordLayout: { leadDetails: ["custom:city"], opportunityDetails: ["custom:city"], dispositionLead: ["source"] } } });
    const type = await put("OpportunityType", { id: randomUUID(), objectId: objects.opportunity, name: "MBA" });
    await put("StageDefinition", { id: randomUUID(), opportunityTypeId: type, name: "Offer", rules: { required: ["custom:city"] } });

    const found = await named(city);
    const expected = {
      form: ["Draft form", "Enquiry form"], automation: ["Set the city"], journey: ["Welcome journey"], list: ["Pune leads"], report: ["Leads by city"],
      dashboardCard: [2, "My card"], metric: ["Cities"], target: ["Pune enrolments"], campaign: ["Open day"], callCampaign: ["Call Pune"], template: ["By field id"],
      whatsappTemplate: ["city_offer"], outcome: ["Which city?"], assignmentRule: ["Pune team"], scoringRule: ["Local lead"], recommendedAction: ["Ask the city"],
      exportRule: ["city"], importTemplate: ["Fair sheet"], exportTemplate: ["Lead sheet"], integration: ["Student system"], voiceBot: ["Caller"], ticketCategory: ["Letters"],
      view: [2, "Two tabs"], permissionTemplate: ["Counsellors"], role: ["Partner"], dependentField: ["Area"], layout: ["Lead details"],
    };
    for (const kind of new Set([...Object.keys(expected), ...Object.keys(found)])) equal((found as any)[kind], (expected as any)[kind], `lead field: ${kind}`);
    const opportunity = await named(twin);
    equal(opportunity.stage, ["MBA › Offer"], "a stage that asks for the opportunity's field, with its type");
    equal(opportunity.layout, ["Opportunity details"], "and the opportunity's own list of fields");
    equal(opportunity.outcome, ["For the opportunity"], "and its own outcome question");
    equal([opportunity.scoringRule, opportunity.list, opportunity.whatsappTemplate, opportunity.permissionTemplate], [undefined, undefined, undefined, undefined], "nothing that is about leads only");

    // ---- records with a value ----
    const lead = (extra: Record<string, unknown> = {}) => put("Lead", { id: randomUUID(), objectId: objects.lead, name: "Smoke lead", ...extra });
    const value = (recordId: string, values: Record<string, unknown>) => put("CustomFieldValue", { id: randomUUID(), objectType: "LEAD", fieldDefinitionId: city, recordId, ...values });
    await value(await lead(), { valueString: "Pune" });
    await value(await lead(), { valueJson: ["Pune", "Goa"] });
    await value(await lead(), { valueString: "" });
    await value(await lead(), { valueJson: "null" });
    await value(await lead({ deletedAt: new Date() }), { valueString: "Pune" });
    equal((await usage(city)).records, 2, "live leads with something in the field");

    await assert.rejects(usage(city, { id: me, tenantId: otherTenant }), /CUSTOM_FIELD_NOT_FOUND/, "not from another workspace"); checks++;
    await q(`update "FieldDefinition" set "deletedAt" = now() where id = $1`, [city]);
    await assert.rejects(usage(city), /CUSTOM_FIELD_NOT_FOUND/, "nor once it is deleted"); checks++;

    // ---- the other things an admin deletes ----
    const uses = async (thing: DeletableThing, id: string, tenant = tenantId) => Object.fromEntries((await runWithTenantContext({ tenantId: tenant, userId: me, roleId: null }, () => getUsedByForTenant({ id: me, tenantId: tenant }, thing, id)))
      .map((use) => [use.kind, use.count === use.names.length ? use.names : [use.count, ...use.names]]));
    const step = (data: Record<string, unknown>) => ({ nodes: [{ id: "n", data }] });
    const automation = (name: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => put("AutomationV2", { id: randomUUID(), name, workflow: step(data), ...extra });
    const user = (name: string, extra: Record<string, unknown> = {}) => put("User", { id: randomUUID(), name, email: `${randomUUID().slice(0, 8)}@smoke.invalid`, password: "x", status: "ACTIVE", ...extra });

    const template = await put("PermissionTemplate", { id: randomUUID(), name: "Hides phones", permissions: { fieldPermissions: { lead: { phone: "hidden" } } } });
    equal(await uses("permissionTemplate", template), {}, "a template nobody has");
    const asha = await user("Asha", { permissionTemplateId: template });
    await user("Left the company", { permissionTemplateId: template, status: "INACTIVE" });
    await put("Role", { id: randomUUID(), name: "Caller", permissions: {}, permissionTemplateId: template });
    const group = await put("SalesGroup", { id: randomUUID(), name: "North", permissionTemplateId: template });
    equal(await uses("permissionTemplate", template), { person: ["Asha"], role: ["Caller"], salesGroup: ["North"] }, "who loses a permission template");

    const team = await put("Team", { id: randomUUID(), name: "Counsellors", defaultSalesGroupId: group });
    await put("SalesGroupMember", { id: randomUUID(), groupId: group, userId: asha });
    await put("AssignmentRule", { id: randomUUID(), name: "To the north", entityType: "LEAD", targetGroupId: group });
    await put("AssignmentRule", { id: randomUUID(), name: "Old rule", entityType: "LEAD", targetGroupId: group, deletedAt: new Date() });
    equal(await uses("salesGroup", group), { person: ["Asha"], team: ["Counsellors"], assignmentRule: ["To the north"] }, "a sales group");

    await put("TeamMember", { id: randomUUID(), teamId: team, userId: asha });
    await put("CallCampaign", { id: randomUUID(), name: "Team calls", module: "LEAD", status: "PAUSED", assignedTeamId: team });
    await put("WhatsAppNumber", { id: randomUUID(), verifiedName: "Admissions", displayPhone: "+91 1234567890", teamIds: [team], isActive: true });
    await put("TargetNumber", { id: randomUUID(), targetId: target, scope: "TEAM", subjectId: team, amount: 5 });
    await put("CustomReport", { id: randomUUID(), name: "Hidden view", module: "LEADS", chartType: "SAVED_VIEW", isPublic: false, createdBy: colleague, config: { teamIds: [team] } });
    const letters = await put("InternalTicketCategory", { id: randomUUID(), name: "Certificates", config: {} });
    await put("InternalTicketCategoryTarget", { id: randomUUID(), categoryId: letters, kind: "TEAM", targetId: team });
    equal(await uses("team", team), { ticketCategory: ["Certificates"], person: ["Asha"], callCampaign: ["Team calls"], whatsappNumber: ["Admissions"], target: ["Pune enrolments"], view: [1] }, "a team, somebody's private view without its name");

    // ---- a view, told to its owner and to admins before they change it ----
    const view = await put("CustomReport", { id: randomUUID(), name: "Hot leads", module: "LEADS", chartType: "SAVED_VIEW", isPublic: true, createdBy: asha, config: { scope: "SHARED", tabs: [{ module: "LEADS" }] } });
    const readers = (id: string, admin: boolean, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: id, roleId: null }, () => getViewUsedByForTenant({ id, tenantId: tenant, isTenantAdmin: admin } as never, view));
    equal(await readers(asha, false), [], "a view nothing reads");
    await put("MarketingCampaign", { id: randomUUID(), name: "Viewed campaign", status: "SCHEDULED", audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: view } });
    await put("MarketingCampaign", { id: randomUUID(), name: "Sent to the view", status: "COMPLETED", audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: view } });
    await put("MarketingJourney", { id: randomUUID(), name: "Viewed journey", status: "ACTIVE", audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: view } });
    await put("CallCampaign", { id: randomUUID(), name: "Viewed calls", module: "LEAD", status: "ACTIVE", audienceConfig: { savedViewId: view } });
    equal(await readers(me, true), [{ kind: "journey", count: 1, names: ["Viewed journey"] }, { kind: "campaign", count: 1, names: ["Viewed campaign"] }, { kind: "callCampaign", count: 1, names: ["Viewed calls"] }], "an admin is told what reads a view, by name");
    equal((await readers(asha, false)).map((use) => [use.kind, use.count, use.names]), [["journey", 1, []], ["campaign", 1, []], ["callCampaign", 1, []]], "its owner how many, without the names");
    await assert.rejects(readers(colleague, false), /FORBIDDEN/, "nobody else, though they can open it"); checks++;
    await assert.rejects(readers(me, true, otherTenant), /SAVED_VIEW_NOT_FOUND/, "nor another workspace"); checks++;

    const script = await put("CallScript", { id: randomUUID(), name: "First call" });
    const outcomes = await put("DispositionGroup", { id: randomUUID(), name: "Not reached" });
    await put("CallCampaign", { id: randomUUID(), name: "Scripted calls", module: "LEAD", status: "ACTIVE", callScriptId: script, dispositionGroupId: outcomes });
    equal([await uses("callScript", script), await uses("outcomeGroup", outcomes)], [{ callCampaign: ["Scripted calls"] }, { callCampaign: ["Scripted calls"] }], "a call script and a group of outcomes");
    const busy = await put("DispositionOutcome", { id: randomUUID(), groupId: outcomes, name: "Busy" });
    await automation("Call again", { trigger: { outcomeId: busy } });
    equal(await uses("outcome", busy), { automation: ["Call again"] }, "an outcome that starts an automation");

    const playbook = await put("TaskPlaybook", { id: randomUUID(), name: "New enquiry" });
    await automation("Give the tasks", { playbookId: playbook });
    await automation("Deleted one", { playbookId: playbook }, { deletedAt: new Date() });
    equal(await uses("playbook", playbook), { automation: ["Give the tasks"] }, "a playbook");
    const visit = await put("ActivityType", { id: randomUUID(), objectId: objects.lead, name: "Campus visit" });
    await put("Form", { id: randomUUID(), name: "Visit form", fields: [{ activityTypeId: visit }] });
    await put("VoiceBot", { id: randomUUID(), name: "Visit caller", activityTypeId: visit, config: {} });
    equal(await uses("activityType", visit), { form: ["Visit form"], voiceBot: ["Visit caller"] }, "an activity type");
    const system = await put("ExternalIntegration", { id: randomUUID(), name: "Fee system" });
    await automation("Send the fee", { externalIntegrationId: system });
    equal(await uses("integration", system), { automation: ["Send the fee"] }, "an integration");
    const appId = randomUUID();
    const install = await put("TenantAppInstall", { id: randomUUID(), appId, status: "INSTALLED" });
    await automation("Ask the app", { appId, actionKey: "check" });
    equal(await uses("app", install), { automation: ["Ask the app"] }, "an app, asked with its installation");
    const snippet = await put("MarketingSnippet", { id: randomUUID(), key: "address.main", body: "1 Main Road" });
    await put("CommunicationTemplate", { id: randomUUID(), name: "Welcome", isActive: true, body: "Come to {{ snippet:address.main }}" });
    await put("CommunicationTemplate", { id: randomUUID(), name: "Another snippet", isActive: true, body: "{{snippet:address-main}} {{snippet:address.main2}}" });
    await put("MarketingCampaign", { id: randomUUID(), name: "Fair", body: "{{snippet:address.main}}", status: "DRAFT" });
    equal(await uses("snippet", snippet), { campaign: ["Fair"], template: ["Welcome"] }, "a snippet, by its exact key");
    for (const thing of DELETABLE_THINGS) { await assert.rejects(uses(thing, thing === "team" ? team : randomUUID(), otherTenant), /THING_NOT_FOUND/, `${thing}: not from another workspace`); checks++; }
    console.log(`used-by-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (const id of [tenantId, otherTenant]) {
      for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
