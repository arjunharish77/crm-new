/**
 * Local-only real-database check of a form filled in on a record's page (the Forms panel, 26 Dec 2026):
 *   - the fault it fixes: an answer for a custom field sent beside the standard fields, as the panel did, is
 *     not stored and the edit answers as if all was well (a lead and an opportunity);
 *   - what the panel sends now (lib/forms/record-answers.ts) saves a custom text field, a dropdown, a
 *     dependent pair, a date, a tick box and a multi-select on a lead, an opportunity and an activity, with one audit line per record;
 *   - the form opens with the record's own values; a field hidden from the person is left out, and saving the
 *     form doesn't wipe it; a read-only field is shown and not changed; an untouched answer is not sent;
 *   - the record's own rules judge the answers: a value that breaks a field rule, and a choice that doesn't fit
 *     the record's stored parent, are refused beside the question and nothing of that record is saved;
 *     a parent changed alone takes the choice that no longer fits with it, as the one-field edit does;
 *   - a parent hidden from the person filters nothing and refuses nothing, as in the edit window;
 *   - an answer that wasn't stored is told (a field deleted meanwhile), never reported as saved;
 *   - a kept draft is laid over the record as it is now;
 *   - after the review: a colleague's newer value isn't written back after a partly failed save or by a kept
 *     draft (which says what it left out); a question about the new opportunity that is shown by an answer about the
 *     lead is judged with the lead's own value, as the person sees it, and a forged answer about the lead changes nothing;
 *     a compulsory question about a record the form doesn't make here doesn't stop the save;
 *   - own-records access and another workspace: nothing is changed;
 *   - Create opportunity opened from a lead: the lead is updated and the opportunity is made;
 *   - the setting "Also create the opportunity" on a lead's page: the same in one save, once per save, nothing extra when
 *     nothing about an opportunity is answered, not twice after a refusal, and not for a person who can't add one.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/form-on-record-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { fieldPermissionMap } from "../src/lib/field-permission-map";
import { checkFormValues, formVisibility } from "../src/lib/forms/form-schema";
import { describeFailure, formLinkedModules, formOnRecord, sendRecordPlan, withAnswer, type FormPlacement, type FormRecordContext, type LinkedRecord, type LinkedRecords, type RecordEdit, type RecordModule, type AlsoCreate } from "../src/lib/forms/record-answers";
import { createActivityForTenant, updateActivityForTenant } from "../src/lib/repositories/activities-postgres";
import { getPublicForm } from "../src/lib/repositories/forms-postgres";
import * as leadsRepo from "../src/lib/repositories/leads-postgres";
import * as opportunitiesRepo from "../src/lib/repositories/opportunities-postgres";
import * as admins from "../src/lib/server/admin-modules";
import { submitContextualFormForUser } from "../src/lib/server/form-fills";
import { serverError } from "../src/lib/server/http";
import { withPublicFormContext } from "../src/lib/server/public-form-context";

// Each call as a request makes it: inside the person's workspace (what workspace isolation checks).
const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const createField = asRequest(admins.createCustomFieldForTenant);
const createLead = asRequest(leadsRepo.createLeadForTenant);
const updateLead = asRequest(leadsRepo.updateLeadForTenant);
const createOpportunity = asRequest(opportunitiesRepo.createOpportunityForTenant);
const updateOpportunity = asRequest(opportunitiesRepo.updateOpportunityForTenant);
const getLead = asRequest(leadsRepo.getLeadForTenant);
const getOpportunity = asRequest(opportunitiesRepo.getOpportunityForTenant);
const listFields = asRequest(admins.listCustomFieldsForTenant);
const deleteField = asRequest(admins.deleteCustomFieldForTenant);
const createActivity = asRequest(createActivityForTenant);
const updateActivity = asRequest(updateActivityForTenant);
const fillForm = asRequest(submitContextualFormForUser);
// What the browser gets: the answer as JSON.
const asJson = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null));

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId] = tenants;
  try {
    const objectIds: Record<string, Record<string, string>> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Form on a record smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { opportunityEnabled: true, formBuilderEnabled: true, generalSettings: { timezone: "Asia/Kolkata" } }]);
      objectIds[id] = {};
      for (const name of ["lead", "opportunity", "activity"]) {
        objectIds[id][name] = randomUUID();
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectIds[id][name], id, name]);
      }
    }
    const person = async (tenant: string, permissions: Record<string, unknown>, admin = false) => {
      const roleId = randomUUID(); const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `Smoke ${id.slice(0, 6)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke person', 'x', $4, now())`, [id, tenant, `onrecord.${id.slice(0, 8)}@smoke.invalid`, roleId]);
      return { id, tenantId: tenant, isTenantAdmin: admin, role: { permissions } } as any;
    };
    const admin = await person(tenantId, { recordAccess: "ALL" }, true);
    const typeId = randomUUID(); const stageId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "isActive", "updatedAt") values ($1, $2, $3, 'Admission', true, now())`, [typeId, tenantId, objectIds[tenantId].opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 0, now())`, [stageId, tenantId, typeId]);
    const field = async (input: Record<string, unknown>) => (await createField(admin, input)).id as string;
    const university = await field({ objectType: "LEAD", key: "university", label: "University", type: "DROPDOWN", options: ["Manipal", "Amity", "Jain"], order: 1 });
    await field({ objectType: "LEAD", key: "course", label: "Course", type: "DROPDOWN", options: ["MBA", "BCA", "MCA", "Counselling call"], order: 2, dependsOn: { parentId: university, optionParents: { MBA: ["Manipal", "Amity"], BCA: ["Manipal"], MCA: ["Jain"] } } });
    await field({ objectType: "LEAD", key: "city", label: "City", type: "TEXT", order: 3 });
    await field({ objectType: "LEAD", key: "roll", label: "Roll number", type: "TEXT", order: 4, rules: { minLength: 4, format: "DIGITS" } });
    await field({ objectType: "LEAD", key: "visit", label: "Campus visit", type: "DATE", order: 5 });
    await field({ objectType: "LEAD", key: "hostel", label: "Hostel", type: "BOOLEAN", order: 6 });
    await field({ objectType: "LEAD", key: "interests", label: "Interests", type: "MULTI_SELECT", options: ["Sports", "Music", "Art"], order: 7 });
    const short = await field({ objectType: "LEAD", key: "short", label: "Short lived", type: "TEXT", order: 8 });
    const campus = await field({ objectType: "OPPORTUNITY", key: "campus", label: "Campus", type: "DROPDOWN", options: ["North", "South"], order: 1 });
    await field({ objectType: "OPPORTUNITY", key: "block", label: "Block", type: "DROPDOWN", options: ["A", "B", "Any"], order: 2, dependsOn: { parentId: campus, optionParents: { A: ["North"], B: ["South"] } } });
    await field({ objectType: "OPPORTUNITY", key: "remark", label: "Remark", type: "TEXT", order: 3, rules: { maxLength: 10 } });
    await field({ objectType: "ACTIVITY", key: "call_note", label: "Call note", type: "TEXT", order: 1 });

    // ---- the fault, as the panel sent it until 26 Dec 2026: every answer at the top level
    const before: any = await createLead(admin, { name: "Fault", email: "fault@smoke.invalid" });
    const faulty: any = await updateLead(admin, before.id, { company: "Acme", university: "Jain" });
    equal([faulty.company, faulty.customFields], ["Acme", {}], "a lead's edit given a custom answer beside the standard ones answers normally and stores only the standard one");
    const deal: any = await createOpportunity(admin, { title: "Fault", leadId: before.id, opportunityTypeId: typeId, stageId });
    const faultyDeal: any = await updateOpportunity(admin, deal.id, { title: "Changed", campus: "North" });
    equal([faultyDeal.title, faultyDeal.customFields], ["Changed", {}], "and so does an opportunity's");

    // ---- the panel on a record: what it loads, what the person types, what it sends
    const question = (key: string, label: string, type: string, extra: Record<string, unknown> = {}) => ({ id: `q-${key.split(".")[1]}`, label, type, mapping: key, sourceModule: key.split(".")[0], ...extra });
    const nameQ = question("lead.name", "Name", "TEXT", { required: true });
    const companyQ = question("lead.company", "Company", "TEXT");
    const universityQ = question("lead.university", "Which university?", "SELECT", { options: ["Manipal", "Amity", "Jain"] });
    const courseQ = question("lead.course", "Which course?", "SELECT", { options: ["MBA", "BCA", "MCA", "Counselling call"] });
    const cityQ = question("lead.city", "Your city", "TEXT");
    const rollQ = question("lead.roll", "Your roll number", "TEXT");
    const visitQ = question("lead.visit", "When will you visit?", "DATE");
    const hostelQ = question("lead.hostel", "Need a hostel?", "CHECKBOX");
    const interestsQ = question("lead.interests", "Interests", "MULTI_SELECT", { options: ["Sports", "Music"] });
    const shortQ = question("lead.short", "Short lived", "TEXT");
    const titleQ = question("opportunity.title", "Title", "TEXT");
    const amountQ = question("opportunity.amount", "Amount", "NUMBER");
    const campusQ = question("opportunity.campus", "Which campus?", "SELECT", { options: ["North", "South"] });
    const blockQ = question("opportunity.block", "Which block?", "SELECT", { options: ["A", "B", "Any"] });
    const remarkQ = question("opportunity.remark", "Remark", "TEXT");
    const formOf = async (questions: unknown[], placements: string[]) => {
      const id = randomUUID();
      await q(`insert into "Form" (id, "tenantId", "objectId", name, fields, "isActive", "spamProtection", "duplicateAction", config, "updatedAt") values ($1, $2, $3, 'On a record', $4, true, false, 'CREATE', $5, now())`, [id, tenantId, objectIds[tenantId].lead, JSON.stringify(questions), JSON.stringify({ placements })]);
      return id;
    };
    const readers: Record<string, (user: any, id: string) => Promise<any>> = { lead: getLead, opportunity: getOpportunity };
    const PERMISSIONS = { lead: "leads", opportunity: "opportunities", activity: "activities" } as const;
    const load = async (user: any, module: RecordModule, id: string, row?: any): Promise<LinkedRecord | null> => {
      const values = asJson(row ?? (await readers[module](user, id)));
      if (!values) return null;
      return { id, values, fields: asJson(await listFields(user, module.toUpperCase())) as any, access: fieldPermissionMap(user, PERMISSIONS[module], module === "opportunity" ? values.opportunityTypeId : null) };
    };
    // Opens the form as the panel does (the form's public read, the records and fields of this person).
    const open = async (user: any, formId: string, placement: FormPlacement, context: FormRecordContext, row?: any, alsoCreate?: AlsoCreate) => {
      const config = asJson(((await withPublicFormContext(formId, () => getPublicForm(formId))) as any).config);
      const layout = { fields: config.fields, tabs: config.tabs, sections: config.sections };
      const ids = { lead: context.leadId, opportunity: context.opportunityId, activity: context.activityId };
      const records: LinkedRecords = {};
      for (const name of formLinkedModules(layout.fields, placement, context)) records[name] = await load(user, name, ids[name]!, name === "activity" ? row : undefined);
      const form = formOnRecord({ layout, placement, context, records, alsoCreate });
      const shownFor = (values: Record<string, unknown>) => formVisibility(layout, values).fieldIds;
      // A refusal as the browser sees it: the route's answer.
      const throughRoute = async (run: () => Promise<unknown>) => {
        try {
          const answer = await run();
          if (!answer) throw Object.assign(new Error("Not found"), { status: 404 });
          return asJson(answer);
        } catch (error: any) {
          if (error.status) throw error;
          const response = serverError("Failed", error);
          const body = await response.json();
          throw Object.assign(new Error(body.message), { status: response.status, body });
        }
      };
      const edit = (item: RecordEdit) => throughRoute(() => (item.module === "lead" ? updateLead : item.module === "opportunity" ? updateOpportunity : updateActivity)(user, item.id, asJson(item.body)));
      return {
        form, start: form.opening(), records, layout, shownFor,
        /** Types the answers, one after another, and presses Save. */
        async save(answers: Record<string, unknown>, options: { forced?: boolean } = {}) {
          let values: Record<string, unknown> = form.opening();
          for (const [id, value] of Object.entries(answers)) values = options.forced ? { ...values, [id]: value } : form.settle({ ...values, [id]: value }).values;
          const shown = shownFor(values);
          const plan = form.plan(values, shown, checkFormValues(layout, values, { notNeeded: new Set([...form.locked, ...Object.keys(form.notNeeded(values, shown))]) }));
          if (Object.keys(plan.errors).length) return { errors: plan.errors, save: null, plan, values };
          const save = await sendRecordPlan(plan, { edit, fill: (given) => throughRoute(() => fillForm(user, { formId, placement, context: context as any, answers: asJson(given) })) as any });
          return { errors: save.failure ? describeFailure(save).fieldErrors : {}, save, plan, values };
        },
        edit,
      };
    };
    const custom = async (leadId: string) => ((await getLead(admin, leadId)) as any).customFields;
    const lastAudit = async (id: string) => (await q(`select "userId", to_jsonb(a) as line from "AuditLog" a where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE' order by "createdAt" desc limit 1`, [tenantId, id])).rows[0]?.line;
    const audits = async (id: string) => Number((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE'`, [tenantId, id])).rows[0].n);
    const webhooks = async () => Number((await q(`select count(*)::int as n from "WebhookOutbox" where "tenantId" = $1`, [tenantId])).rows[0].n);

    // ---- a lead's page
    const leadForm = await formOf([nameQ, companyQ, universityQ, courseQ, cityQ, rollQ, visitQ, hostelQ, interestsQ], ["LEAD_DETAIL"]);
    const asha: any = await createLead(admin, { name: "Asha", email: "asha@smoke.invalid", customFields: { city: "Pune" } });
    const onLead = await open(admin, leadForm, "LEAD_DETAIL", { leadId: asha.id });
    equal(onLead.start, { "q-name": "Asha", "q-city": "Pune" }, "the form opens with the lead's own values, custom fields included");
    const first = await onLead.save({ "q-company": "Acme", "q-university": "Manipal", "q-course": "BCA", "q-city": "Delhi", "q-roll": "123456", "q-visit": "2027-01-31", "q-hostel": true, "q-interests": ["Music"] });
    equal([first.errors, first.save?.notSaved, first.save?.done.length], [{}, [], 1], "saving the form on a lead sends one edit and leaves nothing out");
    const saved = { university: "Manipal", course: "BCA", city: "Delhi", roll: "123456", visit: "2027-01-30T18:30:00.000Z", hostel: true, interests: ["Music"] };
    equal([await custom(asha.id), ((await getLead(admin, asha.id)) as any).company], [saved, "Acme"], "a text, a dropdown, a dependent pair, a date, a tick box and a multi-select are on the lead, with the standard field");
    const line: any = await lastAudit(asha.id);
    const changes = JSON.stringify(line);
    equal([await audits(asha.id), line.userId], [1, admin.id], "in one audit line, by the person");
    for (const key of ["customFields.city", "customFields.university", "customFields.course", "customFields.roll"]) equal(changes.includes(key), true, `the audit line shows ${key}`);
    equal((await open(admin, leadForm, "LEAD_DETAIL", { leadId: asha.id })).start, { "q-name": "Asha", "q-company": "Acme", "q-university": "Manipal", "q-course": "BCA", "q-city": "Delhi", "q-roll": "123456", "q-visit": "2027-01-31", "q-hostel": true, "q-interests": ["Music"] }, "opened again it shows what was saved, each in the shape of its box");

    // ---- only what changed is sent
    const stale = await open(admin, leadForm, "LEAD_DETAIL", { leadId: asha.id });
    await updateLead(admin, asha.id, { company: "Changed by a colleague", customFields: { city: "Goa" } });
    equal((await stale.save({ "q-hostel": false })).plan.edits.map((item) => item.body), [{ customFields: { hostel: false } }], "an untouched answer isn't sent");
    equal([(await custom(asha.id)).city, ((await getLead(admin, asha.id)) as any).company], ["Goa", "Changed by a colleague"], "so a colleague's newer values stay");
    const quietBefore = [await audits(asha.id), await webhooks()];
    const nothing = await (await open(admin, leadForm, "LEAD_DETAIL", { leadId: asha.id })).save({});
    equal([nothing.plan.edits, nothing.plan.fill, nothing.save?.savedSomething, await audits(asha.id), await webhooks()], [[], null, false, ...quietBefore], "saving without a change sends nothing and claims nothing");

    // ---- the record's own rules
    const strict = await open(admin, leadForm, "LEAD_DETAIL", { leadId: asha.id });
    const held = async () => [await custom(asha.id), ((await getLead(admin, asha.id)) as any).company, await audits(asha.id)];
    const untouched = await held();
    equal((await strict.save({ "q-roll": "12", "q-company": "Not kept" })).errors, { "q-roll": "Your roll number must be at least 4 characters." }, "a value that breaks a rule is refused beside its question, in the form's words");
    equal(await held(), untouched, "and nothing of that submission is saved");
    // The same past the browser's own check: the server refuses the whole edit, by field.
    const pushed: any = await strict.edit({ module: "lead", id: asha.id, body: { company: "Not kept", customFields: { roll: "12", city: "Not kept" } }, sent: [] }).then(() => null, (error) => error);
    equal([pushed.status, pushed.body.fieldErrors, await held()], [400, { roll: "Roll number must be at least 4 characters." }, untouched], "the server refuses it too, and keeps nothing");
    const tight = await sendRecordPlan({ errors: {}, fill: null, notSaved: [], edits: [{ module: "lead", id: asha.id, body: { customFields: { roll: "12" } }, sent: [{ fieldId: "q-roll", label: "Your roll number", key: "roll", custom: true, value: "12", was: "123456" }] }] }, { edit: strict.edit, fill: async () => undefined });
    equal(describeFailure(tight).fieldErrors, { "q-roll": "Roll number must be at least 4 characters." }, "and its message lands beside the question");

    // ---- dependent dropdowns against the stored parent
    const courseForm = await formOf([courseQ, cityQ], ["LEAD_DETAIL"]);
    const onlyCourse = await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id });
    const offeredTo = (opened: typeof onlyCourse, values: Record<string, unknown> = opened.start) => opened.form.offered("q-course", values, new Set(["q-course", "q-city", "q-university"]))?.options.map((option) => option.value) ?? "every choice";
    equal(offeredTo(onlyCourse), ["MBA", "BCA", "Counselling call"], "a form that asks the course only offers the choices of the lead's stored university");
    equal((await onlyCourse.save({ "q-course": "MCA", "q-city": "Not kept" }, { forced: true })).errors, { "q-course": "“MCA” isn't a choice for Which course? when University is “Manipal”." }, "a course that doesn't fit the stored university is refused beside its question");
    equal(await held(), untouched, "with nothing saved");
    const wrongPair: any = await onlyCourse.edit({ module: "lead", id: asha.id, body: { customFields: { course: "MCA" } }, sent: [] }).then(() => null, (error) => error);
    equal([wrongPair.status, wrongPair.body.fieldErrors], [400, { course: "“MCA” isn't a choice for Course when University is “Manipal”." }], "as the lead's own edit does");
    for (const choice of offeredTo(onlyCourse)) equal((await (await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id })).save({ "q-course": choice })).errors, {}, `every choice offered is accepted: ${choice}`);
    await updateLead(admin, asha.id, { customFields: { course: "BCA" } });
    const universityForm = await formOf([universityQ], ["LEAD_DETAIL"]);
    equal((await (await open(admin, universityForm, "LEAD_DETAIL", { leadId: asha.id })).save({ "q-university": "Jain" })).plan.edits[0].body, { customFields: { university: "Jain", course: null } }, "a form that asks the university only sends the pair");
    equal([(await custom(asha.id)).university, (await custom(asha.id)).course], ["Jain", undefined], "so the course that no longer fits goes with it, as the one-field edit does");
    equal(offeredTo(await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id })), ["MCA", "Counselling call"], "and the course form follows the new university");

    // ---- a kept draft over the lead as it is now
    const drafting = await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id });
    const draft = drafting.form.draftOf({ ...drafting.start, "q-course": "MCA", "q-city": "Drafted" });
    await updateLead(admin, asha.id, { customFields: { university: "Manipal", course: "MBA" } });
    equal((await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id })).form.withDraft(draft).values, { "q-course": "MBA", "q-city": "Drafted" }, "a drafted course that doesn't fit the lead's university any more goes back to the lead's own; the rest of the draft stays");

    // ---- hidden and read-only fields
    const limited = await person(tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { city: "hidden", roll: "readonly", university: "hidden" } } });
    await updateLead(admin, asha.id, { customFields: { university: "Jain", course: "MCA", city: "Secret city", roll: "999999" } });
    const limitedOn = await open(limited, leadForm, "LEAD_DETAIL", { leadId: asha.id });
    equal([limitedOn.start["q-city"], limitedOn.start["q-university"], limitedOn.start["q-roll"]], [undefined, undefined, "999999"], "a hidden field is left out of what the form opens with; a read-only one is shown");
    equal([...limitedOn.form.locked].sort(), ["q-city", "q-roll", "q-university"], "none of them can be changed there");
    const bodies = await limitedOn.save({ "q-company": "By the counsellor", "q-city": "Overwritten", "q-roll": "1111", "q-university": "Amity" });
    equal(bodies.plan.edits.map((item) => item.body), [{ company: "By the counsellor" }], "and none is sent back, not even empty");
    const afterLimited = await custom(asha.id);
    equal([afterLimited.city, afterLimited.roll, afterLimited.university, afterLimited.course], ["Secret city", "999999", "Jain", "MCA"], "saving the form wipes and changes none of them");
    equal(offeredTo(limitedOn), "every choice", "with the university hidden from the person every course is on offer, as in the edit window");
    equal([(await limitedOn.save({ "q-course": "BCA" })).errors, (await custom(asha.id)).course], [{}, "BCA"], "and the server doesn't judge that pair either");
    // Permissions changed after the form was opened: the server leaves the answer out, and that is told.
    const early = await open(admin, courseForm, "LEAD_DETAIL", { leadId: asha.id });
    const late = await sendRecordPlan(early.form.plan({ ...early.start, "q-city": "Sneaked in" }, new Set(["q-course", "q-city"]), { values: { "q-city": "Sneaked in" }, fieldErrors: {} }), { edit: limitedOn.edit, fill: async () => undefined });
    equal([late.notSaved.map((item) => item.label), late.savedSomething, (await custom(asha.id)).city], [["Your city"], false, "Secret city"], "an answer the server left out is named, not reported as saved");

    // ---- a field deleted: before the form is opened, and while it is open
    const shortForm = await formOf([shortQ, cityQ], ["LEAD_DETAIL"]);
    const whileOpen = await open(admin, shortForm, "LEAD_DETAIL", { leadId: asha.id });
    await deleteField(admin, short);
    const partly = await whileOpen.save({ "q-short": "gone", "q-city": "Kept" });
    equal([partly.save?.savedSomething, partly.save?.notSaved.map((item) => item.label), (await custom(asha.id)).city], [true, ["Short lived"], "Kept"], "a field deleted while the form was open: the rest is saved and the panel names the one that isn't");
    const afterwards = await open(admin, shortForm, "LEAD_DETAIL", { leadId: asha.id });
    equal((await afterwards.save({ "q-short": "gone" })).save?.notSaved.map((item) => item.reason), ["Not saved: the field this question was connected to no longer exists."], "opened afterwards it says so by the question, and nothing is sent");

    // ---- an opportunity's page, with questions about its lead too
    const dealForm = await formOf([titleQ, amountQ, campusQ, blockQ, remarkQ, cityQ], ["OPPORTUNITY_DETAIL"]);
    const admission: any = await createOpportunity(admin, { title: "Admission", leadId: asha.id, opportunityTypeId: typeId, stageId, amount: 5000, customFields: { remark: "Early" } });
    const place = { leadId: asha.id, opportunityId: admission.id };
    const onDeal = await open(admin, dealForm, "OPPORTUNITY_DETAIL", place);
    equal([onDeal.start["q-title"], Number(onDeal.start["q-amount"]), onDeal.start["q-remark"], onDeal.start["q-city"]], ["Admission", 5000, "Early", "Kept"], "the form on an opportunity opens with its values and its lead's, custom fields included");
    const both = await onDeal.save({ "q-amount": "7500", "q-campus": "North", "q-block": "A", "q-remark": "Paid", "q-city": "Surat" });
    const dealNow: any = await getOpportunity(admin, admission.id);
    equal([both.errors, both.save?.notSaved, Number(dealNow.amount), dealNow.customFields, (await custom(asha.id)).city], [{}, [], 7500, { campus: "North", block: "A", remark: "Paid" }, "Surat"], "the opportunity's text, dropdown and dependent pair are saved, and its lead's answer on the lead");
    const dealLine = JSON.stringify(await lastAudit(admission.id));
    equal([await audits(admission.id), ["customFields.campus", "customFields.block", "customFields.remark"].every((key) => dealLine.includes(key))], [1, true], "in one audit line of the opportunity");
    const dealBefore = [dealNow.customFields, Number(dealNow.amount), await audits(admission.id)];
    const dealHeld = async () => { const now: any = await getOpportunity(admin, admission.id); return [now.customFields, Number(now.amount), await audits(admission.id)]; };
    equal((await (await open(admin, dealForm, "OPPORTUNITY_DETAIL", place)).save({ "q-remark": "Much too long a remark", "q-amount": "1", "q-city": "Not kept" })).errors, { "q-remark": "Remark can be at most 10 characters." }, "a value that breaks an opportunity's rule is refused beside its question");
    equal([await dealHeld(), (await custom(asha.id)).city], [dealBefore, "Surat"], "with nothing saved, on the opportunity or on its lead");
    const blockForm = await formOf([blockQ], ["OPPORTUNITY_DETAIL"]);
    equal((await (await open(admin, blockForm, "OPPORTUNITY_DETAIL", place)).save({ "q-block": "B" }, { forced: true })).errors, { "q-block": "“B” isn't a choice for Which block? when Campus is “North”." }, "a block that doesn't fit the opportunity's stored campus is refused");
    equal(await dealHeld(), dealBefore, "and the opportunity keeps its values");

    // ---- an activity's custom field
    const activityTypeId = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Meeting', now())`, [activityTypeId, tenantId, objectIds[tenantId].activity]);
    const meeting: any = await createActivity(admin, { typeId: activityTypeId, leadId: asha.id, notes: "Met" });
    const activityForm = await formOf([question("activity.call_note", "Call note", "TEXT"), question("activity.notes", "Notes", "TEXTAREA")], ["ACTIVITY_DETAIL"]);
    const onActivity = await open(admin, activityForm, "ACTIVITY_DETAIL", { activityId: meeting.id, leadId: asha.id }, meeting);
    const activitySave = await onActivity.save({ "q-call_note": "Wants a visit" });
    const activityNow = (await q(`select "valueString" as value from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2`, [tenantId, meeting.id])).rows;
    equal([onActivity.start["q-notes"], activitySave.save?.notSaved, activityNow], ["Met", [], [{ value: "Wants a visit" }]], "a custom field of an activity is saved from its form too");

    // ---- a form about the lead and a new opportunity
    const mixedForm = await formOf([nameQ, cityQ, titleQ, campusQ], ["LEAD_DETAIL", "OPPORTUNITY_CREATE"]);
    const dealsOf = async (leadId: string) => (await q(`select id, title from "Opportunity" where "tenantId" = $1 and "leadId" = $2 order by "createdAt"`, [tenantId, leadId])).rows;
    const ravi: any = await createLead(admin, { name: "Ravi", email: "ravi@smoke.invalid" });
    const onPage = await (await open(admin, mixedForm, "LEAD_DETAIL", { leadId: ravi.id })).save({ "q-city": "Agra", "q-title": "New deal" });
    equal([(await custom(ravi.id)).city, await dealsOf(ravi.id), onPage.save?.notSaved.map((item) => item.label)], ["Agra", [], ["Title"]], "on the lead's page the lead is updated and the panel names the opportunity's answer as not saved");
    const inWindow = await (await open(admin, mixedForm, "OPPORTUNITY_CREATE", { leadId: ravi.id })).save({ "q-city": "Kochi", "q-title": "New deal", "q-campus": "South" });
    const made = await dealsOf(ravi.id);
    equal([inWindow.errors, inWindow.save?.notSaved, inWindow.save?.filled, (await custom(ravi.id)).city, made.map((row: any) => row.title)], [{}, [], true, "Kochi", ["New deal"]], "in the Create opportunity window opened from the lead, the lead is updated and the opportunity is made");
    equal(((await getOpportunity(admin, made[0].id)) as any).customFields, { campus: "South" }, "with its custom field");

    // ---- the opportunity refused after the lead was saved, while a colleague changed the lead
    const strictForm = await formOf([cityQ, universityQ, courseQ, titleQ, remarkQ], ["OPPORTUNITY_CREATE"]);
    const meera: any = await createLead(admin, { name: "Meera", email: "meera@smoke.invalid", customFields: { city: "Pune", university: "Manipal", course: "BCA" } });
    const window = await open(admin, strictForm, "OPPORTUNITY_CREATE", { leadId: meera.id });
    await updateLead(admin, meera.id, { customFields: { university: "Jain", course: "MCA" } });
    const half = await window.save({ "q-city": "Delhi", "q-title": "Meera's deal", "q-remark": "Much too long a remark" });
    equal([Object.keys(half.errors), half.save?.done.length, await dealsOf(meera.id)], [["q-remark"], 1, []], "the lead is saved, the opportunity is refused beside its question");
    const { edit: leadEdit, record: leadAnswer } = half.save!.done[0];
    const boxes = window.form.afterEdit(half.values, leadEdit, leadAnswer);
    const again = formOnRecord({ layout: window.layout, placement: "OPPORTUNITY_CREATE", context: { leadId: meera.id }, records: withAnswer(window.records, leadEdit, leadAnswer) });
    const second = again.plan({ ...boxes, "q-remark": "Short" }, window.shownFor(boxes), { values: {}, fieldErrors: {} });
    equal([boxes["q-university"], boxes["q-course"], second.edits, second.fill?.["q-remark"]], ["Jain", "MCA", [], "Short"], "the boxes take the colleague's newer values, and the next save sends the opportunity only");
    const resumed = await open(admin, strictForm, "OPPORTUNITY_CREATE", { leadId: meera.id });
    equal((await resumed.save(resumed.form.withDraft(again.draftOf(boxes)).values)).plan.edits, [], "so does a draft kept at that moment and opened later");
    equal([await custom(meera.id), await dealsOf(meera.id).then((rows: any[]) => rows.length)], [{ city: "Delhi", university: "Jain", course: "MCA" }, 0], "the colleague's values stay");

    // ---- a kept draft, and the lead changed since
    const drafted = await open(admin, leadForm, "LEAD_DETAIL", { leadId: meera.id });
    const keptDraft = drafted.form.draftOf({ ...drafted.start, "q-city": "Mumbai", "q-company": "Drafted Ltd" });
    await updateLead(admin, meera.id, { customFields: { city: "Goa" } });
    const reopened = await open(admin, leadForm, "LEAD_DETAIL", { leadId: meera.id });
    const laid = reopened.form.withDraft(keptDraft);
    equal(laid.note, "The record has changed since this draft was kept, so your answer to “Your city” was left out.", "a draft says which answer it left out because the lead changed");
    equal((await reopened.save(laid.values)).plan.edits.map((item) => item.body), [{ company: "Drafted Ltd" }], "and the rest of it is saved without touching the newer value");
    equal((await custom(meera.id)).city, "Goa", "which stays");

    // ---- questions about the new opportunity that are shown by an answer about the lead
    const when = (fieldId: string, value: string) => ({ logic: { action: "SHOW", fieldId, operator: "equals", value } });
    const conditional = await formOf([
      cityQ, universityQ, titleQ,
      { ...remarkQ, required: true, ...when("q-city", "Delhi") },
      { ...campusQ, required: true, logic: { action: "HIDE", fieldId: "q-university", operator: "equals", value: "Jain" } },
    ], ["OPPORTUNITY_CREATE"]);
    // The lead: Goa and Jain, so neither compulsory question is shown.
    const hiddenOnes = await (await open(admin, conditional, "OPPORTUNITY_CREATE", { leadId: meera.id })).save({ "q-title": "Neither asked" });
    equal([hiddenOnes.errors, hiddenOnes.save?.filled, (await dealsOf(meera.id)).map((row: any) => row.title)], [{}, true, ["Neither asked"]], "a compulsory question hidden by the lead's own value doesn't stop the opportunity");
    const shownOne = await (await open(admin, conditional, "OPPORTUNITY_CREATE", { leadId: meera.id })).save({ "q-city": "Delhi", "q-title": "Remark asked", "q-remark": "Yes" });
    const withRemark = (await dealsOf(meera.id))[1];
    equal([shownOne.errors, shownOne.save?.notSaved, ((await getOpportunity(admin, withRemark.id)) as any).customFields], [{}, [], { remark: "Yes" }], "one that is shown because of the answer just saved on the lead is saved with the opportunity");
    // Straight to the server, as nobody's browser sends it.
    const direct = async (user: any, answers: Record<string, unknown>) => fillForm(user, { formId: conditional, placement: "OPPORTUNITY_CREATE", context: { leadId: meera.id }, answers }).then((done: any) => ({ warnings: done.warnings, error: null }), (error: any) => ({ warnings: null, error }));
    const missing = await direct(admin, { "opportunity.title": "Remark missing" });
    equal([missing.error?.fieldErrors, (await dealsOf(meera.id)).length], [{ "q-remark": "Enter Remark." }, 2], "left out while the lead's value asks for it, it is refused by the server with nothing made");
    const forged = await direct(admin, { "opportunity.title": "Forged", "lead.city": "Goa" });
    equal([forged.error?.message, (await custom(meera.id)).city, (await dealsOf(meera.id)).length], ["FORM_FILL_EDIT_RECORD", "Delhi", 2], "an answer about the lead sent along to get round it is refused and changes nothing");
    const blind = await person(tenantId, { recordAccess: "ALL", fieldPermissions: { leads: { city: "hidden" } } });
    const guess = await direct(blind, { "opportunity.title": "By someone who can't see City", "opportunity.remark": "Guess" });
    equal([guess.error, guess.warnings], [null, ["“Remark” wasn't saved: the question isn't asked for the record as it is now."]], "for a person who can't see the lead's city it counts as empty, whatever it is");
    await updateLead(admin, meera.id, { customFields: { city: "Surat" } });
    equal(await direct(blind, { "opportunity.title": "Again", "opportunity.remark": "Guess" }), guess, "so the answer is the same for another value: nothing is given away");

    // ---- a compulsory question about an opportunity on the lead's own page
    const pageForm = await formOf([cityQ, nameQ, { ...amountQ, required: true }], ["LEAD_DETAIL"]);
    const onlyLead = await (await open(admin, pageForm, "LEAD_DETAIL", { leadId: meera.id })).save({ "q-city": "Nashik" });
    equal([onlyLead.errors, onlyLead.save?.notSaved, (await custom(meera.id)).city], [{}, [], "Nashik"], "a compulsory question about a record that isn't made here doesn't stop the lead's answers");

    // ---- "Also create the opportunity", ticked on the form's Lead detail placement
    const vikas: any = await createLead(admin, { name: "Vikas", email: "vikas@smoke.invalid", customFields: { city: "Pune" } });
    const leadAndDeal = await formOf([nameQ, cityQ, titleQ, remarkQ], ["LEAD_DETAIL"]);
    const all: AlsoCreate = { opportunity: true, activity: true, task: true };
    const onVikas = (user: any, adds?: AlsoCreate) => open(user, leadAndDeal, "LEAD_DETAIL", { leadId: vikas.id }, undefined, adds);
    const titles = async () => (await dealsOf(vikas.id)).map((row: any) => row.title);
    const off = await (await onVikas(admin)).save({ "q-city": "Delhi", "q-title": "Not ticked" });
    equal([off.save?.filled, off.save?.notSaved.map((item) => item.fieldId), await titles()], [false, ["q-title"], []], "not ticked: the lead is saved and no opportunity is made");
    const on = await (await onVikas(admin, all)).save({ "q-city": "Nashik", "q-title": "MBA 2027", "q-remark": "Keen" });
    const firstDeal = (await dealsOf(vikas.id))[0];
    equal([on.errors, on.save?.notSaved, (await custom(vikas.id)).city, await titles()], [{}, [], "Nashik", ["MBA 2027"]], "ticked: one save updates the lead and makes the opportunity on it");
    equal(((await getOpportunity(admin, firstDeal.id)) as any).customFields, { remark: "Keen" }, "with its custom fields");
    const leadOnly = await (await onVikas(admin, all)).save({ "q-city": "Goa" });
    equal([leadOnly.errors, leadOnly.save?.filled, (await custom(vikas.id)).city, await titles()], [{}, false, "Goa", ["MBA 2027"]], "nothing answered about an opportunity: only the lead is saved");
    // The opportunity is refused (its rule) after the lead was saved; put right, the lead isn't sent again.
    const tooLong = await onVikas(admin, all);
    const refused = await tooLong.save({ "q-city": "Surat", "q-title": "Second", "q-remark": "Longer than ten" });
    equal([Object.keys(refused.errors), refused.save?.done.length, await titles()], [["q-remark"], 1, ["MBA 2027"]], "an opportunity that breaks a rule is refused beside its question; the lead's answers were saved");
    const corrected = await (await onVikas(admin, all)).save({ "q-title": "Second", "q-remark": "Short" });
    equal([corrected.plan.edits, await titles()], [[], ["MBA 2027", "Second"]], "corrected, it is made once and the lead isn't sent again");
    const noDeals = await person(tenantId, { recordAccess: "ALL", modules: { leads: "write", opportunities: "read" } });
    const without = await (await onVikas(noDeals, { ...all, opportunity: false })).save({ "q-city": "Kochi", "q-title": "Not allowed" });
    equal([without.save?.filled, without.save?.notSaved[0]?.reason, (await custom(vikas.id)).city, (await titles()).length], [false, "Not saved: you don't have permission to add an opportunity.", "Kochi", 2], "a person who can't add opportunities saves the lead and is told");
    const past = await (await onVikas(noDeals, all)).save({ "q-title": "Past the browser" });
    equal([!!past.save?.failure, past.save?.savedSomething, (await titles()).length], [true, false, 2], "and the server refuses it past the browser");

    // ---- who can use it
    const own = await person(tenantId, { recordAccess: "OWN" });
    const outsider = await person(tenants[1], { recordAccess: "ALL" }, true);
    const keep = await held();
    for (const [who, user] of [["a person who sees only their own records", own], ["another workspace", outsider]] as const) {
      const theirs = await open(user, courseForm, "LEAD_DETAIL", { leadId: asha.id });
      const blocked = await theirs.save({ "q-city": "Taken over" });
      const direct: any = await theirs.edit({ module: "lead", id: asha.id, body: { customFields: { city: "Taken over" } }, sent: [] }).then(() => null, (error) => error);
      equal([theirs.start, blocked.plan.edits, direct?.status, await held()], [{}, [], 404, keep], `${who} sees nothing of the lead in the form and changes nothing`);
    }
    equal(await listFields(outsider, "LEAD"), [], "another workspace sees none of the fields");
    await updateLead(admin, asha.id, { ownerId: own.id });
    equal([(await (await open(own, courseForm, "LEAD_DETAIL", { leadId: asha.id })).save({ "q-city": "My lead" })).errors, (await custom(asha.id)).city], [{}, "My lead"], "their own lead they can fill in");

    console.log(`form-on-record-smoke: ${checks} checks passed`);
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
