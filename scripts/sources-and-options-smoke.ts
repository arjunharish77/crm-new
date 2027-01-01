/**
 * Local-only real-database check of the lead sources and the dropdown options that fill themselves (owner, 1 Jan 2027):
 *   - the list of sources: one spelling each, for who can see the leads, without hidden and joined ones, with added ones;
 *   - joining one source to another: the leads, their dates, a new lead under the old name, chains, circles, two at once, undo;
 *   - options added from the API and an import, never from a screen, a public form or an AI app; two at once; 500 at most
 *     with one notice; under the parent value that came with it; not lost by an admin's save;
 *   - two workspaces never see each other's.
 * Temporary workspaces, removed afterwards.
 *
 * Run it on a DISPOSABLE cluster:   tsx scripts/sources-and-options-smoke.ts   (also with ENFORCE_TENANT_RLS=true)
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById, updateTenantFeatureFlags } from "../src/lib/repositories/auth-admin-postgres";
import { createLeadForTenant, listLeadsForTenant, updateLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { createApiKeyForTenant } from "../src/lib/repositories/api-keys-postgres";
import { createFormForTenant, submitPublicForm } from "../src/lib/repositories/forms-postgres";
import { createCustomFieldForTenant, updateCustomFieldForTenant } from "../src/lib/server/admin-modules";
import { applyApplicationImport, checkApplicationImport } from "../src/lib/server/application-import";
import * as intake from "../src/lib/server/capture/intake";
import { updateLeadAsSent } from "../src/lib/server/capture/sent-update";
import { createSource, readSource } from "../src/lib/server/capture/sources";
import { previewImportForTenant, processImportJob, queueImportForTenant } from "../src/lib/server/crm";
import { captureInboundLead } from "../src/lib/server/inbound-webhooks";
import { listLeadSourcesForTenant } from "../src/lib/server/lead-sources";
import { applyModuleUpdate } from "../src/lib/server/marketplace-sync";
import { addNewOptions } from "../src/lib/server/new-options";
import * as bothRoute from "../src/app/api/v1/leads-with-opportunity/route";
import * as leadsRoute from "../src/app/api/v1/leads/route";
import { addSourceName, joinSources, listSourceNames, previewSourceJoin, showSourceName, undoSourceJoin } from "../src/lib/server/source-names";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspaces were not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (run: Promise<unknown>, code: string, label: string) => { await assert.rejects(run, (error: any) => error?.code === code || error?.message === code, label); checks++; };

  const workspace = async (name: string) => {
    const tenantId = randomUUID(), objects: Record<string, string> = {};
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [tenantId, `${name} ${tenantId.slice(0, 6)}`]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
    for (const object of ["lead", "opportunity", "activity", "application"]) {
      objects[object] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[object], tenantId, object]);
    }
    const person = async (who: string, permissions: Record<string, unknown>) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${who} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenantId, `sources.${id.slice(0, 8)}@smoke.invalid`, who, roleId]);
      return (await getCurrentUserById(id)) as any;
    };
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, run);
    return { tenantId, objects, person, as, admin: await person("Admin", { modules: { admin: "full" }, recordAccess: "ALL", isTenantAdmin: true }) };
  };
  const one = await workspace("Sources one"), two = await workspace("Sources two");
  try {
    const { admin, as, tenantId } = one;
    const counsellor = await one.person("Counsellor", { modules: { leads: "full" }, recordAccess: "OWN" });
    const closed = await one.person("No source", { modules: { leads: "full" }, recordAccess: "ALL", fieldPermissions: { leads: { source: "hidden" } } });
    let serial = 0;
    const lead = async (source: string | null, owner = admin): Promise<string> => (await as(admin, () => createLeadForTenant(admin, { name: `Lead ${++serial}`, source }, null, undefined, { ownerId: owner.id }))).id;
    const sourceOf = async (id: string) => (await q(`select source from "Lead" where id = $1`, [id]))[0].source;
    const offered = (user = admin) => as(user, () => listLeadSourcesForTenant(user));
    const names = () => as(admin, () => listSourceNames(tenantId));
    const settled = async (name: string) => (await names()).find((row) => row.key === name);

    // ---- The list ----
    for (const source of ["Website", "Website", "website ", "Referral", null, "  "]) await lead(source);
    const own = await lead("Walk in", counsellor);
    equal(await offered(), ["Website", "Referral", "Walk in"], "one spelling per source, the most used first");
    equal(await offered(counsellor), ["Walk in"], "a counsellor is offered the sources of the leads they can see");
    equal(await offered(closed), [], "and nothing when the Source field is hidden from them");
    await as(admin, () => addSourceName(admin, " Education fair "));
    equal([await offered(), await offered(counsellor), await offered(closed)], [["Website", "Referral", "Walk in", "Education fair"], ["Walk in", "Education fair"], []], "a source added by hand is offered to everyone who may see the field");
    await refused(as(admin, () => addSourceName(admin, "WEBSITE")), "SOURCE_KNOWN", "a source that is there can't be added again");
    await as(admin, () => showSourceName(admin, "referral", false));
    equal(await offered(), ["Website", "Walk in", "Education fair"], "a hidden source isn't offered");
    await as(admin, () => showSourceName(admin, "referral", true));
    equal([await offered(), await offered(counsellor)], [["Website", "Referral", "Walk in", "Education fair"], ["Walk in", "Education fair"]], "shown again, and still only to who can see its leads");
    const found = async (value: unknown, operator = "equals") => (await as(admin, () => listLeadsForTenant(admin, 1, 50, [{ logic: "AND", conditions: [{ field: "source", operator, value }] }] as any))).meta.total;
    equal([await found("Website"), await found(["WEBSITE", "referral"], "in"), await found("website", "not_equals")], [3, 4, 2], "a filter finds every spelling");

    // ---- Joining ----
    const [fb, fbSmall, fbTwice] = [await lead("FB"), await lead("fb "), await lead("FB", counsellor)];
    await q(`update "Lead" set "updatedAt" = '2026-05-01T00:00:00Z' where "tenantId" = $1`, [tenantId]);
    await lead("Facebook");
    const ruleId = randomUUID();
    await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", strategy, "updatedAt") values ($1, $2, 'FB to Asha', 'LEAD', 'ROUND_ROBIN', now())`, [ruleId, tenantId]);
    await q(`insert into "DistributionCondition" (id, "tenantId", "ruleId", field, operator, value, "updatedAt") values ($1, $2, $3, 'source', 'in', $4, now())`, [randomUUID(), tenantId, ruleId, JSON.stringify(["FB", "Referral"])]);
    await q(`insert into "LeadScoringRule" (id, "tenantId", name, "fieldKey", operator, value, "scoreChange", "updatedAt") values ($1, $2, 'From FB', 'source', 'EQUALS', 'fb', 5, now()), ($3, $2, 'Company', 'company', 'EQUALS', 'FB', 5, now())`, [randomUUID(), tenantId, randomUUID()]);
    await q(`insert into "CustomReport" (id, "tenantId", name, module, "chartType", config, "createdBy", "isPublic", "updatedAt") values ($1, $2, 'Ads today', 'LEADS', 'SAVED_VIEW', $3, $4, true, now())`, [randomUUID(), tenantId, { module: "LEADS", filters: { logic: "AND", conditions: [{ field: "source", operator: "equals", value: "FB" }] } }, admin.id]);
    const preview = await as(admin, () => previewSourceJoin(admin, "fb", "facebook"));
    equal([preview.from, preview.into, preview.leads, preview.uses.map((use) => [use.kind, use.names]).sort()], ["FB", "Facebook", 3, [["assignmentRule", ["FB to Asha"]], ["scoringRule", ["From FB"]], ["view", ["Ads today"]]]], "the preview counts the leads and names what uses the source");
    equal(await sourceOf(fb), "FB", "and changes nothing");

    const started = () => q(`select (select count(*) from "AutomationOutbox" where "tenantId" = $1)::int as automations, (select count(*) from "WebhookOutbox" where "tenantId" = $1)::int as webhooks, (select count(*) from "DomainEventOutbox" where "tenantId" = $1)::int as events`, [tenantId]);
    const before = await started();
    const join = await as(admin, () => joinSources(admin, "fb", "facebook"));
    equal([join.changed, join.left, await sourceOf(fb), await sourceOf(fbSmall), await sourceOf(fbTwice)], [3, 0, "Facebook", "Facebook", "Facebook"], "its leads have the other name");
    equal((await q(`select distinct "updatedAt"::text as at from "Lead" where id = any($1::text[])`, [[fb, fbSmall, fbTwice]])).length, 1, "and were not marked as changed today");
    equal(await started(), before, "no automation, webhook or app event was started");
    const late = await lead(" Fb");
    equal([await sourceOf(late), (await offered()).includes("FB")], ["Facebook", false], "a new lead under the old name gets the other one, and the old name isn't offered");
    equal((await q(`select metadata->>'leads' as leads, after->>'joinedTo' as into from "AuditLog" where "tenantId" = $1 and "entityType" = 'LEAD_SOURCE_NAME' and after ? 'joinedTo'`, [tenantId])), [{ leads: "3", into: "Facebook" }], "one line in the audit log, with the number");

    // A chain ends at the last one; a circle is refused; the earlier join has to wait for the later one's undo.
    const meta = await lead("Meta");
    const onward = await as(admin, () => joinSources(admin, "facebook", "meta"));
    equal([await sourceOf(fb), await sourceOf(await lead("FB")), (await settled("fb"))!.into!.name], ["Meta", "Meta", "Meta"], "joined on: the leads and the first old name end at the last one");
    await refused(as(admin, () => joinSources(admin, "meta", "fb")), "SOURCE_JOIN_CIRCLE", "a circle is refused");
    await refused(as(admin, () => undoSourceJoin(admin, join.joinId)), "SOURCE_JOINED_ON", "the first join can't be undone under the second");
    await as(admin, () => undoSourceJoin(admin, onward.joinId));
    equal([await sourceOf(fb), await sourceOf(meta), (await settled("fb"))!.into!.name, (await settled("facebook"))!.state], ["Facebook", "Meta", "Facebook", "SHOWN"], "the second undone: back to the first");

    // Undo gives back what was typed, only where the lead still has the name.
    await as(admin, () => updateLeadForTenant(admin, fbTwice, { source: "Referral" }));
    const undone = await as(admin, () => undoSourceJoin(admin, join.joinId));
    equal([undone.changed, await sourceOf(fb), await sourceOf(fbSmall), await sourceOf(fbTwice), await sourceOf(late)], [2, "FB", "fb", "Referral", "Facebook"], "undone: the old spellings, not for a lead that got another source since");
    equal([await sourceOf(await lead("FB")), (await as(admin, () => undoSourceJoin(admin, join.joinId))).changed], ["FB", 0], "the old name is its own again, and a second undo does nothing");

    // Two at once, either way round.
    const pair = await Promise.allSettled([as(admin, () => joinSources(admin, "fb", "facebook")), as(admin, () => joinSources(admin, "facebook", "fb")), as(admin, () => joinSources(admin, "fb", "facebook"))]);
    const open = await q(`select count(*)::int as n from "LeadSourceJoin" where "tenantId" = $1 and "undoneAt" is null`, [tenantId]);
    equal([open[0].n, pair.filter((item) => item.status === "fulfilled").length >= 1, (await q(`select count(distinct lower(btrim(source)))::int as n from "Lead" where "tenantId" = $1 and lower(btrim(source)) in ('fb', 'facebook')`, [tenantId]))[0].n], [1, true, 1], "two joins of the same sources at once make one");

    // Old leads can have a line break or a tab in their source: it is hidden, joined and given back like any other.
    const broken = await lead("Old"), BROKEN = "School\nvisit\t2024";
    await q(`update "Lead" set source = $2 where id = $1`, [broken, BROKEN]);
    const brokenKey = BROKEN.toLowerCase();
    await as(admin, () => showSourceName(admin, brokenKey, false));
    equal((await settled(brokenKey))!.state, "HIDDEN", "a source with a line break can be hidden");
    await as(admin, () => showSourceName(admin, brokenKey, true));
    const visit = await as(admin, () => joinSources(admin, brokenKey, "walk in"));
    equal([await sourceOf(broken), (await settled(brokenKey))!.state], ["Walk in", "JOINED"], "and joined");
    await as(admin, () => undoSourceJoin(admin, visit.joinId));
    const other = await as(admin, () => joinSources(admin, "walk in", brokenKey));
    equal([await sourceOf(broken), await sourceOf(own)], [BROKEN, BROKEN], "undone, and another one joined to it");
    await as(admin, () => undoSourceJoin(admin, other.joinId));

    // ---- Another workspace ----
    equal([await two.as(two.admin, () => listLeadSourcesForTenant(two.admin)), await two.as(two.admin, () => listSourceNames(two.tenantId))], [[], []], "another workspace sees none of it");
    await refused(two.as(two.admin, () => undoSourceJoin(two.admin, onward.joinId)), "SOURCE_JOIN_NOT_FOUND", "and can't undo it");
    await two.as(two.admin, () => createLeadForTenant(two.admin, { name: "Other", source: "FB" }));
    equal((await q(`select source from "Lead" where "tenantId" = $1`, [two.tenantId]))[0].source, "FB", "nor is its lead given the joined name");
    void own;
    // ---- Dropdowns that take new values by themselves ----
    await as(admin, () => updateTenantFeatureFlags(tenantId, { apiAccessEnabled: true, opportunityEnabled: true }));
    const addField = (objectType: string, key: string, options: string[], more: Record<string, unknown> = {}) => as(admin, () => createCustomFieldForTenant(admin, { objectType, key, label: key, type: "DROPDOWN", options, ...more })) as Promise<{ id: string }>;
    const city = await addField("LEAD", "city", ["Pune", "Delhi"], { addNewValues: true }), closedCity = await addField("LEAD", "old_city", ["Pune"]);
    const interests = await addField("LEAD", "interests", ["MBA"], { type: "MULTI_SELECT", addNewValues: true });
    const optionsOf = async (field: { id: string }) => (await q(`select options from "FieldDefinition" where id = $1`, [field.id]))[0].options as string[];
    const historyOf = async (field: { id: string }) => (await q(`select version, "changeNote" as note, "changedBy" as by, snapshot from "FieldDefinitionVersion" where "fieldDefinitionId" = $1 order by version`, [field.id]));
    const valueOf = async (leadId: string, field: { id: string }) => (await q(`select coalesce(to_jsonb("valueString"), "valueJson") as value from "CustomFieldValue" where "recordId" = $1 and "fieldDefinitionId" = $2`, [leadId, field.id]))[0]?.value ?? null;
    equal((await historyOf(city)).map((row) => [row.version, row.by, row.snapshot.addNewValues]), [[1, admin.id, true]], "a field made with the switch on starts its history with it");

    const apiKey = await as(admin, () => createApiKeyForTenant(admin, { name: "Options", permissions: { leads: "full", opportunities: "full" }, rateLimitPerMinute: 500 } as any)) as any;
    const post = async (body: Record<string, unknown>) => { const answer = await leadsRoute.POST(new Request("http://localhost/api/v1/leads", { method: "POST", headers: { authorization: `Bearer ${apiKey.id}.${apiKey.secret}`, "content-type": "application/json" }, body: JSON.stringify(body) })); const read = await answer.json() as any; assert.ok(answer.ok, JSON.stringify(read)); return read.id as string; };
    const viaApi = await post({ name: "Api one", email: "api.one@smoke.invalid", customFields: { city: " Nagpur ", old_city: "Nagpur", interests: ["mba", "Law"] } });
    equal([await optionsOf(city), await optionsOf(closedCity), await optionsOf(interests)], [["Pune", "Delhi", "Nagpur"], ["Pune"], ["MBA", "Law"]], "the API's new values are options, only with the switch on");
    equal([await valueOf(viaApi, city), await valueOf(viaApi, closedCity), await valueOf(viaApi, interests)], ["Nagpur", "Nagpur", ["MBA", "Law"]], "and saved with the lead, whether the switch is on or not");
    await post({ name: "Api two", email: "api.two@smoke.invalid", customFields: { city: "nagpur" } });
    equal([(await optionsOf(city)).length, (await historyOf(city)).length], [3, 2], "the same in other capitals is the same option");
    const logged = (await q(`select metadata from "AuditLog" where "tenantId" = $1 and "entityType" = 'CUSTOM_FIELD' and "entityId" = $2 order by "createdAt" desc limit 1`, [tenantId, city.id]))[0].metadata;
    equal([logged.added, JSON.stringify(logged).includes("Api one"), JSON.stringify(logged).includes("smoke.invalid")], [["Nagpur"], false, false], "the audit log names the option and not the lead");

    // Nobody else adds: a screen, an AI app, an automation, a public form, a person's change.
    const typed = (await as(admin, () => createLeadForTenant(admin, { name: "On screen", customFields: { city: "Screen town" } }))).id;
    await as(admin, () => createLeadForTenant({ ...admin, changeSource: { kind: "AI_APP", label: "An app" } }, { name: "From an AI app", customFields: { city: "App town" } }));
    await as(admin, () => updateLeadForTenant({ ...admin, changeSource: { kind: "AUTOMATION", label: "A rule" } }, typed, { customFields: { city: "Rule town" } }));
    const form = await as(admin, () => createFormForTenant(admin, { name: "Enquiry" })) as any;
    const questions = [{ id: "name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" }, { id: "city", type: "TEXT", label: "City", mapping: "lead.city" }];
    await q(`update "Form" set "isActive" = true, "publishedVersion" = 1, config = config || jsonb_build_object('fields', $2::jsonb) where id = $1`, [form.id, JSON.stringify(questions)]);
    const answered = await as(admin, () => submitPublicForm(form.id, { "lead.name": "On a form", "lead.email": "form@smoke.invalid", "lead.city": "Form town" })) as any;
    equal([await valueOf(answered.leadId, city), await optionsOf(city)], ["Form town", ["Pune", "Delhi", "Nagpur"]], "a screen, an AI app, an automation and a public form add nothing");

    // An agency: a try adds nothing, the real thing does.
    const agency = await as(admin, () => createSource(admin, { kind: "AGENCY", isActive: true, connectionId: null, name: "Bright Leads", settings: { mapping: [{ from: "Town", to: "custom:city" }] } } as never));
    const agencySource = (await as(admin, () => readSource(tenantId, agency)))!;
    await as(admin, () => intake.tryOut(agencySource, { Name: "Try", Mobile: "9800000201", Town: "Try town" }));
    equal((await optionsOf(city)).includes("Try town"), false, "a try of a source adds nothing");
    const kept = await as(admin, () => intake.keep(agencySource, { values: { Name: "Real", Mobile: "9800000202", Town: "Surat" } } as never));
    equal([(await intake.processNow(tenantId, kept.id)).state, (await optionsOf(city)).includes("Surat")], ["DONE", true], "a lead from an agency does");

    // The inbound webhook: its own test button adds nothing.
    await as(admin, () => captureInboundLead(tenantId, { name: "Test", email: "test@smoke.invalid", customFields: { city: "Test town" } }, `test:${randomUUID()}`, { test: true }));
    await as(admin, () => captureInboundLead(tenantId, { name: "Hook", email: "hook@smoke.invalid", customFields: { city: "Indore" } }));
    equal([(await optionsOf(city)).includes("Test town"), (await optionsOf(city)).includes("Indore")], [false, true], "a webhook adds, its test doesn't");

    // Two at once.
    await Promise.all(["Kochi", "KOCHI", "Madurai", "Salem", "kochi "].map((name, index) => post({ name: `Twin ${index}`, email: `twin.${index}@smoke.invalid`, customFields: { city: name } })));
    equal((await optionsOf(city)).map((name) => name.toLowerCase()).filter((name) => ["kochi", "madurai", "salem"].includes(name)).sort(), ["kochi", "madurai", "salem"], "several at once make one option each, and none is lost");

    // An import: named in the preview, added together, and not for a file an AI app prepared.
    const rows = [["Row one", "Bhopal", "MBA; Design"], ["Row two", "bhopal", ""], ["Row three", "Kota", "Design"], ["Row four", "Pune", ""]].map(([name, town, liked], index) => ({ name, email: `row.${index}@smoke.invalid`, city: town, interests: liked }));
    const mappings = [{ source: "name", target: "name" }, { source: "email", target: "email" }, { source: "city", target: "customFields.city" }, { source: "interests", target: "customFields.interests" }];
    const file = { module: "LEAD", duplicateMode: "SKIP" as const, fileName: "towns.csv", mappings, rows };
    equal((await as(admin, () => previewImportForTenant(admin, file, { newOptions: true })) as any).newOptions, [{ field: "city", values: ["Bhopal", "Kota"], count: 2, full: false }, { field: "interests", values: ["Design"], count: 1, full: false }], "the preview says which options each field gets");
    const wasCities = await optionsOf(city), wasVersions = (await historyOf(city)).length;
    const runImport = async (more: object = {}) => { const job = await as(admin, () => queueImportForTenant(admin, file, more)) as any; await q(`update "ImportJob" set status = 'QUEUED' where id = $1`, [job.id]); return (await processImportJob(job.id)) as any; };
    await runImport({ prepared: { app: "An app", add: 4, skip: 0, fail: 0, foreign: [] } });
    equal(await optionsOf(city), wasCities, "an import an AI app prepared adds nothing");
    await q(`update "Lead" set "deletedAt" = now(), email = null where "tenantId" = $1 and email like 'row.%'`, [tenantId]);
    const done = await runImport();
    equal([done.stats.created, await optionsOf(city), (await optionsOf(interests)).includes("Design"), (await historyOf(city)).length], [4, [...wasCities, "Bhopal", "Kota"], true, wasVersions + 1], "a person's import adds them, all in one go");

    // A dropdown that depends on another.
    const campus = await addField("LEAD", "campus", ["Kothrud", "Saket"], { addNewValues: true, dependsOn: { parentId: city.id, optionParents: { Kothrud: ["Pune"], Saket: ["Delhi"] } } });
    const tiesOf = async () => (await q(`select condition from "FieldDependencyRule" where "targetFieldId" = $1`, [campus.id]))[0].condition.optionParents;
    await post({ name: "Campus one", email: "campus.1@smoke.invalid", customFields: { city: "pune", campus: "Baner" } });
    const both = await post({ name: "Campus two", email: "campus.2@smoke.invalid", customFields: { city: "Goa", campus: "Panaji" } });
    const alone = await post({ name: "Campus three", email: "campus.3@smoke.invalid", customFields: { campus: "Nowhere" } });
    equal([await optionsOf(campus), await tiesOf()], [["Kothrud", "Saket", "Baner", "Panaji"], { Kothrud: ["Pune"], Saket: ["Delhi"], Baner: ["Pune"], Panaji: ["Goa"] }], "a new value is offered under the value that came with it, also when that one is new");
    equal([await valueOf(both, campus), await valueOf(alone, campus), (await optionsOf(city)).includes("Goa")], ["Panaji", "Nowhere", true], "without that value it is saved and not offered");

    // An admin's save of the page they opened a while ago.
    const openedWith = await optionsOf(campus), ties = await tiesOf();
    await post({ name: "Campus four", email: "campus.4@smoke.invalid", customFields: { city: "Delhi", campus: "Dwarka" } });
    await as(admin, () => updateCustomFieldForTenant(admin, campus.id, { label: "Campus", type: "DROPDOWN", options: openedWith.filter((name) => name !== "Saket").map((name) => (name === "Baner" ? "Baner Road" : name)).concat("Viman Nagar"), knownOptions: openedWith, addNewValues: true, rules: null, dependsOn: { parentId: city.id, optionParents: { Kothrud: ties.Kothrud, "Baner Road": ties.Baner, Panaji: ties.Panaji } } }));
    equal([await optionsOf(campus), (await tiesOf()).Dwarka], [["Kothrud", "Baner Road", "Panaji", "Viman Nagar", "Dwarka"], ["Delhi"]], "an admin's save keeps the option that came in meanwhile, and its place");
    await Promise.all([post({ name: "Race", email: "race@smoke.invalid", customFields: { city: "Vapi" } }), optionsOf(city).then((known) => as(admin, () => updateCustomFieldForTenant(admin, city.id, { options: known.filter((name) => name !== "Kota"), knownOptions: known })))]);
    equal([(await optionsOf(city)).includes("Vapi"), (await optionsOf(city)).includes("Kota")], [true, false], "also when both are saved at the same moment");
    await as(admin, () => updateCustomFieldForTenant(admin, interests.id, { addNewValues: false }));
    await post({ name: "Off", email: "off@smoke.invalid", customFields: { interests: ["Dance"] } });
    equal([(await optionsOf(interests)).includes("Dance"), (await historyOf(interests)).at(-1)!.snapshot.addNewValues], [false, false], "switched off: nothing is added any more, and the history says so");

    // Full: 500 options, one notice, and room again clears it.
    await q(`update "FieldDefinition" set options = (select jsonb_agg('Town ' || n) from generate_series(1, 499) n) where id = $1`, [city.id]);
    const notices = async () => (await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title = 'A dropdown is full'`, [tenantId]))[0].n;
    await post({ name: "Last", email: "last@smoke.invalid", customFields: { city: "The last one" } });
    equal([(await optionsOf(city)).length, await notices()], [500, 0], "the 500th option is added");
    const over = await post({ name: "Over", email: "over@smoke.invalid", customFields: { city: "One too many" } });
    await post({ name: "Over again", email: "over.2@smoke.invalid", customFields: { city: "Two too many" } });
    equal([(await optionsOf(city)).length, await valueOf(over, city), await notices()], [500, "One too many", 1], "after that the value is saved, and the admins hear it once");
    const full = await optionsOf(city);
    await as(admin, () => updateCustomFieldForTenant(admin, city.id, { options: full.slice(2), knownOptions: full }));
    equal((await q(`select "optionsFullAt" as at from "FieldDefinition" where id = $1`, [city.id]))[0].at, null, "with room again the notice can come again");
    await post({ name: "Room", email: "room@smoke.invalid", customFields: { city: "One too many" } });
    equal((await optionsOf(city)).includes("One too many"), true, "and new values are added again");

    // Opportunities, activities and applications.
    const typeId = randomUUID(), stageId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, one.objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stageId, tenantId, typeId]);
    const course = await addField("OPPORTUNITY", "course", ["MBA"], { addNewValues: true }), mood = await addField("ACTIVITY", "mood", ["Warm"], { addNewValues: true }), mode = await addField("APPLICATION", "mode", ["Online"], { addNewValues: true });
    const sent = await bothRoute.POST(new Request("http://localhost/api/v1/leads-with-opportunity", { method: "POST", headers: { authorization: `Bearer ${apiKey.id}.${apiKey.secret}`, "content-type": "application/json", "idempotency-key": "both-1" }, body: JSON.stringify({ lead: { name: "Both", email: "both@smoke.invalid" }, opportunity: { title: "Admission", opportunityTypeId: typeId, customFields: { course: "Law" } } }) }));
    assert.ok(sent.ok, JSON.stringify(await sent.json()));
    equal(await optionsOf(course), ["MBA", "Law"], "an opportunity from the API");
    const deal = (await q(`select id from "Opportunity" where "tenantId" = $1 limit 1`, [tenantId]))[0].id as string;
    const app = { ...admin, changeSource: { kind: "APP" as const, label: "A connected app" }, newOptions: [] };
    await as(admin, async () => { await applyModuleUpdate(app, "opportunities", deal, { customFields: { course: "Commerce" } }); await updateLeadAsSent(app, "APP", viaApi, {}, { customFields: { city: "App city" } }); await addNewOptions(app); });
    equal([(await optionsOf(course)).at(-1), (await optionsOf(city)).at(-1)], ["Commerce", "App city"], "a connected app's change of a record");
    const activityType = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Visit', now())`, [activityType, tenantId, one.objects.activity]);
    const visits = { module: "ACTIVITY", duplicateMode: "CREATE" as const, fileName: "visits.csv", mappings: [{ source: "typeId", target: "typeId" }, { source: "leadId", target: "leadId" }, { source: "mood", target: "customFields.mood" }], rows: [{ typeId: activityType, leadId: viaApi, mood: "Keen" }] };
    equal((await as(admin, () => previewImportForTenant(admin, visits, { newOptions: true })) as any).newOptions, [{ field: "mood", values: ["Keen"], count: 1, full: false }], "the preview of activities says it too");
    const visitJob = await as(admin, () => queueImportForTenant(admin, visits)) as any, visited = await processImportJob(visitJob.id) as any;
    equal([visited.stats.created, await optionsOf(mood)], [1, ["Warm", "Keen"]], "an activity from a file");
    const [catalog, university, program] = [randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Courses')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'North')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'MBA')`, [program, tenantId, university]);
    await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $2, $3, 'Applied', 0)`, [randomUUID(), tenantId, program]);
    const applied = [{ email: "both@smoke.invalid", program: "MBA", fields: { mode: "Evening" } }];
    const looked = await as(admin, () => checkApplicationImport(admin, applied));
    equal([looked.rows[0].problem, looked.newOptions, await optionsOf(mode)], [null, [{ field: "mode", values: ["Evening"], count: 1, full: false }], ["Online"]], "the check of applications names the option and adds nothing");
    await as(admin, () => applyApplicationImport(admin, applied, "applications.csv"));
    equal(await optionsOf(mode), ["Online", "Evening"], "and the import adds it");

    // Another workspace with the same field.
    const theirs = await two.as(two.admin, () => createCustomFieldForTenant(two.admin, { objectType: "LEAD", key: "city", label: "city", type: "DROPDOWN", options: ["Pune"], addNewValues: true })) as { id: string };
    await addNewOptions({ ...two.admin, newOptions: [{ fieldId: course.id, value: "Not theirs", parentValue: null }] });
    equal([await optionsOf(theirs), await optionsOf(course)], [["Pune"], ["MBA", "Law", "Commerce"]], "another workspace's field stays as it is, and it can't add to ours");
    console.log(`Sources and options smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    await removeWorkspaces(q, [one.tenantId, two.tenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
