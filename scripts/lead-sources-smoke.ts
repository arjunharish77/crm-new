/**
 * Local-only real-database check of the lead sources (docs/crm/LEAD_SOURCES_PLAN.md): made and changed by an admin, keys,
 * a lead that is kept and then worked off, the same one twice, wrong and test leads, who gets it, the agency's answers,
 * a try-out that leaves nothing behind, and the workspaces kept apart. Temporary tenants.
 * Run: tsx scripts/lead-sources-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import * as agencySystem from "../src/lib/server/capture/agency-system";
import * as intake from "../src/lib/server/capture/intake";
import * as sources from "../src/lib/server/capture/sources";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// As in the app: whoever asks is in their own workspace.
const inOwn = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
  const first = args[0] as string | { tenantId: string };
  return runInWorkspace(typeof first === "string" ? first : first.tenantId, () => work(...args));
};
const { sourceBySender } = sources, { processDue, processNow } = intake;
const [archiveSource, createSource, listSources, newSourceKey, readSource, showSource, sourceLog, updateSource] = [inOwn(sources.archiveSource), inOwn(sources.createSource), inOwn(sources.listSources), inOwn(sources.newSourceKey), inOwn(sources.readSource), inOwn(sources.showSource), inOwn(sources.sourceLog), inOwn(sources.updateSource)];
const [keep, tryAgain, tryOut, agencyAnswer] = [inOwn(intake.keep), inOwn(intake.tryAgain), inOwn(intake.tryOut), inOwn(agencySystem.agencyAnswer)];

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants;
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Lead source check', now())`, [id]);
    const object = async (name: string) => { const id = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]); return id; };
    const leadObject = await object("lead"), dealObject = await object("opportunity");
    const fieldOn = (objectId: string, key: string, label: string, type: string, options: unknown = null) => q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, options, "isCustom", "isActive", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, true, true, now(), now())`, [randomUUID(), tenantId, objectId, key, label, type, options ? JSON.stringify(options) : null]);
    await fieldOn(leadObject, "city", "City", "TEXT"); await fieldOn(leadObject, "marks", "Marks", "NUMBER");
    await fieldOn(dealObject, "course", "Course", "DROPDOWN", [{ label: "MBA", value: "MBA" }, { label: "BBA", value: "BBA" }]);
    const type = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, tenantId, dealObject]);
    const stage = async (name: string, order: number, closed = false) => { const id = randomUUID(); await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, false, now())`, [id, tenantId, type, name, order, closed]); return id; };
    await stage("New", 1); const second = await stage("Agency leads", 2), closed = await stage("Lost", 3, true);
    const role = randomUUID(), team = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [role, tenantId, { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write" } }]);
    await q(`insert into "Team" (id, "tenantId", name, "isActive", "updatedAt") values ($1, $2, 'Counsellors', true, now())`, [team, tenantId]);
    const person = async (label: string, inTeam = false, available = true) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "isAvailableForAssignment", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', $6, $7, now())`, [id, tenantId, `${label}.${id.slice(0, 8)}@smoke.invalid`, label, role, inTeam ? team : null, available]); return id; };
    const adminId = await person("admin"), one = await person("one", true), two = await person("two", true), away = await person("away", true, false);
    const admin = { id: adminId, tenantId };
    const make = (input: Record<string, unknown>) => createSource(admin, { kind: "AGENCY", isActive: true, connectionId: null, settings: {}, name: "x", ...input } as never);
    const source = async (id: string) => (await readSource(tenantId, id))!;
    const run = async (id: string, sent: Record<string, unknown>) => { const from = await source(id), kept = await keep(from, sent as never); return { kept, done: await processNow(tenantId, kept.id) }; };
    const event = async (id: string) => (await q(`select * from "CaptureEvent" where id = $1`, [id]))[0];
    const leadRow = async (id: string) => (await q(`select * from "Lead" where id = $1`, [id]))[0];

    // Making one: what doesn't fit is refused in words.
    await assert.rejects(make({ name: "  " }), /name/); checks++;
    await assert.rejects(make({ name: "A", settings: { makes: "BOTH" } }), /type of opportunity/); checks++;
    await assert.rejects(make({ name: "A", settings: { makes: "BOTH", typeId: type, stageId: closed } }), /open stage/); checks++;
    await assert.rejects(make({ name: "A", settings: { assign: { to: "TEAM", id: "nope" } } }), /Choose the team/); checks++;
    await assert.rejects(make({ name: "A", kind: "META" }), /Meta connection/); checks++;
    const agency = await make({ name: "Bright Leads", settings: { makes: "BOTH", typeId: type, stageId: second, title: "Agency enquiry", mapping: [{ from: "Programme", to: "opportunity:custom:course" }, { from: "Old", to: "custom:gone" }], assign: { to: "TEAM", id: team } } });
    same((await source(agency)).settings.mapping, [{ from: "Programme", to: "opportunity:custom:course" }], "a match with a field that isn't there is dropped");
    await assert.rejects(make({ name: "bright leads " }), /this name already/); checks++;

    // Keys: shown once, only a hash is kept, the one before works for a day, another workspace's or kind's never.
    const { key } = await newSourceKey(admin, agency);
    check(!JSON.stringify(await q(`select * from "CaptureSource" where id = $1`, [agency])).includes(key), "the key itself is nowhere");
    check((await sourceBySender("AGENCY", agency, key))?.id === agency && !(await sourceBySender("GOOGLE_ADS", agency, key)) && !(await sourceBySender("AGENCY", agency, key + "x")) && !(await sourceBySender("AGENCY", agency, "")), "the key opens this source only");
    const newer = (await newSourceKey(admin, agency)).key;
    check((await sourceBySender("AGENCY", agency, key)) && (await sourceBySender("AGENCY", agency, newer)), "the old key works for a day");
    await q(`update "CaptureSource" set "previousKeyExpiresAt" = now() - interval '1 second' where id = $1`, [agency]);
    check(!(await sourceBySender("AGENCY", agency, key)), "and then no more");

    // A lead: kept, worked off, shared out in the team, with an opportunity in the chosen stage.
    const first = await run(agency, { values: { "Student Name": "Asha", Mobile: "9800000101", Programme: "MBA", City: "Pune", Remarks: "Wants a call", Mystery: "?" }, externalId: "A1" });
    assert.ok(first.done.state === "DONE", JSON.stringify(first.done));
    const outcome = first.done.outcome, made = await leadRow(outcome.lead!.leadId);
    check(outcome.lead!.result === "CREATED" && made.source === "Bright Leads" && made.phone === "+919800000101", "the lead has the source's name as its source");
    check([one, two].includes(made.ownerId), "it went to somebody of the team who is available");
    const [deal] = await q(`select * from "Opportunity" where "leadId" = $1`, [made.id]);
    check(deal.stageId === second && deal.title === "Agency enquiry" && deal.ownerId === made.ownerId, "with an opportunity in the chosen stage, for the same person");
    check((await q(`select notes from "Activity" where "leadId" = $1 and "opportunityId" is null`, [made.id]))[0].notes.includes("the source “Bright Leads”"), "the timeline says which source");
    const kept = await event(first.kept.id);
    check(kept.status === "DONE" && kept.payload === null && kept.personKeys.length === 0 && kept.origin?.kind === "LEAD_SOURCE", "what was sent is gone from the queue once it is a lead");
    same((await source(agency)).seenFields, ["Student Name", "Mobile", "Programme", "City", "Remarks", "Mystery"], "the sender's field names are known, for the matching");
    check((await q(`select 1 from "MarketingAttributionTouch" where "recordId" = $1 and metadata->>'sourceId' = $2`, [made.id, agency])).length === 1, "the source is among the lead's touches");

    // The same one again is one; another one goes to the other person; the first source stays.
    const twice = await run(agency, { values: { Mobile: "9800000101" }, externalId: "A1" });
    check(twice.kept.repeat && twice.done.state === "GONE" && (await q(`select 1 from "CaptureEvent" where "sourceId" = $1`, [agency])).length === 1, "the same number twice is one lead");
    const next = await run(agency, { values: { Name: "Ben", Email: "ben@example.test" }, externalId: "A2" });
    const ben = await leadRow((next.done as any).outcome.lead.leadId);
    check(ben.ownerId !== made.ownerId && ben.ownerId !== away, "the next lead goes to the next person");
    const rival = await make({ name: "Rival", settings: { assign: { to: "PERSON", id: adminId } } });
    const came = await run(rival, { values: { Name: "Asha R", Phone: "9800000101", City: "Delhi" } });
    check((came.done as any).outcome.lead.result === "UNCHANGED" && (await leadRow(made.id)).source === "Bright Leads" && (await leadRow(made.id)).ownerId === made.ownerId, "the first source and the owner stay when another agency sends the same person");

    // What can't become a lead is refused with a reason, kept, and can be tried again.
    const wrong = await run(agency, { values: { Name: "Nobody", Mobile: "12" }, externalId: "A3" });
    check(wrong.done.state === "REFUSED" && /phone number nor the email/.test((wrong.done as any).reason), "a wrong number alone is refused");
    const empty = await run(agency, { values: { Name: "Nobody" } });
    check(empty.done.state === "REFUSED" && /no phone number/.test((empty.done as any).reason), "so is somebody nobody can reach");
    const log = await sourceLog(tenantId, agency, { filter: "REFUSED" });
    check(log.rows.length === 2 && log.rows[1].sent?.Mobile === "12" && log.rows[1].reference === "A3", "the log shows what was sent");
    const corrected = await run(agency, { values: { Name: "Nobody", Mobile: "9800000103" }, externalId: "A3" });
    check(corrected.kept.id === wrong.kept.id && corrected.done.state === "DONE", "sent again with a right number it goes through, in the same row");
    check((await tryAgain(tenantId, agency, empty.kept.id)) === 1 && (await processNow(tenantId, empty.kept.id)).state === "REFUSED", "trying again without a change gives the same answer");
    const half = await run(agency, { values: { Name: "Cara", Mobile: "9800000104", Email: "not-an-email", Marks: "good" } });
    const cara = (half.done as any).outcome;
    check(cara.lead.result === "CREATED" && cara.lead.fields.find((field: any) => field.key === "email").outcome === "INVALID" && cara.lead.fields.find((field: any) => field.key === "custom:marks").outcome === "INVALID", "a wrong value beside a right number is left out and said so");

    // Numbers from abroad come without a plus from many systems; a column about the status or source decides nothing by itself.
    const abroad = await run(rival, { values: { Name: "Zoe", Mobile: "447911123456", Status: "Converted", Source: "Billboard" } }), zoe = await leadRow((abroad.done as any).outcome.lead.leadId);
    same([zoe.phone, zoe.source], ["+447911123456", "Rival"], "a number from abroad is understood, and the sender's own status and source aren't taken for ours");
    check(zoe.status !== "Converted" && zoe.status !== "CONVERTED", "its status is that of a new lead");

    // Characters the database can't keep don't lose the lead.
    const odd = await run(rival, { values: { "Na\0me": "Lia\0 \ud83d", Mobile: "9800000108", Remarks: "x".repeat(4999) + "\u{1F600}" }, externalId: "O\0dd", campaign: { campaign: "c\0" } });
    same([odd.done.state, (await leadRow((odd.done as any).outcome.lead.leadId)).name], ["DONE", "Lia"], "characters the database can't keep are taken out");

    // Test leads are kept to look at and make nothing.
    const test = await run(agency, { values: { Name: "Test", Phone: "9800000105" }, externalId: "T1", test: true });
    check(test.kept.status === "TEST" && !(await q(`select 1 from "Lead" where "tenantId" = $1 and phone = '+919800000105'`, [tenantId])).length, "a test lead makes nothing");
    const shown = await showSource(tenantId, agency);
    same(shown.counts, { received: 5, made: 4, again: 0, refused: 1, waiting: 0 }, "the counts leave test leads out");

    // A try-out says what would happen and leaves nothing behind.
    const before = await q(`select (select count(*) from "Lead" where "tenantId" = $1)::int as leads, (select count(*) from "Activity" where "tenantId" = $1)::int as acts, (select count(*) from "CaptureEvent" where "tenantId" = $1)::int as events, (select count(*) from "AssignmentLog" where "tenantId" = $1)::int as logs, (select count(*) from "Notification" where "tenantId" = $1)::int as news`, [tenantId]);
    const trial = await tryOut(await source(agency), { Name: "Dev", Mobile: "9800000106", Programme: "BBA", Mystery: "?" });
    check(trial.result === "CREATED" && trial.opportunity?.result === "CREATED" && !!trial.owner && trial.unmatched.join() === "Mystery", "a try-out shows the result, the owner and what isn't matched");
    check((await tryOut(await source(agency), { Name: "Asha", Mobile: "9800000101" })).result !== "CREATED" && (await tryOut(await source(agency), { Name: "x" })).result === "REFUSED", "also for somebody known and for a wrong one");
    same(await q(`select (select count(*) from "Lead" where "tenantId" = $1)::int as leads, (select count(*) from "Activity" where "tenantId" = $1)::int as acts, (select count(*) from "CaptureEvent" where "tenantId" = $1)::int as events, (select count(*) from "AssignmentLog" where "tenantId" = $1)::int as logs, (select count(*) from "Notification" where "tenantId" = $1)::int as news`, [tenantId]), before, "and leaves nothing behind");

    // The agency's system: what became of it, and nothing about the lead.
    const answer = async (values: Record<string, string>) => agencyAnswer(await source(agency), values);
    const created = await answer({ Name: "Eva", Mobile: "9800000107", "Lead ID": "S-1" });
    same([created.status, created.body.result, Object.keys(created.body).sort()], [201, "CREATED", ["message", "reference", "result"]], "a new lead: created, and only that");
    same((await answer({ Name: "Eva", Mobile: "9800000107", "Lead ID": "S-1" })).status, 200, "the same request again isn't made twice");
    const more = await answer({ Name: "Eva", Mobile: "9800000107", "Lead ID": "S-1", City: "Goa" });
    same([more.status, more.body.message], [200, "Lead updated"], "the same number with more in it is an update");
    const now = await source(agency);
    await updateSource(admin, agency, { name: now.name, isActive: true, connectionId: null, settings: { ...now.settings, answer: "EXISTS_ERROR" } }, now.version);
    const refused = await answer({ Name: "Eva", Mobile: "9800000107" });
    same([refused.status, refused.body.message], [409, "Lead already exists"], "the source has its own answer");
    same((await answer({ Name: "x" })).status, 422, "a wrong one is refused with the reason");
    await assert.rejects(updateSource(admin, agency, { name: "z", isActive: true, connectionId: null, settings: {} }, now.version), /SOURCE_STALE/); checks++;

    // The worker: what is due of every workspace, once, also when two run at the same time.
    const from = await source(rival);
    await runInWorkspace(tenantId, async () => { for (let at = 0; at < 12; at += 1) await keep(from, { values: { Name: `Row ${at}`, Phone: `98000002${String(at).padStart(2, "0")}` }, externalId: `file:1:${at}` }); });
    const both = await Promise.all([processDue({ tenantId, until: Date.now() + 20_000 }), processDue({ tenantId, until: Date.now() + 20_000 })]);
    check(both[0].done + both[1].done === 12 && (await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and name like 'Row %'`, [tenantId]))[0].n === 12, "two workers at once make each lead once");

    // A source that is removed: nothing more is taken, its log stays, and its name is free.
    const waiting = await keep(from, { values: { Name: "Late", Phone: "9800000301" } });
    await archiveSource(admin, rival);
    check((await processNow(tenantId, waiting.id)).state === "REFUSED" && (await sourceLog(tenantId, rival)).rows.length === 16, "a removed source takes nothing more and keeps its log");
    check(!(await listSources(tenantId)).some((item) => item.id === rival) && !!(await make({ name: "Rival" })), "and frees its name");

    // Another workspace sees none of it.
    check((await listSources(otherId)).length === 0 && !(await readSource(otherId, agency)) && (await sourceLog(otherId, agency)).rows.length === 0 && (await tryAgain(otherId, agency, null)) === 0, "another workspace has none of it");
    await assert.rejects(newSourceKey({ id: adminId, tenantId: otherId }, agency), /SOURCE_NOT_FOUND/); checks++;

    console.log(`lead-sources-smoke: ${checks} checks passed`);
  } finally {
    for (const id of tenants) await cleanUp(q, id);
  }
}

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
