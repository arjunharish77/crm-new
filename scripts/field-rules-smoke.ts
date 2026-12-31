/**
 * Local-only real-database check of validation rules and dependent dropdowns for custom fields (MH-18, 25 Dec 2026):
 *   - a workspace that sets nothing up stores nothing and is refused nothing;
 *   - an admin's rules and dependencies are stored, read back with the fields and the form's metadata, audited,
 *     and refused when they can't work (a loop, a parent of another record type, an activity field, a bad pattern);
 *   - every write of a custom value by a person or an outside system is held to them: creating and editing leads
 *     and opportunities, the v1 API, imports (a failed row with the reason) and public forms (the message by the
 *     question); a refused write changes nothing else of the record;
 *   - a value older than its rule stays until someone edits that field, and never blocks another field's save;
 *   - a parent the writer may not see is never checked against, and the CRM's own writers are not refused;
 *   - reworded options carry their ties, a removed parent option stays tied, a deleted field takes its settings;
 *   - owner's answer 32: an import, the API, a connected app or an inbound webhook that changes a parent dropdown
 *     without its dependent dropdown is refused with the reason when the stored choice wouldn't belong any more,
 *     and nothing is cleared; the pair, or the child emptied, goes through; automations and call outcomes are
 *     still free; a person is never blocked, and the screen's one-field edit clears the child in the same save;
 *   - owner's answer 31: a public form is given what it needs to filter a dependent dropdown, and nothing the
 *     form doesn't already show; a wrong pair sent anyway is still refused by the server;
 *   - owner's answers of 26 Dec 2026: a form filled in inside the CRM (the Forms panel) is given the same data,
 *     only what that form shows; a submission with a dependent choice and no answer for its parent is refused
 *     beside the child question when the parent's question is on the form and shown, on a public form and on a
 *     form filled in inside the CRM, with nothing written; a choice that is always offered, a form without the
 *     parent's question, a parent hidden by a condition, and an update of a lead with the parent alone go through;
 *     a compulsory dependent question that has nothing to choose for the parent's answer is not asked for, on a
 *     public form and on a form filled in inside the CRM (the answer sent anyway is still a wrong pair), it stays
 *     compulsory for a parent answer that has choices, and the form builder is told which answers leave nothing;
 *   - another workspace sees none of it.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/field-rules-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { withTransaction } from "../src/lib/db/transaction";
import { FieldRuleError, FieldRuleSettingsError } from "../src/lib/field-rules";
import * as automations from "../src/lib/repositories/automations-postgres";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import { getPublicForm, listAvailableFormsForPlacement, submitPublicForm } from "../src/lib/repositories/forms-postgres";
import { FormValidationError } from "../src/lib/forms/form-schema";
import { formDependentChoices, formNoChoicesWarning, formParentValuesWithoutChoices, formQuestionsNotNeeded } from "../src/lib/forms/dependent-choices";
import { submitContextualFormForUser } from "../src/lib/server/form-fills";
import * as admins from "../src/lib/server/admin-modules";
import { createApiRecords } from "../src/lib/server/create-records";
import { processImportJob } from "../src/lib/server/crm";
import { serverError } from "../src/lib/server/http";
import { getObjectMetadataForTenant } from "../src/lib/server/metadata";
import { withPublicFormContext } from "../src/lib/server/public-form-context";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createField = asRequest(admins.createCustomFieldForTenant);
const updateField = asRequest(admins.updateCustomFieldForTenant);
const deleteField = asRequest(admins.deleteCustomFieldForTenant);
const listFields = asRequest(admins.listCustomFieldsForTenant);
const createLead = asRequest(leadsRepo.createLeadForTenant);
const updateLead = asRequest(leadsRepo.updateLeadForTenant);
const getLead = asRequest(leadsRepo.getLeadForTenant);
const createOpportunity = asRequest(opportunitiesRepo.createOpportunityForTenant);
const updateOpportunity = asRequest(opportunitiesRepo.updateOpportunityForTenant);
const getOpportunity = asRequest(opportunitiesRepo.getOpportunityForTenant);
const createFromApi = asRequest(createApiRecords);
const formMetadata = (user: any, object: string) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => getObjectMetadataForTenant(object, user.tenantId));

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  // The write is refused for a field rule, with this message for this field.
  const refused = async (run: () => Promise<unknown>, key: string, message: string | RegExp, label: string) => {
    const error: any = await run().then(() => null, (caught) => caught);
    assert.ok(error instanceof FieldRuleError, `${label}: expected a field rule refusal, got ${error ? error.message : "a save"}`);
    if (typeof message === "string") assert.equal(error.fieldErrors[key], message, label);
    else assert.match(String(error.fieldErrors[key]), message, label);
    checks++;
  };
  const notSaved = async (run: () => Promise<unknown>, message: RegExp, label: string) => {
    const error: any = await run().then(() => null, (caught) => caught);
    assert.ok(error instanceof FieldRuleSettingsError, `${label}: expected the settings to be refused, got ${error ? error.message : "a save"}`);
    assert.match(error.message, message, label);
    checks++;
  };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;
  const count = async (sql: string, args: unknown[]) => Number((await q(`select count(*)::int as n from ${sql}`, args)).rows[0].n);
  const ruleRows = async (tenant = tenantId) => [await count(`"FieldValidationRule" where "tenantId" = $1`, [tenant]), await count(`"FieldDependencyRule" where "tenantId" = $1`, [tenant])];
  try {
    const objectIds: Record<string, Record<string, string>> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Field rules smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { opportunityEnabled: true, formBuilderEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
      objectIds[id] = {};
      for (const name of ["lead", "opportunity", "activity"]) {
        objectIds[id][name] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectIds[id][name], id, name]);
      }
    }
    const person = async (tenant: string, permissions: Record<string, unknown>) => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${id.slice(0, 6)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [id, tenant, `rules.${id.slice(0, 8)}@smoke.invalid`, roleId]);
      return { id, tenantId: tenant, isTenantAdmin: true, role: { permissions } } as any;
    };
    const admin = await person(tenantId, { recordAccess: "ALL" });
    const stranger = await person(otherTenantId, { recordAccess: "ALL" });
    // Sees every lead, but not the University field.
    const counsellor = await person(tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { university: "hidden" } } });
    const typeId = randomUUID(); const otherTypeId = randomUUID();
    for (const [id, name] of [[typeId, "Admission"], [otherTypeId, "Scholarship"]]) {
      await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, $4, true, now())`, [id, tenantId, objectIds[tenantId].opportunity, name]);
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 0, now())`, [randomUUID(), tenantId, id]);
    }
    const field = async (input: Record<string, unknown>) => (await createField(admin, input)).id as string;
    const university = await field({ objectType: "LEAD", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"], order: 1 });
    const course = await field({ objectType: "LEAD", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"], order: 2 });
    const roll = await field({ objectType: "LEAD", key: "roll", label: "Roll number", type: "TEXT", order: 3 });
    const city = await field({ objectType: "LEAD", key: "city", label: "City", type: "TEXT", order: 4 });
    const visit = await field({ objectType: "LEAD", key: "visit", label: "Campus visit", type: "DATE", order: 5 });
    const campus = await field({ objectType: "OPPORTUNITY", key: "campus", label: "Campus", type: "DROPDOWN", options: ["North", "South"], order: 1 });
    const hostel = await field({ objectType: "OPPORTUNITY", key: "hostel", label: "Hostel", type: "DROPDOWN", options: ["Boys", "Girls", "Day scholar"], entityType: "OPPORTUNITY_TYPE", entityTypeId: typeId, order: 2 });
    const callNote = await field({ objectType: "ACTIVITY", key: "call_note", label: "Call note", type: "TEXT", order: 1 });
    const custom = async (leadId: string) => ((await getLead(admin, leadId)) as any).customFields;

    // ---- nothing set up: nothing stored, nothing refused
    const old: any = await createLead(admin, { name: "Older than the rules", email: "old@smoke.invalid", customFields: { university: "Manipal", course: "MCA", roll: "ab", city: "Pune", visit: "2020-01-01" } });
    equal([await custom(old.id), await ruleRows()], [{ university: "Manipal", course: "MCA", roll: "ab", city: "Pune", visit: "2020-01-01T00:00:00.000Z" }, [0, 0]], "without rules every value is saved as before and nothing is stored about rules");
    equal((await listFields(admin, "LEAD")).map((row: any) => [row.key, row.rules, row.dependsOn]), [["university", null, null], ["course", null, null], ["roll", null, null], ["city", null, null], ["visit", null, null]], "the field list says: no rules, no dependencies");
    await updateField(admin, city, { label: "Home city", required: false });
    equal([await ruleRows(), await count(`"AuditLog" where "tenantId" = $1 and "entityType" = 'FIELD_RULES'`, [tenantId])], [[0, 0], 0], "an ordinary save of a field still stores nothing about rules");

    // ---- an admin sets rules and a dependency
    const rollRules = { minLength: 4, maxLength: 8, format: "DIGITS", message: "Enter the roll number in digits (4 to 8)." };
    await updateField(admin, roll, { rules: rollRules });
    await updateField(admin, roll, { label: "Roll number", type: "TEXT", required: false, options: null, rules: { ...rollRules, format: "digits" }, dependsOn: null });
    equal([await ruleRows(), await count(`"AuditLog" where "tenantId" = $1 and "entityType" = 'FIELD_RULES' and "entityId" = $2`, [tenantId, roll])], [[1, 0], 1], "rules are stored once, and saving the same again writes no second history line");
    await updateField(admin, visit, { rules: { date: "NOT_PAST" } });
    const marks = await field({ objectType: "LEAD", key: "marks", label: "Marks", type: "NUMBER", order: 6, rules: { min: 0, max: 100 } });
    const pan = await field({ objectType: "LEAD", key: "pan", label: "PAN", type: "TEXT", order: 7, rules: { format: "PATTERN", pattern: "[A-Z]{5}[0-9]{4}[A-Z]" } });
    await notSaved(() => createField(admin, { objectType: "LEAD", key: "broken", label: "Broken", type: "TEXT", rules: { minLength: 9, maxLength: 2 } }), /shortest length/, "rules that contradict each other aren't saved");
    equal(await count(`"FieldDefinition" where "tenantId" = $1 and key = 'broken'`, [tenantId]), 0, "and the field isn't added without them");
    await notSaved(() => updateField(admin, pan, { rules: { format: "PATTERN", pattern: "(a+)+" } }), /repeated group/, "a pattern that could hang the server isn't saved");
    await notSaved(() => updateField(admin, university, { rules: { minLength: 2 } }), /can't have rules/, "a dropdown takes no rules");
    await notSaved(() => updateField(admin, callNote, { rules: { minLength: 2 } }), /lead, opportunity and application fields only/, "an activity field takes no rules");

    const ties = { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"], "Not an option": ["Jain"] };
    await updateField(admin, course, { dependsOn: { parentId: university, optionParents: ties } });
    await updateField(admin, hostel, { dependsOn: { parentId: campus, optionParents: { Boys: ["North"], Girls: ["South"] } } });
    await notSaved(() => updateField(admin, university, { dependsOn: { parentId: course } }), /can't depend on each other/, "two fields can't depend on each other");
    await notSaved(() => updateField(admin, course, { dependsOn: { parentId: course } }), /itself/, "nor a field on itself");
    await notSaved(() => updateField(admin, course, { dependsOn: { parentId: roll } }), /only depend on a dropdown/, "the parent must be a dropdown");
    await notSaved(() => updateField(admin, course, { dependsOn: { parentId: campus } }), /same record type/, "of the same record type");
    await notSaved(() => updateField(admin, campus, { dependsOn: { parentId: hostel } }), /only one type has/, "that every record with the child has");
    await notSaved(() => updateField(admin, course, { dependsOn: { parentId: randomUUID() } }), /doesn't exist/, "and must exist");
    const listed = (await listFields(admin, "LEAD")).find((row: any) => row.key === "course") as any;
    equal(listed.dependsOn, { parentId: university, parentKey: "university", parentLabel: "University", optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } }, "the dependency is read back with the field, without ties of what isn't an option");
    const metadata: any = await formMetadata(admin, "lead");
    const meta = (key: string) => metadata.fields.find((item: any) => item.key === key);
    equal([meta("roll").rules, meta("course").dependsOn.parentKey, meta("city").rules, meta("name").rules], [{ ...rollRules }, "university", null, undefined], "the lead form's metadata carries rules and dependencies of custom fields only");
    equal(await ruleRows(), [4, 2], "one stored row per field with rules, one per dependent field");

    // ---- leads: what breaks a rule is refused, and nothing else of the write is kept
    const leadsNamed = (name: string) => count(`"Lead" where "tenantId" = $1 and name = $2`, [tenantId, name]);
    await refused(() => createLead(admin, { name: "Never created", customFields: { roll: "12a", city: "Pune" } }), "roll", rollRules.message, "a new lead with a value that breaks a rule is refused with the admin's message");
    equal(await leadsNamed("Never created"), 0, "and no lead is left behind");
    const asha: any = await createLead(admin, { name: "Asha", email: "asha@smoke.invalid", customFields: { university: "jain", course: "mca", roll: "1234", marks: "88", pan: "ABCDE1234F" } });
    equal(await custom(asha.id), { university: "Jain", course: "MCA", roll: "1234", marks: 88, pan: "ABCDE1234F" }, "what fits is saved, with the options' own spelling");
    await refused(() => createLead(admin, { name: "Never created", customFields: { marks: 101 } }), "marks", "Marks must be 100 or less.", "a number above the largest value");
    await refused(() => createLead(admin, { name: "Never created", customFields: { pan: "abcde1234f" } }), "pan", "PAN isn't in the right format.", "a text that doesn't match the pattern");
    await refused(() => createLead(admin, { name: "Never created", customFields: { visit: "2020-01-01" } }), "visit", "Campus visit can't be in the past.", "a date in the past");
    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
    check(((await createLead(admin, { name: "Visitor", customFields: { visit: tomorrow } })) as any).customFields.visit, "a date from today on is saved");
    await refused(() => createLead(admin, { name: "Never created", customFields: { course: "MCA" } }), "course", /^Choose University first/, "a dependent choice without its parent");
    await refused(() => createLead(admin, { name: "Never created", customFields: { university: "Amity", course: "MCA" } }), "course", "“MCA” isn't a choice for Course when University is “Amity”.", "a dependent choice of another parent value");
    check(((await createLead(admin, { name: "Undecided", customFields: { course: "Counselling call" } })) as any).customFields.course === "Counselling call", "an option tied to nothing is offered always");
    equal(await leadsNamed("Never created"), 0, "none of the refused leads exists");

    // ---- values older than their rule: left alone, never in the way
    equal(((await updateLead(admin, old.id, { name: "Renamed" })) as any).name, "Renamed", "another field of a lead with old values saves");
    equal(((await updateLead(admin, old.id, { company: "Acme", customFields: { roll: "ab", course: "MCA", visit: "2020-01-01T00:00:00.000Z", city: "Mysuru" } })) as any).customFields.city, "Mysuru", "old values sent back unchanged don't block the save");
    await refused(() => updateLead(admin, old.id, { name: "Should not stick", customFields: { roll: "abc" } }), "roll", rollRules.message, "editing the old value to another that breaks the rule is refused");
    equal([((await getLead(admin, old.id)) as any).name, (await custom(old.id)).roll], ["Renamed", "ab"], "and the rest of that save isn't kept");
    equal(((await updateLead(admin, old.id, { customFields: { roll: "123456" } })) as any).customFields.roll, "123456", "editing it to a value that fits works");
    equal(((await updateLead(admin, old.id, { customFields: { roll: "" } })) as any).customFields.roll, undefined, "and clearing a value is always allowed");

    // ---- dependent choices on an edit
    equal(((await updateLead(admin, old.id, { customFields: { university: "Amity" } })) as any).customFields, { university: "Amity", course: "MCA", city: "Mysuru", visit: "2020-01-01T00:00:00.000Z" }, "changing only the parent leaves the child as it is");
    await refused(() => updateLead(admin, old.id, { customFields: { course: "BCA" } }), "course", "“BCA” isn't a choice for Course when University is “Amity”.", "the child is judged against the stored parent");
    equal(((await updateLead(admin, old.id, { customFields: { course: "MBA" } })) as any).customFields.course, "MBA", "a choice of the stored parent's value is saved");
    await refused(() => updateLead(admin, old.id, { customFields: { university: "Jain", course: "MBA" } }), "course", "“MBA” isn't a choice for Course when University is “Jain”.", "parent and child sent together must fit, though the child didn't change");
    equal(((await updateLead(admin, old.id, { customFields: { university: "Jain", course: null } })) as any).customFields.course, undefined, "the form's way: the new parent with the child cleared");

    // ---- a parent the writer can't see
    const seen: any = await updateLead(counsellor, old.id, { customFields: { course: "BCA" } });
    equal([seen.customFields.course, "university" in seen.customFields, (await custom(old.id)).university], ["BCA", false, "Jain"], "a person who can't see the parent saves the child, and the answer doesn't show the parent");
    await refused(() => updateLead(counsellor, old.id, { customFields: { roll: "x" } }), "roll", rollRules.message, "that person is still held to the rules of what they can see");

    // ---- who is held to the rules
    const as = (kind: string) => ({ ...admin, changeSource: { kind, label: "Smoke" } });
    for (const kind of ["API_KEY", "APP", "INBOUND_WEBHOOK", "IMPORT"]) await refused(() => updateLead(as(kind), asha.id, { customFields: { roll: "x" } }), "roll", rollRules.message, `${kind} is held to the rules`);
    equal(((await updateLead(as("SYSTEM"), asha.id, { customFields: { roll: "from a call" } })) as any).customFields.roll, "from a call", "the CRM's own write (a call outcome) isn't refused");
    await runWithTenantContext({ tenantId, userId: admin.id, roleId: null }, () => withTransaction(admin, (tx) => automations.auditedRecordUpdate({ user: as("AUTOMATION"), automationId: null, client: tx }, "Lead", asha.id, {}, { values: { roll: "by automation", course: "BCA" }, typeId: null })));
    equal([(await custom(asha.id)).roll, (await custom(asha.id)).course], ["by automation", "BCA"], "nor an automation's");
    await refused(() => updateLead(admin, asha.id, { customFields: { roll: "still wrong" } }), "roll", rollRules.message, "a person editing that field afterwards is");
    await updateLead(admin, asha.id, { customFields: { roll: "1234", course: "MCA" } });

    // ---- a parent dropdown changed alone (owner's answer 32): refused for imports and the API, nothing cleared
    const alone = (child: string, value: string, parent: string, to: string) => `${child} is “${value}”, which isn't a choice when ${parent} is “${to}”. Give a ${child} that fits in the same change, or empty it.`;
    for (const kind of ["IMPORT", "API_KEY", "APP", "INBOUND_WEBHOOK"]) {
      await refused(() => updateLead(as(kind), asha.id, { company: "Should not stick", customFields: { university: "Manipal" } }), "university", alone("Course", "MCA", "University", "Manipal"), `${kind}: the parent changed alone is refused with the reason`);
    }
    equal([(await custom(asha.id)).university, (await custom(asha.id)).course, ((await getLead(admin, asha.id)) as any).company ?? null], ["Jain", "MCA", null], "nothing was changed or cleared, and the rest of that write isn't kept");
    const apiError: any = await updateLead(as("API_KEY"), asha.id, { customFields: { university: "Amity" } }).then(() => null, (caught) => caught);
    const apiAnswer = serverError("Failed to update lead", apiError);
    equal([apiAnswer.status, await apiAnswer.json()], [400, { code: "USER_MESSAGE", message: alone("Course", "MCA", "University", "Amity"), fieldErrors: { university: alone("Course", "MCA", "University", "Amity") } }], "the API is answered 400 with the reason beside the field it sent");
    await refused(() => updateLead(as("API_KEY"), asha.id, { customFields: { university: "" } }), "university", "Course is “MCA”, which is only offered for some values of University. Empty Course in the same change, or keep University.", "emptying the parent alone is refused too: the choice needs one");
    equal(((await updateLead(as("IMPORT"), asha.id, { customFields: { university: "Jain" } })) as any).customFields.course, "MCA", "the same parent value sent again is no change, so nothing is refused");
    equal(((await updateLead(as("API_KEY"), asha.id, { customFields: { university: "Manipal", course: "BCA" } })) as any).customFields.course, "BCA", "parent and child sent together go through, as before");
    equal(((await updateLead(as("APP"), asha.id, { customFields: { university: "Jain", course: null } })) as any).customFields.course, undefined, "and so does the new parent with the child emptied");
    equal(((await updateLead(as("API_KEY"), asha.id, { customFields: { course: "Counselling call" } })) as any).customFields.course, "Counselling call", "a choice that is always offered");
    equal(((await updateLead(as("INBOUND_WEBHOOK"), asha.id, { customFields: { university: "Amity" } })) as any).customFields, { university: "Amity", course: "Counselling call", roll: "1234", marks: 88, pan: "ABCDE1234F" }, "is never in the way of a new parent value");
    await updateLead(as("API_KEY"), asha.id, { customFields: { course: "MBA" } });
    equal(((await updateLead(as("IMPORT"), asha.id, { customFields: { university: "Manipal" } })) as any).customFields.university, "Manipal", "a parent changed alone goes through when the stored choice belongs to the new value too");
    // Automations and call outcomes stay free of it (answers 7 and 33): the child is left as it is.
    await runWithTenantContext({ tenantId, userId: admin.id, roleId: null }, () => withTransaction(admin, (tx) => automations.auditedRecordUpdate({ user: as("AUTOMATION"), automationId: null, client: tx }, "Lead", asha.id, {}, { values: { university: "Jain" }, typeId: null })));
    equal([(await custom(asha.id)).university, (await custom(asha.id)).course], ["Jain", "MBA"], "an automation changing the parent alone is not refused, and clears nothing");
    equal(((await updateLead(as("SYSTEM"), asha.id, { customFields: { university: "Amity" } })) as any).customFields.university, "Amity", "nor is a call outcome's copy");
    await updateLead(as("SYSTEM"), asha.id, { customFields: { university: "Jain" } });
    // A person is never blocked: the server leaves the child for them, and the screens send the child cleared.
    equal(((await updateLead(admin, asha.id, { customFields: { university: "Manipal" } })) as any).customFields.course, "MBA", "a person changing the parent alone is not refused");
    await updateLead(admin, asha.id, { customFields: { course: "BCA" } });
    equal(((await updateLead(admin, asha.id, { customFields: { university: "Jain", course: null } })) as any).customFields, { university: "Jain", roll: "1234", marks: 88, pan: "ABCDE1234F" }, "the one-field edit on the lead page: the new parent and the cleared child in one save");
    // A pair in which the writer can't see one field is left alone, so the message can't give a value away.
    await updateLead(admin, asha.id, { customFields: { course: "MCA" } });
    const noCourse = await person(tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { course: "hidden" } } });
    const blind: any = await updateLead({ ...noCourse, changeSource: { kind: "IMPORT", label: "Smoke" } }, asha.id, { customFields: { university: "Manipal" } });
    equal([blind.customFields.university, "course" in blind.customFields, (await custom(asha.id)).course], ["Manipal", false, "MCA"], "an import by someone who can't see the child changes the parent: no message can give the hidden choice away");
    await updateLead(admin, asha.id, { customFields: { university: "Jain" } });

    // ---- opportunities, with a field only one type has
    await refused(() => createOpportunity(admin, { title: "Never created", leadId: asha.id, opportunityTypeId: typeId, customFields: { campus: "North", hostel: "Girls" } }), "hostel", "“Girls” isn't a choice for Hostel when Campus is “North”.", "a new opportunity is held to its type's dependency");
    equal(await count(`"Opportunity" where "tenantId" = $1 and title = 'Never created'`, [tenantId]), 0, "and isn't left behind");
    const deal: any = await createOpportunity(admin, { title: "Admission", leadId: asha.id, opportunityTypeId: typeId, customFields: { campus: "South", hostel: "Girls" } });
    await refused(() => updateOpportunity(admin, deal.id, { title: "Should not stick", customFields: { hostel: "Boys" } }), "hostel", "“Boys” isn't a choice for Hostel when Campus is “South”.", "and so is an edit");
    equal([((await getOpportunity(admin, deal.id)) as any).title, ((await updateOpportunity(admin, deal.id, { customFields: { hostel: "Day scholar" } })) as any).customFields.hostel], ["Admission", "Day scholar"], "the refused edit changed nothing; a choice that fits is saved");
    equal(((await createOpportunity(admin, { title: "Scholarship", leadId: asha.id, opportunityTypeId: otherTypeId, customFields: { campus: "North", hostel: "Girls" } })) as any).customFields, { campus: "North" }, "another type doesn't have the dependent field at all");
    await updateOpportunity(admin, deal.id, { customFields: { hostel: "Girls" } });
    await refused(() => updateOpportunity(as("API_KEY"), deal.id, { title: "Should not stick", customFields: { campus: "North" } }), "campus", alone("Hostel", "Girls", "Campus", "North"), "an opportunity's parent changed alone through the API is refused the same way");
    equal([((await getOpportunity(admin, deal.id)) as any).title, ((await getOpportunity(admin, deal.id)) as any).customFields], ["Admission", { campus: "South", hostel: "Girls" }], "and the opportunity is as it was");
    equal(((await updateOpportunity(as("API_KEY"), deal.id, { customFields: { campus: "North", hostel: "Boys" } })) as any).customFields, { campus: "North", hostel: "Boys" }, "the pair goes through");
    equal(((await updateOpportunity(admin, deal.id, { customFields: { campus: "South" } })) as any).customFields, { campus: "South", hostel: "Boys" }, "a person is not blocked on an opportunity either");
    await refused(() => createFromApi(as("API_KEY"), "combined", { lead: { name: "Api lead", customFields: { roll: "1234" } }, opportunity: { title: "Api deal", opportunityTypeId: typeId, customFields: { campus: "North", hostel: "Girls" } } }, null), "hostel", /isn't a choice for Hostel/, "the v1 API's lead-with-opportunity is refused as a whole");
    equal(await leadsNamed("Api lead"), 0, "its lead isn't created either");

    // ---- import: a row that breaks a rule fails with the reason, the others go in
    const jobId = randomUUID();
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, 'LEAD', 'smoke.csv', $4, 'QUEUED', $5, now())`,
      [jobId, tenantId, admin.id, { fields: [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "Roll", target: "customFields.roll" }, { source: "University", target: "customFields.university" }, { source: "Course", target: "customFields.course" }], duplicateMode: "UPDATE" },
        JSON.stringify([
          { Name: "Imported fine", Email: "fine@smoke.invalid", Roll: "5678", University: "Manipal", Course: "BCA" },
          { Name: "Imported wrong roll", Email: "wrong@smoke.invalid", Roll: "56-78" },
          { Name: "Asha", Email: "asha@smoke.invalid", Course: "BCA" },
          { Name: "Asha", Email: "asha@smoke.invalid", University: "Manipal", Course: "BCA", Roll: "1234" },
        ])]);
    const job: any = await processImportJob(jobId);
    equal([job?.status, job?.stats?.created, job?.stats?.updated, job?.stats?.failed], ["COMPLETED_WITH_ERRORS", 1, 1, 2], "the import creates and updates what fits and fails the two rows that don't");
    equal((job?.errors ?? []).map((row: any) => [row.row, row.message]), [[2, rollRules.message.includes("Roll number") ? rollRules.message : `Roll number: ${rollRules.message}`], [3, "“BCA” isn't a choice for Course when University is “Jain”."]], "each failed row says why, with the field's name");
    equal([await leadsNamed("Imported wrong roll"), await custom(asha.id)], [0, { university: "Manipal", course: "BCA", roll: "1234", marks: 88, pan: "ABCDE1234F" }], "the failed row left nothing; the last row updated the lead");

    // ---- import, rows of every kind for a parent changed alone (answer 32): refused rows are reported, nothing is cleared
    const pairJobId = randomUUID();
    await q(`insert into "ImportJob" (id, "tenantId", "userId", module, "filePath", mapping, status, rows, "updatedAt") values ($1, $2, $3, 'LEAD', 'pairs.csv', $4, 'QUEUED', $5, now())`,
      [pairJobId, tenantId, admin.id, { fields: [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "University", target: "customFields.university" }, { source: "Course", target: "customFields.course" }], duplicateMode: "UPDATE" },
        JSON.stringify([
          { Name: "Asha", Email: "asha@smoke.invalid", University: "Jain" },                           // 1 parent alone, BCA doesn't belong: refused
          { Name: "Imported fine", Email: "fine@smoke.invalid", University: "Manipal", Course: "MBA" }, // 2 the pair: updated
          { Name: "Imported fine", Email: "fine@smoke.invalid", University: "Amity" },                  // 3 parent alone, MBA belongs to Amity too: updated
          { Name: "Imported fine", Email: "fine@smoke.invalid", University: "Jain" },                   // 4 parent alone, MBA doesn't belong: refused
          { Name: "Imported fine", Email: "fine@smoke.invalid", University: "Amity" },                  // 5 the same parent again: no change
          { Name: "Parent only", Email: "parentonly@smoke.invalid", University: "Amity" },              // 6 a new lead has no child yet: created
          { Name: "Asha", Email: "asha@smoke.invalid", Course: "MCA" },                                 // 7 child alone against the stored parent: refused as before
          { Name: "Asha", Email: "asha@smoke.invalid", University: "Manipal", Course: "BCA" },          // 8 the pair it already has: no change
        ])]);
    const pairJob: any = await processImportJob(pairJobId);
    equal([pairJob?.status, pairJob?.stats?.created, pairJob?.stats?.updated, pairJob?.stats?.failed], ["COMPLETED_WITH_ERRORS", 1, 4, 3], "the import refuses the rows that would leave a pair that doesn't fit, and takes the others");
    equal((pairJob?.errors ?? []).map((row: any) => [row.row, row.message]), [[1, alone("Course", "BCA", "University", "Jain")], [4, alone("Course", "MBA", "University", "Jain")], [7, "“MCA” isn't a choice for Course when University is “Manipal”."]], "each refused row says why");
    const fineLead = (await q(`select id from "Lead" where "tenantId" = $1 and email = 'fine@smoke.invalid'`, [tenantId])).rows[0];
    equal([(await custom(asha.id)).university, (await custom(asha.id)).course, (await custom(fineLead.id)).university, (await custom(fineLead.id)).course], ["Manipal", "BCA", "Amity", "MBA"], "no child was cleared or left with a choice that doesn't fit");
    equal(await count(`"AuditLog" where "tenantId" = $1 and "entityType" = 'LEAD' and "entityId" = $2 and action = 'UPDATE' and metadata -> 'source' ->> 'id' = $3`, [tenantId, asha.id, pairJobId]), 0, "and a refused row wrote no history line");

    // ---- public form: refused before anything is written, the message by the question
    const formId = randomUUID();
    await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, "isActive", "spamProtection", "updatedAt") values ($1, $2, $3, 'Rules smoke form', $4, true, false, now())`, [formId, tenantId, objectIds[tenantId].lead, JSON.stringify([
      { id: "q-name", type: "TEXT", label: "Name", mapping: "lead.name" },
      { id: "q-email", type: "EMAIL", label: "Email", mapping: "lead.email" },
      { id: "q-university", type: "TEXT", label: "University", mapping: "lead.university" },
      { id: "q-course", type: "TEXT", label: "Course", mapping: "lead.course" },
      { id: "q-roll", type: "TEXT", label: "Roll number", mapping: "lead.roll" },
    ])]);
    // The messages by question when the submission is refused for its answers; null when it went through.
    const formError = async (answers: Record<string, unknown>, form = formId) => {
      // As the public route calls it: inside the form's workspace.
      const error: any = await withPublicFormContext(form, () => submitPublicForm(form, { "lead.name": "Form person", "lead.email": "form@smoke.invalid", ...answers })).then(() => null, (caught) => caught);
      if (error && !error.fieldErrors) throw error;
      return error?.fieldErrors ?? null;
    };
    equal(await formError({ "lead.roll": "12ab" }), { "q-roll": rollRules.message }, "a form answer that breaks a rule is refused with the message for its question");
    equal(await formError({ "lead.university": "Jain", "lead.course": "MBA" }), { "q-course": "“MBA” isn't a choice for Course when University is “Jain”." }, "and so is a dependent choice that doesn't fit the parent's answer");
    equal(await count(`"Lead" where "tenantId" = $1 and email = 'form@smoke.invalid'`, [tenantId]), 0, "nothing was written for the refused submissions");
    equal(await formError({ "lead.university": "Jain", "lead.course": "MCA", "lead.roll": "4321" }), null, "answers that fit go through");
    const formLead = (await q(`select id from "Lead" where "tenantId" = $1 and email = 'form@smoke.invalid'`, [tenantId])).rows[0];
    equal(await custom(formLead.id), { university: "Jain", course: "MCA", roll: "4321" }, "and are saved to the lead");

    // ---- public form with dropdowns (owner's answer 31): the browser is given what it needs to filter, and no more
    const pickFormId = randomUUID();
    await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, "isActive", "spamProtection", "updatedAt") values ($1, $2, $3, 'Rules smoke form with choices', $4, true, false, now())`, [pickFormId, tenantId, objectIds[tenantId].lead, JSON.stringify([
      { id: "q-name", type: "TEXT", label: "Name", mapping: "lead.name" },
      { id: "q-email", type: "EMAIL", label: "Email", mapping: "lead.email" },
      // This form offers two of the three universities, and not every course.
      { id: "q-university", type: "SELECT", label: "Which university?", mapping: "lead.university", options: ["Manipal", "Jain"] },
      { id: "q-course", type: "SELECT", label: "Which course?", mapping: "lead.course", options: ["MBA", "BCA", "MCA", "Counselling call"] },
    ])]);
    const publicForm = async (id: string) => (await withPublicFormContext(id, () => getPublicForm(id))) as any;
    const shown = await publicForm(pickFormId);
    equal(shown.config.dependentChoices, { "q-course": { parentFieldIds: ["q-university"], parentValues: ["Manipal", "Jain"], optionParents: { MBA: ["Manipal"], BCA: ["Manipal"], MCA: ["Jain"] } } }, "the public form is told which of its choices belong to which of its parent's choices");
    const sentToBrowser = JSON.stringify(shown);
    check(!sentToBrowser.includes("Amity") && !sentToBrowser.includes('"University"') && !sentToBrowser.includes("Roll number") && !sentToBrowser.includes(course), "and nothing the form doesn't show: no other parent value, no CRM field name or id, no other field");
    equal("dependentChoices" in (await publicForm(formId)).config, false, "a form whose questions aren't dropdowns is given nothing");
    equal(await formError({ "lead.university": "Jain", "lead.course": "MBA" }, pickFormId), { "q-course": "“MBA” isn't a choice for Course when University is “Jain”." }, "a wrong pair sent past the browser is still refused by the server, by the question");
    equal(await formError({ "lead.university": "Manipal", "lead.course": "Partner course" }, pickFormId), { "q-course": "Choose one of the options." }, "and so is a choice the form doesn't offer");
    equal(await count(`"FormSubmission" where "tenantId" = $1 and "formId" = $2`, [tenantId, pickFormId]), 0, "nothing was written for either");
    equal(await formError({ "lead.email": "picker@smoke.invalid", "lead.university": "Manipal", "lead.course": "BCA" }, pickFormId), null, "a pair that fits goes through");
    const pickLead = (await q(`select id from "Lead" where "tenantId" = $1 and email = 'picker@smoke.invalid'`, [tenantId])).rows[0];
    equal(await custom(pickLead.id), { university: "Manipal", course: "BCA" }, "and is saved to the lead");

    // ---- a dependent choice sent without its parent's answer (owner, 26 Dec 2026)
    const chooseFirst = (choice: string) => ({ "q-course": `Choose Which university? first: “${choice}” is only offered for some of its choices.` });
    const written = async (form: string) => [await count(`"FormSubmission" where "tenantId" = $1 and "formId" = $2`, [tenantId, form]), await count(`"Lead" where "tenantId" = $1`, [tenantId]), await count(`"CustomFieldValue" where "tenantId" = $1`, [tenantId])];
    const beforeAlone = await written(pickFormId);
    equal(await formError({ "lead.email": "alone@smoke.invalid", "lead.course": "MCA" }, pickFormId), chooseFirst("MCA"), "a public form sent with a dependent choice and no answer for its parent is refused beside the child question");
    equal(await formError({ "lead.email": "alone@smoke.invalid", "lead.university": "", "lead.course": "BCA" }, pickFormId), chooseFirst("BCA"), "an empty parent answer is no answer");
    equal(await written(pickFormId), beforeAlone, "and nothing is written: no submission, no lead, no value");
    equal(await formError({ "lead.email": "undecided@smoke.invalid", "lead.course": "Counselling call" }, pickFormId), null, "a choice that is always offered goes through without its parent");
    const leadByEmail = async (email: string) => (await q(`select id from "Lead" where "tenantId" = $1 and email = $2 and "deletedAt" is null order by "createdAt" desc limit 1`, [tenantId, email])).rows[0]?.id as string;
    equal(await custom(await leadByEmail("undecided@smoke.invalid")), { course: "Counselling call" }, "and is saved");
    // A form that doesn't ask the parent at all, and one that hides it by a condition: judged as before.
    const formOf = async (name: string, questions: unknown[], extra: { duplicateAction?: string; config?: Record<string, unknown> } = {}) => {
      const id = randomUUID();
      await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, "isActive", "spamProtection", "duplicateAction", config, "updatedAt") values ($1, $2, $3, $4, $5, true, false, $6, $7, now())`, [id, tenantId, objectIds[tenantId].lead, name, JSON.stringify(questions), extra.duplicateAction ?? "CREATE", JSON.stringify(extra.config ?? {})]);
      return id;
    };
    const nameAndEmail = [{ id: "q-name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "q-email", type: "EMAIL", label: "Email", mapping: "lead.email" }];
    const universityQuestion = { id: "q-university", type: "SELECT", label: "Which university?", mapping: "lead.university", options: ["Manipal", "Jain"] };
    const courseQuestion = { id: "q-course", type: "SELECT", label: "Which course?", mapping: "lead.course", options: ["MBA", "BCA", "MCA", "Counselling call"] };
    const courseOnlyFormId = await formOf("Rules smoke form: course only", [...nameAndEmail, courseQuestion]);
    equal(await formError({ "lead.email": "courseonly@smoke.invalid", "lead.course": "MCA" }, courseOnlyFormId), null, "a form without the parent's question takes the choice, as before");
    equal(await custom(await leadByEmail("courseonly@smoke.invalid")), { course: "MCA" }, "and saves it");
    const hiddenParentFormId = await formOf("Rules smoke form: parent behind a condition", [
      ...nameAndEmail,
      { id: "q-kind", type: "SELECT", label: "What are you looking for?", options: ["A degree", "Advice"] },
      { ...universityQuestion, logic: { action: "SHOW", fieldId: "q-kind", operator: "equals", value: "A degree" } },
      courseQuestion,
    ]);
    equal(await formError({ "lead.email": "advice@smoke.invalid", "q-kind": "Advice", "lead.course": "MCA" }, hiddenParentFormId), null, "a parent question hidden by a condition is not asked for");
    equal(await formError({ "lead.email": "degree@smoke.invalid", "q-kind": "A degree", "lead.course": "MCA" }, hiddenParentFormId), chooseFirst("MCA"), "the same form with the parent question shown asks for it");
    equal(await count(`"Lead" where "tenantId" = $1 and email = 'degree@smoke.invalid'`, [tenantId]), 0, "and writes nothing for that one");
    // A form that updates the lead it recognises: the parent alone is accepted and the stored child is kept.
    const updateFormId = await formOf("Rules smoke form: updates the lead", [...nameAndEmail, universityQuestion, courseQuestion], { duplicateAction: "UPDATE" });
    equal([await formError({ "lead.email": "picker@smoke.invalid", "lead.university": "Jain" }, updateFormId), (await custom(pickLead.id)).university], [null, "Manipal"], "a form that updates an existing lead leaves a field that is filled in, as the capture rules say at first");
    await q(`insert into "CaptureSetting" ("tenantId", settings) values ($1, $2)`, [tenantId, JSON.stringify({ lead: { rules: { "custom:university": "OVERWRITE", "custom:course": "OVERWRITE" } } })]);
    equal(await formError({ "lead.email": "picker@smoke.invalid", "lead.university": "Jain" }, updateFormId), null, "with the rule Overwrite the parent alone is still accepted");
    equal([await custom(pickLead.id), await count(`"Lead" where "tenantId" = $1 and email = 'picker@smoke.invalid'`, [tenantId])], [{ university: "Jain", course: "BCA" }, 1], "the lead's parent is changed and its stored child is left as it was");
    equal(await formError({ "lead.email": "picker@smoke.invalid", "lead.course": "MBA" }, updateFormId), chooseFirst("MBA"), "the child alone on that form is refused: the parent's question is there to answer");
    equal((await custom(pickLead.id)).course, "BCA", "and the lead keeps its choice");

    // ---- the same form filled in inside the CRM (the Forms panel, POST /api/form-fills)
    const panelFormId = await formOf("Rules smoke form: in the CRM", [...nameAndEmail, universityQuestion, courseQuestion], { config: { placements: ["LEAD_CREATE"] } });
    const offered = await runWithTenantContext({ tenantId, userId: counsellor.id, roleId: null }, () => listAvailableFormsForPlacement(counsellor, "LEAD_CREATE"));
    equal(offered.map((form: any) => form.id), [panelFormId], "the Forms panel offers the form placed there");
    // The panel reads the form as the public page does (GET /api/public/forms/<id>), whoever is signed in.
    const inCrm = await publicForm(panelFormId);
    equal(inCrm.config.dependentChoices, { "q-course": { parentFieldIds: ["q-university"], parentValues: ["Manipal", "Jain"], optionParents: { MBA: ["Manipal"], BCA: ["Manipal"], MCA: ["Jain"] } } }, "the form filled in inside the CRM is given the same data to filter its choices");
    const givenInCrm = JSON.stringify(inCrm);
    check(!givenInCrm.includes("Amity") && !givenInCrm.includes('"University"') && !givenInCrm.includes('"Course"') && !givenInCrm.includes(course) && !givenInCrm.includes(university), "which holds only what that form shows: no other parent value, no CRM field name or id");
    const fill = async (user: any, answers: Record<string, unknown>, form = panelFormId) => {
      const error: any = await runWithTenantContext({ tenantId, userId: user.id, roleId: null }, () => submitContextualFormForUser(user, { formId: form, placement: "LEAD_CREATE", context: {}, answers: { "lead.name": "Filled in the CRM", ...answers } })).then(() => null, (caught) => caught);
      if (error && !(error instanceof FormValidationError)) throw error;
      return error?.fieldErrors ?? null;
    };
    const beforeFill = await written(panelFormId);
    equal(await fill(admin, { "lead.email": "incrm@smoke.invalid", "lead.course": "MCA" }), chooseFirst("MCA"), "a form filled in inside the CRM with a dependent choice and no parent answer is refused the same way");
    equal(await fill(admin, { "lead.email": "incrm@smoke.invalid", "lead.university": "Manipal", "lead.course": "MCA" }), { "q-course": "“MCA” isn't a choice for Course when University is “Manipal”." }, "and a wrong pair as before");
    equal(await written(panelFormId), beforeFill, "nothing is written for either");
    equal(await fill(admin, { "lead.email": "incrm@smoke.invalid", "lead.course": "Counselling call" }), null, "a choice that is always offered goes through there too");
    equal(await fill(admin, { "lead.email": "incrm2@smoke.invalid", "lead.university": "Jain", "lead.course": "MCA" }), null, "and so does a pair that fits");
    equal([await custom(await leadByEmail("incrm@smoke.invalid")), await custom(await leadByEmail("incrm2@smoke.invalid"))], [{ course: "Counselling call" }, { university: "Jain", course: "MCA" }], "both are saved to their leads");

    // ---- a compulsory dependent question with nothing to choose for the parent's answer (owner, 26 Dec 2026)
    // This form lists all three universities and only the courses BCA and MCA: Amity has no course to choose.
    const everyUniversity = { ...universityQuestion, options: ["Manipal", "Amity", "Jain"] };
    const compulsoryCourse = { ...courseQuestion, options: ["BCA", "MCA"], required: true };
    const strictFormId = await formOf("Rules smoke form: a compulsory course", [...nameAndEmail, everyUniversity, compulsoryCourse], { config: { placements: ["LEAD_CREATE"] } });
    const strict = await publicForm(strictFormId);
    equal(strict.config.dependentChoices, { "q-course": { parentFieldIds: ["q-university"], parentValues: ["Manipal", "Amity", "Jain"], optionParents: { BCA: ["Manipal"], MCA: ["Jain"] } } }, "the form with a compulsory course is given its choices by university");
    equal(formQuestionsNotNeeded(strict.config, strict.config.dependentChoices, { "q-university": "Amity" }), { "q-course": "Not needed: there are no choices for “Amity”." }, "from that the browser works out that the course isn't needed for Amity, with the line to show");
    equal([formQuestionsNotNeeded(strict.config, strict.config.dependentChoices, { "q-university": "Manipal" }), formQuestionsNotNeeded(strict.config, strict.config.dependentChoices, {})], [{}, {}], "and that it is needed for a university with courses, and before a university is chosen");
    const required = { "q-course": "Choose Which course?." };
    const beforeStrict = await written(strictFormId);
    equal(await formError({ "lead.email": "manipal.nocourse@smoke.invalid", "lead.university": "Manipal" }, strictFormId), required, "a public form sent without the compulsory course for a university that has courses is refused as required");
    equal(await formError({ "lead.email": "nothing@smoke.invalid" }, strictFormId), required, "and so is one sent without a university: the course stays compulsory until there is nothing to choose");
    equal(await formError({ "lead.email": "amity.bca@smoke.invalid", "lead.university": "Amity", "lead.course": "BCA" }, strictFormId), { "q-course": "“BCA” isn't a choice for Course when University is “Amity”." }, "a course sent for Amity anyway is still refused as a pair that doesn't fit");
    equal(await written(strictFormId), beforeStrict, "nothing is written for the three");
    equal(await formError({ "lead.email": "amity.public@smoke.invalid", "lead.university": "Amity" }, strictFormId), null, "a public form sent with Amity and no course is accepted: the course has no choice to offer");
    equal(await custom(await leadByEmail("amity.public@smoke.invalid")), { university: "Amity" }, "and saved without a course");
    equal(await fill(admin, { "lead.email": "jain.incrm@smoke.invalid", "lead.university": "Jain" }, strictFormId), required, "the same form filled in inside the CRM: compulsory for a university that has courses");
    equal(await fill(admin, { "lead.email": "amity.incrm@smoke.invalid", "lead.university": "Amity" }, strictFormId), null, "and accepted without a course for Amity");
    equal([await custom(await leadByEmail("amity.incrm@smoke.invalid")), await count(`"Lead" where "tenantId" = $1 and email = 'jain.incrm@smoke.invalid'`, [tenantId])], [{ university: "Amity" }, 0], "saved without a course; the refused one left no lead");
    // What the form builder shows on the course question's settings: worked out from the field list it loads.
    const builderFields = (await listFields(admin, "LEAD")).map((row: any) => ({ key: row.key, label: row.label, type: row.fieldType ?? row.type, options: row.options, dependsOn: row.dependsOn }));
    const builderWarning = (questions: any[]) => formNoChoicesWarning(formParentValuesWithoutChoices(questions.find((question) => question.id === "q-course"), formDependentChoices(questions, { lead: builderFields })["q-course"]));
    equal(builderWarning([...nameAndEmail, everyUniversity, compulsoryCourse]), "Applicants who choose “Amity” won't be asked this question: none of its choices belongs to that answer.", "the form builder warns that Amity leaves nothing to choose");
    equal([builderWarning([...nameAndEmail, universityQuestion, compulsoryCourse]), builderWarning([...nameAndEmail, everyUniversity, courseQuestion])], [null, null], "and doesn't warn when the form lists no such answer, or the question has a choice that is always offered");

    // ---- options reworded or removed, a type changed, a field deleted
    const tiesNow = async () => ((await listFields(admin, "LEAD")).find((row: any) => row.key === "course") as any)?.dependsOn?.optionParents;
    await updateField(admin, university, { options: ["Manipal University", "Amity", "Jain"] });
    equal(await tiesNow(), { MBA: ["Manipal University", "Amity"], BCA: ["Manipal University"], MCA: ["Jain"] }, "a reworded parent option is reworded in the child's ties");
    await updateField(admin, university, { options: ["Manipal University", "Jain"] });
    equal(await tiesNow(), { MBA: ["Manipal University", "Amity"], BCA: ["Manipal University"], MCA: ["Jain"] }, "a removed parent option stays tied: nothing becomes available more widely");
    await updateField(admin, course, { options: ["MBA", "BCA (Hons)", "MCA", "Counselling call"] });
    equal(await tiesNow(), { MBA: ["Manipal University", "Amity"], "BCA (Hons)": ["Manipal University"], MCA: ["Jain"] }, "a reworded child option keeps its ties");
    await updateField(admin, course, { options: ["MBA", "MCA", "Counselling call"] });
    equal(await tiesNow(), { MBA: ["Manipal University", "Amity"], MCA: ["Jain"] }, "a removed child option takes its ties with it");
    equal(((await updateLead(admin, asha.id, { name: "Asha R" })) as any).customFields.course, "BCA", "a record holding a removed option keeps it and still saves");
    await updateField(admin, roll, { type: "NUMBER" });
    equal(await count(`"FieldValidationRule" where "tenantId" = $1 and "fieldDefinitionId" = $2`, [tenantId, roll]), 0, "rules a new type can't carry are dropped");
    await deleteField(admin, marks);
    await deleteField(admin, university);
    equal([await ruleRows(), await tiesNow()], [[2, 1], undefined], "a deleted field takes its rules, and the dependencies on it, with it");
    check(((await updateLead(admin, asha.id, { customFields: { course: "MBA" } })) as any).customFields.course === "MBA", "after that the child is an ordinary dropdown again");

    // ---- another workspace
    equal([await listFields(stranger, "LEAD"), await ruleRows(otherTenantId)], [[], [0, 0]], "another workspace has none of these fields or rules");
    await createField(stranger, { objectType: "LEAD", key: "roll", label: "Roll number", type: "TEXT" });
    check(((await createLead(stranger, { name: "Elsewhere", customFields: { roll: "x" } })) as any).customFields.roll === "x", "and is held to none of them");

    console.log(`field-rules-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
