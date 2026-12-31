/**
 * Local-only real-database check of the capture step (docs/crm/LEAD_SOURCES_PLAN.md): a push finds the person, updates by
 * the field rules, finds or makes the opportunity by its type's settings, writes the two activities and the row with the
 * values, answers the same request once, and leaves everything as it was when something fails. Temporary tenant.
 * Run: tsx scripts/capture-rules-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { withTransaction } from "../src/lib/db/transaction";
import { captureSettings, type CaptureSettings } from "../src/lib/capture/settings";
import { runCapture, updateOwnOpportunity, type CaptureOrigin, type CaptureRequest } from "../src/lib/server/capture/capture";
import { captureSettingsPage, saveCaptureSettings } from "../src/lib/server/capture/settings";
import { countedRowsSql } from "../src/lib/server/targets/counting";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { getLeadForTenant } from "../src/lib/repositories/leads-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };

  const tenantId = randomUUID();
  // In the workspace, as a signed-in request or the public form's address opens it.
  try { await runInWorkspace(tenantId, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Capture check', now())`, [tenantId]);
    const object = async (name: string) => { const id = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]); return id; };
    const leadObject = await object("lead"), dealObject = await object("opportunity");
    const fieldOn = async (objectId: string, key: string, type: string, options: unknown = null, ruleConfig: unknown = null) => { await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isCustom", "isActive", "createdAt", "updatedAt"${ruleConfig ? ', "ruleConfig"' : ""}) values ($1, $2, $3, $4, $5, $6, $7, true, true, now(), now()${ruleConfig ? ", $8" : ""})`, [randomUUID(), tenantId, objectId, key, key[0].toUpperCase() + key.slice(1), type, options ? JSON.stringify(options) : null, ...(ruleConfig ? [JSON.stringify(ruleConfig)] : [])]); };
    await fieldOn(leadObject, "city", "TEXT"); await fieldOn(leadObject, "marks", "NUMBER");
    await fieldOn(dealObject, "course", "DROPDOWN", [{ label: "MBA", value: "MBA" }, { label: "BBA", value: "BBA" }]);
    const type = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, tenantId, dealObject]);
    const stage = async (name: string, order: number, state = "") => { const id = randomUUID(); await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [id, tenantId, type, name, order, !!state, state === "WON"]); return id; };
    const first = await stage("New", 1), again = await stage("Came back", 2), won = await stage("Enrolled", 3, "WON"), lost = await stage("Lost", 4, "LOST");
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Everything', $3, now())`, [roleId, tenantId, { recordAccess: "ALL", modules: { leads: "write", opportunities: "write" } }]);
    const person = async (label: string, status = "ACTIVE") => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenantId, `${label}.${id.slice(0, 8)}@smoke.invalid`, label, roleId, status]); return id; };
    const keyOwner = await person("keyowner"), rep = await person("rep"), left = await person("left", "INACTIVE");
    const rule = randomUUID();
    await q(`insert into "AssignmentRule" (id, "tenantId", name, "entityType", priority, strategy, "isActive", "updatedAt") values ($1, $2, 'All to rep', 'LEAD', 1, 'ROUND_ROBIN', true, now())`, [rule, tenantId]);
    await q(`insert into "DistributionTarget" (id, "tenantId", "ruleId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, rule, rep]);

    const actor = { id: keyOwner, tenantId, changeSource: { kind: "API_KEY" as const, id: "k1", label: "Website" } };
    const api: CaptureOrigin = { way: "API" };
    let settings: CaptureSettings = captureSettings.parse({});
    const push = (lead: Record<string, unknown> | null, more: Partial<CaptureRequest<any>> = {}) =>
      runCapture({ actor, origin: api, settings, lead: lead ? { values: lead } : null, answer: (outcome) => ({ result: outcome.lead?.result ?? outcome.opportunity?.result, leadId: outcome.lead?.leadId, lead: outcome.lead?.lead }), ...more });
    const row = async (id: string) => (await q(`select * from "Lead" where id = $1`, [id]))[0];
    const says = (fields: any[] | undefined) => Object.fromEntries((fields ?? []).map((field) => [field.key, field.outcome]));
    const outcomeOf = async (lead: Record<string, unknown>, more: Partial<CaptureRequest<any>> = {}) => (await push(lead, more)).outcome!;

    // A new person: created, shared out by the rules, one activity, the values kept.
    const made = await push({ name: "Asha", email: "Asha@Example.test", phone: "9800000001", source: "Website", customFields: { city: "Pune" } });
    const id = made.answer.leadId as string;
    check(made.outcome!.lead!.result === "CREATED" && (await row(id)).ownerId === rep, "a new lead is made and shared out by the rules");
    check(made.answer.lead.ownerId === rep, "the answer has the owner it was given");
    const acts = await q(`select a.*, t."systemKey" from "Activity" a join "ActivityType" t on t.id = a."typeId" where a."leadId" = $1`, [id]);
    check(acts.length === 1 && acts[0].systemKey === "LEAD_CAPTURE" && acts[0].outcome === "CAPTURE_NEW" && acts[0].notes.includes("the API key “Website”"), "one Lead capture activity says where it came from");
    check(!/9800000001|example/i.test(acts[0].notes), "the activity's words hold no values");
    check((await getLeadForTenant({ id: keyOwner, tenantId } as any, id))!.lastActivityAt === null, "the first capture isn't counted as last activity");
    const [event] = await q(`select * from "CaptureEvent" where "leadId" = $1`, [id]);
    check(event.status === "DONE" && event.leadResult === "CREATED" && event.leadActivityId === acts[0].id && event.payload === null, "the row points at the lead and its activity");
    same(says(event.leadFields), { name: "NEW", email: "NEW", phone: "NEW", source: "NEW", "custom:city": "NEW" }, "it keeps each value that was passed");

    // The same person again: filled in where empty, the rest left, first source stays.
    const repeat = await outcomeOf({ name: "Asha Rao", email: "asha@example.test", phone: "+91 98000 00001", company: "Acme", source: "Agency", status: "CONTACTED", customFields: { city: "Delhi", marks: 71 } }).catch((error) => { if (String(error.message) !== "LEAD_STATUS_UNKNOWN") throw error; return outcomeOf({ name: "Asha Rao", email: "asha@example.test", phone: "+91 98000 00001", company: "Acme", source: "Agency", customFields: { city: "Delhi", marks: 71 } }); });
    check(repeat.lead!.leadId === id && repeat.lead!.result === "UPDATED", "the same email is the same lead");
    const now = await row(id);
    same([now.name, now.company, now.source, now.ownerId], ["Asha", "Acme", "Website", rep], "empty fields are filled in, others stay");
    const { status: _status, ...withoutStatus } = says(repeat.lead!.fields);
    same(withoutStatus, { name: "KEPT", email: "SAME", phone: "SAME", company: "FILLED", source: "KEPT", "custom:city": "KEPT", "custom:marks": "FILLED" }, "each field says what became of it");
    check((await getLeadForTenant({ id: keyOwner, tenantId } as any, id))!.lastActivityAt !== null, "coming in again counts as last activity");
    const news = await q(`select * from "Notification" where "tenantId" = $1`, [tenantId]);
    check(news.length === 1 && news[0].userId === rep && news[0].category === "CAPTURES" && !/Asha/.test(news[0].message), "the owner is told, without the person's details");
    await outcomeOf({ name: "Asha Rao", email: "asha@example.test" });
    check((await q(`select 1 from "Notification" where "tenantId" = $1`, [tenantId])).length === 1, "once a day");

    // By phone, also when the email is new. An open way never replaces the phone or email.
    settings = captureSettings.parse({ lead: { rules: { name: "OVERWRITE", email: "OVERWRITE", phone: "OVERWRITE", "custom:city": "OVERWRITE", source: "KEEP" } } });
    const open = await outcomeOf({ name: "Asha R", email: "other@example.test", phone: "9800000001", customFields: { city: "Goa" } }, { origin: { way: "FORM", unproven: ["phone", "email"] } });
    same([open.lead!.leadId, open.lead!.matchedBy, says(open.lead!.fields)], [id, "phone", { name: "CHANGED", email: "KEPT", phone: "SAME", "custom:city": "CHANGED" }], "a form can't replace the email");
    const trusted = await outcomeOf({ name: "Asha R", email: "other@example.test", phone: "9800000001" });
    check(trusted.lead!.result === "UPDATED" && (await row(id)).email === "other@example.test", "a trusted sender can, when the rule says so");
    const audit = await q(`select diff, metadata from "AuditLog" where "entityId" = $1 and action = 'UPDATE' order by "createdAt" desc limit 1`, [id]);
    check(audit[0].diff.email?.before === "Asha@Example.test" && audit[0].metadata.source.label === "Website", "history has the change and who sent it");

    // Nor can it add one: whoever has the email of a lead would else get into what is that lead's.
    const mailOnly = await outcomeOf({ name: "Nila", email: "nila@example.test" });
    const claim = await outcomeOf({ name: "Nila", email: "nila@example.test", phone: "9800000044" }, { origin: { way: "FORM", unproven: ["phone", "email"] } });
    same([claim.lead!.leadId, says(claim.lead!.fields).phone, (await row(mailOnly.lead!.leadId)).phone], [mailOnly.lead!.leadId, "KEPT", null], "an open form can't add a phone number to a lead that has none");

    // The API's answer is the record as it was saved, before it was shared out.
    const asSaved = await push({ name: "Omar", email: "omar@example.test" }, { answerAsSaved: true, answer: (outcome) => ({ ownerId: outcome.lead?.lead?.ownerId ?? null, id: outcome.lead?.leadId }) });
    same([asSaved.answer.ownerId, (await row(asSaved.answer.id)).ownerId], [null, rep], "the API answers with what was written, and the lead still gets its owner");

    // A lead under its number gets its name.
    const nameless = await outcomeOf({ phone: "9800000055" }, { origin: { way: "META", lenient: true } });
    check((await row(nameless.lead!.leadId)).name === "+919800000055", "a lead without a name is saved under its number");
    settings = captureSettings.parse({});
    await outcomeOf({ name: "Ravi", phone: "9800000055" });
    check((await row(nameless.lead!.leadId)).name === "Ravi", "and gets its name when it comes");

    // Wrong values: refused for the API, left out where nobody can correct them.
    await assert.rejects(push({ name: "X", phone: "12" }), /phone|number/i); checks++;
    const lenient = await outcomeOf({ name: "Mira", email: "not an address", phone: "9800000077", customFields: { marks: "lots", city: "Agra" } }, { origin: { way: "GOOGLE_ADS", lenient: true } });
    same([says(lenient.lead!.fields), (await row(lenient.lead!.leadId)).email], [{ name: "NEW", email: "INVALID", phone: "NEW", "custom:marks": "INVALID", "custom:city": "NEW" }, null], "wrong values are left out and said so");

    // Two at once make one lead.
    const twins = await Promise.all([1, 2, 3, 4].map(() => outcomeOf({ name: "Twin", email: "twin@example.test", phone: "9800000099" })));
    check(new Set(twins.map((item) => item.lead!.leadId)).size === 1 && twins.filter((item) => item.lead!.result === "CREATED").length === 1, "four at once make one lead");

    // The same request twice.
    const once = { source: "capture-check", key: "a", hash: "h1" };
    const one = await push({ name: "Once", email: "once@example.test" }, { once }), two = await push({ name: "Once", email: "once@example.test" }, { once });
    check(two.outcome === null && two.answer.leadId === one.answer.leadId && two.answer.result === "CREATED", "the same key gives the first answer");
    check((await q(`select 1 from "CaptureEvent" where "leadId" = $1`, [one.answer.leadId])).length === 1, "and is counted once");
    await assert.rejects(push({ name: "Else" }, { once: { ...once, hash: "h2" } }), /IDEMPOTENCY_KEY_CONFLICT/); checks++;

    // An inactive owner's lead is shared out again.
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [one.answer.leadId, left]);
    await outcomeOf({ name: "Once", email: "once@example.test" });
    check((await row(one.answer.leadId)).ownerId === rep, "a lead whose owner has left is shared out again");

    // A duplicate rule that forbids the change: the rest is saved.
    await q(`insert into "DuplicateRule" (id, "tenantId", entity, name, fields, action, enabled) values ($1, $2, 'Lead', 'Same phone', '{phone}', 'BLOCK', true), ($3, $2, 'Lead', 'Same email', '{email}', 'WARN', true)`, [randomUUID(), tenantId, randomUUID()]);
    settings = captureSettings.parse({ lead: { rules: { phone: "OVERWRITE", "custom:city": "OVERWRITE" } } });
    const mail = await outcomeOf({ name: "Solo", email: "solo@example.test" });
    const blocked = await outcomeOf({ name: "Solo", email: "solo@example.test", phone: "9800000099", customFields: { city: "Surat" } });
    // The phone rule finds the other lead first: that one is the person.
    check(blocked.lead!.leadId === twins[0].lead!.leadId && mail.lead!.leadId !== blocked.lead!.leadId, "a rule that blocks decides who it is");
    await q(`delete from "DuplicateRule" where "tenantId" = $1`, [tenantId]);
    settings = captureSettings.parse({});

    // Opportunities.
    const deal = (values: Record<string, unknown>, lead: Record<string, unknown> | null = { name: "Dev", email: "dev@example.test" }, more: Partial<CaptureRequest<any>> = {}) =>
      push(lead, { opportunity: { typeId: type, values, ...(lead ? {} : { leadId: id }) }, ...more }).then((done) => done.outcome!);
    const d1 = await deal({ title: "Dev MBA", customFields: { course: "mba" } });
    check(d1.opportunity!.result === "CREATED" && d1.lead!.result === "CREATED", "a lead and its opportunity are made together");
    const dealActs = await q(`select t."systemKey", a."opportunityId" from "Activity" a join "ActivityType" t on t.id = a."typeId" where a."leadId" = $1 order by a."createdAt", t."systemKey"`, [d1.lead!.leadId]);
    same(dealActs.map((item) => item.systemKey).sort(), ["LEAD_CAPTURE", "OPPORTUNITY_CAPTURE"], "with an activity of each kind");
    const d2 = await deal({ title: "Dev again", amount: 5000, customFields: { course: "BBA" } });
    same([d2.opportunity!.opportunityId, d2.opportunity!.result, says(d2.opportunity!.fields)], [d1.opportunity!.opportunityId, "UPDATED", { title: "KEPT", amount: "FILLED", "custom:course": "KEPT" }], "an open one of the same type is updated by its rules");
    const matchOn = (match: Record<string, unknown>) => { settings = captureSettings.parse({ opportunity: { [type]: { match } } }); };
    matchOn({ fields: ["custom:course"] });
    const d3 = await deal({ title: "Dev BBA", customFields: { course: "BBA" } });
    check(d3.opportunity!.result === "CREATED" && d3.opportunity!.opportunityId !== d1.opportunity!.opportunityId, "another course is another opportunity when the type asks for it");
    check((await deal({ title: "Dev MBA", customFields: { course: "MBA" } })).opportunity!.opportunityId === d1.opportunity!.opportunityId, "and the same course the same one");
    await q(`update "Opportunity" set "stageId" = $2 where id = any($1)`, [[d1.opportunity!.opportunityId, d3.opportunity!.opportunityId], lost]);
    matchOn({ lost: true, onMatch: "REOPEN", reopenStageId: again });
    const d4 = await deal({ title: "Back", stageId: first });
    check(d4.opportunity!.result === "REOPENED" && (await q(`select "stageId" from "Opportunity" where id = $1`, [d4.opportunity!.opportunityId]))[0].stageId === again, "a lost one is opened again in the chosen stage");
    check((await q(`select 1 from "OpportunityStageHistory" where "opportunityId" = $1 and "toStageId" = $2`, [d4.opportunity!.opportunityId, again])).length === 1, "which its stage history shows");
    await q(`update "Opportunity" set "stageId" = $2 where "leadId" = $1`, [d1.lead!.leadId, won]);
    check((await deal({ title: "After enrolment" })).opportunity!.result === "CREATED", "a won one doesn't count unless the type says so");
    // Two kinds of push on one lead at once: each waits its turn, none gives up.
    settings = captureSettings.parse({ opportunity: { [type]: { rules: { amount: "OVERWRITE" } } } });
    const busy = await deal({ title: "Busy", amount: 1 }, { name: "Busy", email: "busy@example.test" }), busyId = busy.opportunity!.opportunityId;
    const portal: CaptureOrigin = { way: "PORTAL", lenient: true, externalId: "portal:1" };
    const own = (values: Record<string, unknown>) => withTransaction({ id: keyOwner, tenantId }, async (tx) => updateOwnOpportunity({ actor, origin: portal, settings, unit: { tx, afterCommit: [] }, opportunityId: busyId, values }));
    const crowd = await Promise.all(Array.from({ length: 10 }, (_, at) => at % 2 ? own({ amount: 100 + at }) : deal({ title: "Busy", amount: 200 + at }, { name: "Busy", email: "busy@example.test", company: `C${at}` })));
    check(crowd.length === 10 && (await q(`select 1 from "Opportunity" where "leadId" = $1`, [busy.lead!.leadId])).length === 1, "ten at once on one lead: all go through, on one opportunity");
    matchOn({ onMatch: "NEW" });
    check((await deal({ title: "Always new" })).opportunity!.result === "CREATED", "a type can always make a new one");
    settings = captureSettings.parse({});
    const alone = await deal({ title: "Only a deal" }, null);
    check(alone.lead === null && alone.opportunity!.result === "CREATED" && (await q(`select "leadId" from "CaptureEvent" where id = $1`, [alone.eventId]))[0].leadId === id, "an opportunity can be pushed onto a lead");

    // Something wrong with the opportunity: the API loses nothing silently, an ad keeps the lead.
    await assert.rejects(push({ name: "Bad", email: "bad@example.test" }, { opportunity: { typeId: "gone", values: { title: "x" } } }), /INVALID_OPPORTUNITY_REFERENCE/); checks++;
    check((await q(`select 1 from "Lead" where "tenantId" = $1 and email = 'bad@example.test'`, [tenantId])).length === 0, "nothing is half saved");
    const kept = await push({ name: "Ad", email: "ad@example.test" }, { origin: { way: "META", lenient: true }, opportunity: { typeId: "gone", values: { title: "x" } } });
    check(kept.outcome!.warning && kept.outcome!.lead!.result === "CREATED" && (await q(`select reason from "CaptureEvent" where id = $1`, [kept.outcome!.eventId]))[0].reason, "an ad's lead stays, with the reason");

    // Dropdowns that depend on each other: State > Town > Area on the lead, Campus > Batch on the opportunity.
    const hangs = async (objectId: string, parent: string, child: string, optionParents: Record<string, string[]>) => q(
      `insert into "FieldDependencyRule" (id, "tenantId", "sourceFieldId", "targetFieldId", action, condition) select $1, $2, p.id, c.id, 'FILTER_OPTIONS', $6 from "FieldDefinition" p, "FieldDefinition" c where p."objectId" = $3 and c."objectId" = $3 and p.key = $4 and c.key = $5`,
      [randomUUID(), tenantId, objectId, parent, child, { optionParents }]);
    const list = (...names: string[]) => names.map((value) => ({ value, label: value }));
    await fieldOn(leadObject, "state", "DROPDOWN", list("Goa", "Kerala")); await fieldOn(leadObject, "town", "DROPDOWN", list("Panaji", "Kochi")); await fieldOn(leadObject, "area", "DROPDOWN", list("Fontainhas", "Fort"));
    await hangs(leadObject, "state", "town", { Panaji: ["Goa"], Kochi: ["Kerala"] }); await hangs(leadObject, "town", "area", { Fontainhas: ["Panaji"], Fort: ["Kochi"] });
    await fieldOn(dealObject, "campus", "DROPDOWN", list("North", "South")); await fieldOn(dealObject, "batch", "DROPDOWN", list("Morning", "Evening"));
    await hangs(dealObject, "campus", "batch", { Morning: ["North"], Evening: ["South"] });
    const ad: CaptureOrigin = { way: "META", lenient: true };
    const custom = async (recordId: string) => Object.fromEntries((await q(`select f.key, v."valueString" as value from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where v."recordId" = $1`, [recordId])).map((item) => [item.key, item.value]));
    const chain = await outcomeOf({ name: "Chain", email: "chain@example.test", customFields: { state: "Goa", town: "Kochi", area: "Fort" } }, { origin: ad });
    same([chain.lead!.result, says(chain.lead!.fields), await custom(chain.lead!.leadId)], ["CREATED", { name: "NEW", email: "NEW", "custom:state": "NEW", "custom:town": "INVALID", "custom:area": "INVALID" }, { state: "Goa" }], "a town of another state is left out with the area below it, and the lead is saved");
    const fits = await outcomeOf({ email: "chain@example.test", customFields: { town: "Panaji" } }, { origin: ad });
    same([says(fits.lead!.fields)["custom:town"], (await custom(chain.lead!.leadId)).town], ["FILLED", "Panaji"], "a town alone fits the state the lead has");
    const misfit = await outcomeOf({ email: "chain@example.test", company: "Acme", customFields: { area: "Fort" } }, { origin: ad });
    same([says(misfit.lead!.fields).company, (await custom(chain.lead!.leadId)).area], ["FILLED", undefined], "an area of another town doesn't, and the rest is saved");
    const orphan = await outcomeOf({ name: "Orphan", email: "orphan@example.test", customFields: { town: "Panaji", city: "Goa" } }, { origin: ad });
    same([orphan.lead!.result, says(orphan.lead!.fields)["custom:town"], await custom(orphan.lead!.leadId)], ["CREATED", "INVALID", { city: "Goa" }], "a new lead without the state is saved without the town");
    await assert.rejects(push({ name: "Strict", email: "strict@example.test", customFields: { town: "Panaji" } }), /State/); checks++;
    same(says((await outcomeOf({ email: "chain@example.test", customFields: { area: "Fontainhas" } })).lead!.fields)["custom:area"], "FILLED", "the API may send an area alone for a lead that has its town");
    const batch = await deal({ title: "Batch", customFields: { batch: "Morning" } }, { name: "Batch", email: "batch@example.test" }, { origin: { way: "FORM", lenient: true, childAlone: true } });
    same(await custom(batch.opportunity!.opportunityId), { batch: "Morning" }, "a form's dependent answer is saved without the one it depends on");
    const batchAd = await deal({ title: "Batch", customFields: { batch: "Morning" } }, { name: "Batch 2", email: "batch2@example.test" }, { origin: ad });
    same([batchAd.opportunity!.result, says(batchAd.opportunity!.fields)["custom:batch"]], ["CREATED", "INVALID"], "an ad's opportunity is saved without it");

    // Dates and amounts as people write them.
    const closing = async (expectedCloseDate: string, origin: CaptureOrigin = ad) => { const at = randomUUID().slice(0, 8), made = await deal({ title: at, expectedCloseDate, amount: 10 }, { name: at, email: `${at}@example.test` }, { origin }); return [made.lead!.result, made.opportunity?.result, says(made.opportunity?.fields).expectedCloseDate, (await q(`select to_char("expectedCloseDate", 'YYYY-MM-DD') as day from "Opportunity" where id = $1`, [made.opportunity?.opportunityId]))[0]?.day]; };
    same(await Promise.all(["March 2027", "2027-03", "Intake 2027", "2027-02-30"].map((day) => closing(day))), Array(4).fill(["CREATED", "CREATED", "INVALID", null]), "a closing date that isn't one is left out, never the lead");
    same(await closing("05/03/2027"), ["CREATED", "CREATED", "NEW", "2027-03-05"], "a date with slashes is read day first");
    const huge = await deal({ title: "Huge", amount: "99999999999999" }, { name: "Huge", email: "huge@example.test" }, { origin: ad });
    same([huge.lead!.result, huge.opportunity!.result, says(huge.opportunity!.fields).amount], ["CREATED", "CREATED", "INVALID"], "an amount the database can't hold is left out");

    // A new stage that asks for something else: the rest is saved, the stage stays.
    settings = captureSettings.parse({ opportunity: { [type]: { rules: { stageId: "OVERWRITE", title: "OVERWRITE" } } } });
    const staged = await deal({ title: "Staged" }, { name: "Staged", email: "staged@example.test" });
    await q(`update "StageDefinition" set rules = $2 where id = $1`, [again, { required: ["amount"], reasons: [], days: null }]);
    const held = await deal({ title: "Staged again", stageId: again }, { name: "Staged", email: "staged@example.test" });
    same([says(held.opportunity!.fields), (await q(`select title, "stageId" from "Opportunity" where id = $1`, [staged.opportunity!.opportunityId]))[0]], [{ title: "CHANGED", stageId: "KEPT" }, { title: "Staged again", stageId: first }], "a stage that asks for an amount isn't taken, the title is");
    await q(`update "StageDefinition" set rules = '{}' where id = $1`, [again]);
    settings = captureSettings.parse({});

    // An opportunity of a lead whose owner has left goes to the source's own person.
    const gone = await outcomeOf({ name: "Gone", email: "gone@example.test" });
    await q(`update "Lead" set "ownerId" = $2 where id = $1`, [gone.lead!.leadId, left]);
    const passed = await deal({ title: "Gone" }, { name: "Gone", email: "gone@example.test" }, { origin: ad, ownerFor: async () => keyOwner });
    same((await q(`select "ownerId" from "Opportunity" where id = $1`, [passed.opportunity!.opportunityId]))[0].ownerId, keyOwner, "a new opportunity never goes to somebody who has left");

    // Somebody new sent several times at once is shared out once.
    const crowded = await Promise.all([1, 2, 3, 4].map(() => outcomeOf({ name: "Rush", email: "rush@example.test" })));
    check((await q(`select 1 from "AssignmentLog" where "entityId" = $1`, [crowded[0].lead!.leadId])).length === 1, "a new lead that comes four times at once is assigned once");

    // Somebody else's lead, for a caller who may not open it.
    const before = await row(id);
    const closed = await outcomeOf({ name: "Peek", email: "other@example.test", company: "Changed" }, { canOpenLead: async () => false, opportunity: { typeId: type, values: { title: "Peek" } } });
    same([closed.lead!.lead, closed.lead!.result, closed.opportunity], [null, "UNCHANGED", null], "a lead they can't open isn't shown or changed");
    same((await row(id)).updatedAt, before.updatedAt, "and stays as it was");

    // A capture is nobody's work: a target on activities leaves it out.
    const day = new Date().toISOString().slice(0, 10);
    const like = (kind: string, args: unknown[]) => q(`insert into "Activity" (id, "tenantId", "typeId", "objectId", "leadId", "createdBy", notes, "createdAt", "updatedAt") select $1, "tenantId", ${kind}, "objectId", "leadId", $3, 'x', now(), now() from "Activity" where "leadId" = $2 limit 1`, args);
    const byHand = randomUUID();
    await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") select $1, $2, "objectId", 'Visit', now() from "Activity" where "leadId" = $3 limit 1`, [byHand, tenantId, id]);
    await like('"typeId"', [randomUUID(), id, rep]);
    await like("$4", [randomUUID(), id, rep, byHand]);
    const counted = await countedRowsSql(tenantId, { kind: "CUSTOM", records: "activity", date: "createdAt", conditions: [], of: "count", unit: "count", credit: "NOW" } as any, day, day, "UTC");
    check((await q(counted.sql, counted.values)).length === 1, "a target on activities counts what people did, not what came in");

    // Settings: saved with a version, kept to what exists.
    const page = await captureSettingsPage(tenantId);
    check(page.version === 0 && page.leadFields.some((field) => field.key === "custom:city") && page.types[0].stages.length === 4, "the page knows the fields and stages");
    same(page.connections.map((item) => item.id), ["WEBHOOK"], "and who sends records in");
    const saved = await saveCaptureSettings({ id: keyOwner, tenantId }, { ...page.settings, answers: { WEBHOOK: "EXISTS", "API:gone": "EXISTS" }, lead: { rules: { name: "OVERWRITE", "custom:gone": "KEEP" } }, opportunity: { [type]: { rules: {}, match: { ...matchDefaults, onMatch: "REOPEN", reopenStageId: again } }, gone: { rules: {}, match: matchDefaults } } }, 0);
    same([saved.version, saved.settings.lead.rules, Object.keys(saved.settings.opportunity), saved.settings.answers], [1, { name: "OVERWRITE" }, [type], { WEBHOOK: "EXISTS" }], "what no longer exists is dropped");
    await assert.rejects(saveCaptureSettings({ id: keyOwner, tenantId }, page.settings, 0), /CAPTURE_SETTINGS_STALE/); checks++;
    await assert.rejects(saveCaptureSettings({ id: keyOwner, tenantId }, { ...page.settings, opportunity: { [type]: { rules: {}, match: { ...matchDefaults, onMatch: "REOPEN", reopenStageId: lost } } } }, 1), /open stage/); checks++;

    console.log(`capture-rules-smoke: ${checks} checks passed`);
  }); } finally {
    await cleanUp(q, tenantId);
  }
}
const matchDefaults = { fields: [], won: false, lost: false, days: null, onMatch: "UPDATE", reopenStageId: null };

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
