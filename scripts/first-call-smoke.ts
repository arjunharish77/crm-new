/**
 * Local-only real-database check of first calls (docs/crm/FIRST_CONTACT_PLAN.md): what starts one, who is asked and in
 * which order, countdowns, accepting, results from the phone system, the tries, working hours, missed calls, the voice
 * bot's results, booked calls, and that nobody is called who shouldn't be. Temporary tenant; the dialler is a stand-in.
 * Run: tsx scripts/first-call-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { ruleSettings } from "../src/lib/first-call/rules";
import { createLeadForTenant, deleteLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { createOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { captureSettings } from "../src/lib/capture/settings";
import { runCapture } from "../src/lib/server/capture/capture";
import { firstCallBotEnded, firstCallHeard, freeForBotCall } from "../src/lib/server/first-call/calls";
import { advanceDue } from "../src/lib/server/first-call/engine";
import { acceptFirstCall, declineFirstCall, giveFirstCall, sayFirstCallResult, stopFirstCall } from "../src/lib/server/first-call/offers";
import { firstCallDetail } from "../src/lib/server/first-call/list";
import { bookedCallOver, offerBookedCall, studentCameBack } from "../src/lib/server/first-call/signals";
import { changeCalls } from "../src/lib/server/first-call/store";
import { dispatchVoiceBotCalls } from "../src/lib/server/voice-bot-calls";
import { restoreFromRecycleBin } from "../src/lib/server/recycle-bin";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { recordTelephonyCallEvent } from "../src/lib/server/telephony-webhook";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const dns = require("node:dns/promises");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool(), q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  process.env.APP_URL = "https://crm.smoke.invalid";
  const realLookup = dns.lookup;
  dns.lookup = (host: string, options?: unknown) => (String(host).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(host, options));
  let dialled = 0, works = true;
  setTelephonyTransportForTests(async () => { dialled++; return { status: 200, ok: true, headers: new Headers(), text: JSON.stringify({ msg: works ? "success" : "refused" }), truncated: false } as any; });

  const tenantId = randomUUID();
  try { await runInWorkspace(tenantId, async () => {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'First call check', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) { objects[name] = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]); }
    const role = async (permissions: object) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Role ${id.slice(0, 4)}`, permissions]); return id; };
    const all = { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write" } }, own = { recordAccess: "OWN", modules: { leads: "write", opportunities: "write" } };
    const adminRole = await role(all), repRole = await role(own), teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Admissions')`, [teamId, tenantId]);
    const person = async (name: string, roleId = repRole, team: string | null = teamId) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenantId, `${name}.${id.slice(0, 8)}@smoke.invalid`, name, roleId, team]); return id; };
    const adminId = await person("admin", adminRole, null), [anu, bala, chitra, dev] = [await person("anu"), await person("bala"), await person("chitra"), await person("dev")];
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: all } } as any, as = (id: string) => ({ id, tenantId, role: { permissions: own } }) as any;
    const leader = await person("leader", repRole, null);
    await q(`update "Team" set "leadId" = $2 where id = $1`, [teamId, leader]);
    const online = async (ids: string[], status = "ONLINE", minutes = 0) => { for (const id of ids) await q(`insert into "AgentAvailability" (id, "tenantId", "userId", status, "lastSeenAt", "lastStatusChangeAt") values ($1, $2, $3, $4, now() - make_interval(mins => $5), now() - interval '5 hours') on conflict ("tenantId", "userId") do update set status = excluded.status, "lastSeenAt" = excluded."lastSeenAt"`, [randomUUID(), tenantId, id, status, minutes]); };
    await saveTelephonySettingsForTenant(admin, {
      provider: "custom", customProviderName: "Check dialler", isActive: true, clickToCallUrl: "https://dialer.smoke.example/api", clickToCallMethod: "POST", clickToCallRequestType: "FORM", clickToCallTemplate: "to={{lead.phone.national}}&refid={{call.id}}",
      clickToCallResponseKeyword: "success", outboundCallerId: "8045000000", callUpdateFieldMap: { crmCallId: "refid", status: "status" }, callStatusMappings: [{ provider: "ANSWER", crm: "completed" }], callingQuietHours: { enabled: false },
    });

    // ---- helpers
    const allDay = { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", skipHolidays: false };
    const rule = async (settings: object, more: { starts?: string[]; module?: string; typeId?: string; conditions?: object[]; position?: number } = {}) => {
      const id = randomUUID();
      await q(`insert into "FirstCallRule" (id, "tenantId", name, "isActive", position, module, "opportunityTypeId", starts, conditions, settings) values ($1, $2, 'New ones', true, $3, $4, $5, $6, $7, $8)`,
        [id, tenantId, more.position ?? 0, more.module ?? "LEAD", more.typeId ?? null, more.starts ?? ["NEW"], JSON.stringify(more.conditions ?? []), JSON.stringify(ruleSettings.parse({ hours: allDay, people: { from: "TEAM", teamId, userIds: [], ownerFirst: true }, ...settings }))]);
      return id;
    };
    const noRules = () => q(`delete from "FirstCallRule" where "tenantId" = $1`, [tenantId]);
    const form = { id: adminId, tenantId, isTenantAdmin: true, changeSource: { kind: "WEB_FORM" as const, label: "Website" } } as any;
    let phone = 9800000000;
    const lead = async (values: object = {}, by: any = form) => (await createLeadForTenant(by, { name: "Asha Test", phone: String(++phone), source: "Website", ...values })).id as string;
    const call = async (leadId: string) => (await q(`select * from "FirstCall" where "leadId" = $1 order by "createdAt" desc limit 1`, [leadId]))[0];
    const offers = async (leadId: string, status = "OPEN") => (await q(`select o.* from "FirstCallOffer" o join "FirstCall" f on f.id = o."firstCallId" where f."leadId" = $1 and o.status = $2 order by o."offeredAt"`, [leadId, status]));
    const until = async (test: () => Promise<unknown>, label: string) => { for (let round = 0; round < 60; round++) { if (await test()) { checks++; return; } await new Promise((done) => setTimeout(done, 50)); } assert.fail(label); };
    // The next look happens now: a countdown that ran out, a try that is due.
    const due = async (leadId: string) => { await q(`update "FirstCall" set "nextAt" = now() - interval '1 second' where "leadId" = $1 and "endedAt" is null`, [leadId]); await q(`update "FirstCallOffer" set "expiresAt" = now() - interval '1 second' where "firstCallId" in (select id from "FirstCall" where "leadId" = $1) and status = 'OPEN' and "expiresAt" is not null`, [leadId]); return advanceDue(); };
    const outcome = async (leadId: string, status: string, metadata: object = {}) => { const row = (await q(`select * from "TelephonyCallLog" where "leadId" = $1 order by "createdAt" desc limit 1`, [leadId]))[0]; await recordTelephonyCallEvent(tenantId, { provider: row.provider, callId: row.callId, status, endedAt: new Date().toISOString(), metadata }); };
    const clear = () => changeCalls(tenantId, async (tx) => {
      await tx.query(`update "FirstCallOffer" set status = 'GONE' where "tenantId" = $1 and status = 'OPEN'`, [tenantId]);
      await tx.query(`update "FirstCall" set status = 'ENDED', "endedAt" = now(), "endReason" = 'STOPPED', "nextAt" = null where "tenantId" = $1 and "endedAt" is null`, [tenantId]);
      // Everybody has hung up.
      await tx.query(`update "TelephonyCallLog" set status = 'completed', "endedAt" = now() where "tenantId" = $1 and "endedAt" is null`, [tenantId]);
    });

    // ---- nothing without a rule
    await online([anu, bala, chitra]);
    const quiet = await lead();
    check(!(await call(quiet)), "without a rule nothing starts");

    // ---- one by one, then everyone
    await rule({ turns: 2 });
    const first = await lead({ ownerId: undefined });
    await until(async () => (await offers(first)).length === 1, "the first person is asked at once");
    const [offer] = await offers(first);
    check(offer.kind === "TURN" && offer.expiresAt && (await call(first)).status === "OFFERING", "with a countdown");
    // Written just after the offer, not together with it.
    const notice = () => q(`select * from "Notification" where id::text = $1`, [offer.id]);
    await until(async () => (await notice()).length === 1, "the person is told");
    const told = await notice();
    check(told.length === 1 && told[0].userId === offer.userId && told[0].data.type === "FIRST_CALL" && !/Asha/.test(told[0].title + told[0].message), "they are told in the CRM, without a name");
    await due(first);
    same((await offers(first, "MISSED")).map((one) => one.userId), [offer.userId], "a countdown that ran out is a missed offer");
    check((await q(`select "isRead" from "Notification" where id::text = $1`, [offer.id]))[0].isRead, "and its alert is over");
    const [second] = await offers(first);
    check(second && second.userId !== offer.userId, "somebody else is asked next");
    await declineFirstCall(as(second.userId), (await call(first)).id);
    await due(first);
    const everyone = await offers(first);
    check(everyone.every((one) => one.kind === "ALL" && !one.expiresAt) && everyone.length === 2 && !everyone.some((one) => one.userId === second.userId), "after two people everyone who is free is asked, not the one who said no");
    const [one, two] = everyone, both = await Promise.allSettled([acceptFirstCall(as(one.userId), (await call(first)).id), acceptFirstCall(as(two.userId), (await call(first)).id)]);
    same(both.map((result) => result.status).sort(), ["fulfilled", "rejected"], `two who accept together: one gets it (${both.map((result) => (result.status === "rejected" ? result.reason.message : "ok")).join("; ")})`);
    same(dialled, 1, "and one call is started");
    let now = await call(first);
    check(now.status === "CALLING" && now.callLogId && now.calls === 1 && now.firstTakenAt, "the call is on");
    same((await q(`select "ownerId" from "Lead" where id = $1`, [first]))[0].ownerId, now.takenBy, "whoever took it owns the lead");
    check((await q(`select 1 from "AssignmentLog" where "entityId" = $1 and "assignedToId" = $2`, [first, now.takenBy])).length > 0, "the change of owner is in the history");
    same((await offers(first)).length, 0, "nobody is asked any more");

    // While they are on a call they aren't asked.
    const busy = now.takenBy, other = await lead();
    await until(async () => (await offers(other)).length === 1, "the next student is offered");
    check((await offers(other))[0].userId !== busy, "not to somebody who is on a call");
    await clear();

    // ---- results and tries
    await noRules(); await online([bala, chitra, dev], "OFFLINE"); await online([anu]);
    await rule({ order: "TURNS", tries: [{ minutes: 5 }, { minutes: 60 }] });
    const tried = await lead();
    await until(async () => (await offers(tried)).length === 1, "asked");
    await acceptFirstCall(as(anu), (await call(tried)).id);
    await outcome(tried, "no-answer", { outcomeReason: "CUSTOMER_NO_ANSWER" });
    now = await call(tried);
    const wait = (new Date(now.nextAt).getTime() - Date.now()) / 60_000;
    check(now.status === "WAITING" && now.tryNo === 1 && wait > 4 && wait < 6, "nobody answered: the next try in five minutes");
    await due(tried);
    same((await offers(tried)).map((o) => o.userId), [anu], "the one who called them last is asked first");
    await acceptFirstCall(as(anu), now.id); await outcome(tried, "busy");
    same((await call(tried)).tryNo, 2, "a busy line is a try as well");
    await studentCameBack(tenantId, tried, "REPLIED");
    now = await call(tried);
    check(now.status === "ENDED" && now.endReason === "REPLIED" && now.calls === 2, "a reply ends the tries");

    const reachedLead = await lead();
    await until(async () => (await offers(reachedLead)).length === 1, "asked");
    await studentCameBack(tenantId, reachedLead, "REPLIED");
    check(!(await call(reachedLead)).endedAt, "a reply before the first call doesn't take the call away");
    await acceptFirstCall(as(anu), (await call(reachedLead)).id); await outcome(reachedLead, "completed");
    now = await call(reachedLead);
    same([now.endReason, now.reachedBy], ["REACHED", anu], "answered: done");

    const last = await lead();
    await until(async () => (await offers(last)).length === 1, "asked");
    for (let round = 0; round < 3; round++) { if (round) await due(last); await acceptFirstCall(as(anu), (await call(last)).id); await outcome(last, "no-answer"); }
    same([(await call(last)).endReason, (await call(last)).calls], ["NO_ANSWER", 3], "after the last try it ends");

    // The person's own phone, or the phone system, failed: that is no try.
    const mine = await lead();
    await until(async () => (await offers(mine)).length === 1, "asked");
    await acceptFirstCall(as(anu), (await call(mine)).id); await outcome(mine, "no-answer", { outcomeReason: "AGENT_NOT_REACHED" });
    now = await call(mine);
    same([now.status, now.tryNo, now.calls], ["OFFERING", 0, 0], "they didn't pick up their own phone: the student wasn't tried");
    await clear();
    works = false;
    const refused = await lead();
    await until(async () => (await offers(refused)).length === 1, "asked");
    await assert.rejects(acceptFirstCall(as(anu), (await call(refused)).id), /phone system/); checks++;
    same([(await call(refused)).status, (await call(refused)).tryNo], ["OFFERING", 0], "the phone system refused: somebody else is asked");
    works = true; await clear();

    // The same end told twice, by the phone system or by the person and then the phone system, is one try.
    const twice = await lead();
    await until(async () => (await offers(twice)).length === 1, "asked");
    await acceptFirstCall(as(anu), (await call(twice)).id);
    const log = (await q(`select * from "TelephonyCallLog" where "leadId" = $1`, [twice]))[0], again = { id: String(log.id), direction: "OUTBOUND", status: "no-answer", agentId: anu, leadId: twice, metadata: {} };
    await Promise.all([firstCallHeard(tenantId, again, false), firstCallHeard(tenantId, again, false)]);
    same([(await call(twice)).status, (await call(twice)).tryNo, (await call(twice)).calls], ["WAITING", 1, 1], "an end that is told twice uses one try");
    await clear();
    const said = await lead();
    await until(async () => (await offers(said)).length === 1, "asked");
    await acceptFirstCall(as(anu), (await call(said)).id); await sayFirstCallResult(as(anu), (await call(said)).id, false); await outcome(said, "no-answer");
    same([(await call(said)).tryNo, (await call(said)).calls], [1, 1], "nor does the phone system's word after the person's own");
    // Somebody's own call that never began leaves the planned try as it was.
    const planned = new Date((await call(said)).nextAt).getTime();
    await recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "own-0", direction: "OUTBOUND", status: "dialing", leadId: said, agentId: dev, toNumber: "+919800000998" }, as(dev));
    await recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "own-0", status: "no-answer", endedAt: new Date().toISOString(), metadata: { outcomeReason: "AGENT_NOT_REACHED" } });
    same([(await call(said)).status, new Date((await call(said)).nextAt).getTime()], ["WAITING", planned], "a call that never began leaves the next try at its time");
    await clear();

    // With Plivo: a caller without a phone number isn't a student who didn't answer.
    const setting = (await q(`select id, config from "IntegrationSetting" where "tenantId" = $1 and type = 'TELEPHONY'`, [tenantId]))[0];
    await q(`update "IntegrationSetting" set config = config || '{"provider":"plivo"}'::jsonb where id = $1`, [setting.id]);
    const unphoned = await lead();
    await until(async () => (await offers(unphoned)).length === 1, "asked");
    await assert.rejects(acceptFirstCall(as(anu), (await call(unphoned)).id), /no phone number/); checks++;
    same([(await call(unphoned)).status, (await call(unphoned)).tryNo, (await call(unphoned)).calls], ["OFFERING", 0, 0], "a caller without a phone number isn't a try");
    await clear();
    await q(`update "User" set phone = '+919811100011' where id = $1`, [anu]);
    const odd = await lead();
    await until(async () => (await offers(odd)).length === 1, "asked");
    await q(`update "Lead" set phone = '12', "phoneCountryCode" = null, "phoneNational" = null where id = $1`, [odd]);
    await assert.rejects(acceptFirstCall({ ...as(anu), phone: "+919811100011" } as any, (await call(odd)).id), /number/); checks++;
    same((await call(odd)).endReason, "CANNOT_CALL", "a number that can't be called ends it");
    await q(`update "IntegrationSetting" set config = $2 where id = $1`, [setting.id, setting.config]);
    await clear();

    // ---- who isn't asked
    await online([anu], "ONLINE", 30);
    const nobody = await lead();
    await until(async () => (await call(nobody))?.awayToldAt, "somebody who is away is only told");
    same((await offers(nobody)).length, 0, "and not asked");
    await q(`update "FirstCall" set "trySince" = now() - interval '11 minutes' where "leadId" = $1`, [nobody]);
    await due(nobody);
    check((await call(nobody)).managerToldAt && (await q(`select 1 from "Notification" where "userId" = $1 and data->>'type' = 'FIRST_CALL_WAITING'`, [leader])).length === 1, "the team's lead hears of it after ten minutes");
    await giveFirstCall(as(leader), (await call(nobody)).id, bala);
    same((await offers(nobody)).map((o) => [o.userId, o.kind, o.givenBy]), [[bala, "GIVEN", leader]], "and can give it to somebody");
    await assert.rejects(acceptFirstCall(as(dev), (await call(nobody)).id), /Somebody else/); checks++;
    await stopFirstCall(as(leader), (await call(nobody)).id, "Called from my own phone");
    same([(await call(nobody)).endReason, (await call(nobody)).endedBy], ["STOPPED", leader], "or stop it");

    // ---- the manager hears of it while people are still being asked, and a week later it is over
    await online([anu, bala]);
    const slow = await lead();
    await until(async () => (await offers(slow)).length === 1, "asked");
    await q(`update "FirstCall" set "trySince" = now() - interval '11 minutes', "nextAt" = now() where "leadId" = $1`, [slow]);
    await advanceDue();
    check((await call(slow)).managerToldAt && (await offers(slow)).length === 1, "the manager is told while somebody still has time to accept");
    await q(`update "FirstCall" set "plannedAt" = now() - interval '8 days', "trySince" = now() where "leadId" = $1`, [slow]); await due(slow);
    same((await call(slow)).endReason, "TOO_OLD", "nobody took it for a week: over, also when every day began anew");
    await online([bala], "OFFLINE");

    // ---- records that end it
    await online([anu]);
    const closed = await lead();
    await until(async () => (await offers(closed)).length === 1, "asked");
    await q(`update "Lead" set status = 'LOST' where id = $1`, [closed]); const before = dialled;
    await assert.rejects(acceptFirstCall(as(anu), (await call(closed)).id), /closed/); checks++;
    same([(await call(closed)).endReason, dialled], ["CLOSED", before], "lost while somebody was asked: accepting doesn't call them");
    const busyWith = await lead(), next = await lead();
    await until(async () => (await offers(busyWith)).length + (await offers(next)).length === 1, "asked for one of them");
    const [now1, now2] = (await offers(busyWith)).length ? [busyWith, next] : [next, busyWith];
    await acceptFirstCall(as(anu), (await call(now1)).id);
    await giveFirstCall(as(leader), (await call(now2)).id, anu);
    await assert.rejects(acceptFirstCall(as(anu), (await call(now2)).id), /already on a first call/); checks++;
    await clear();
    const lost = await lead();
    await until(async () => (await offers(lost)).length === 1, "asked");
    await q(`update "Lead" set status = 'LOST' where id = $1`, [lost]); await due(lost);
    same((await call(lost)).endReason, "CLOSED", "a lost lead isn't called");
    const never = await lead();
    await until(async () => (await offers(never)).length === 1, "asked");
    await q(`update "Lead" set "doNotCall" = true where id = $1`, [never]); await due(never);
    same((await call(never)).endReason, "CANNOT_CALL", "nor one who must not be called");
    const silent = await lead({ phone: null, email: "silent@example.test" });
    await until(async () => (await call(silent))?.endReason === "CANNOT_CALL", "nor one without a phone number");

    // ---- what starts one
    await noRules(); await rule({}, { conditions: [{ field: "source", operator: "equals", value: "Expo" }] });
    check(!(await call(await lead())), "a rule for another source doesn't fit");
    check(await call(await lead({ source: "Expo" })), "the rule's own source does");
    check(!(await call(await lead({ source: "Expo" }, admin))), "a lead typed in by staff doesn't start one");
    check(!(await call(await lead({ source: "Expo" }, { ...form, bulkCreate: true }))), "nor does a file");
    await clear(); await noRules(); await rule({}, { starts: ["TYPED_IN"] });
    check(await call(await lead({}, admin)), "unless the rule says so");
    await clear(); await noRules(); await rule({}, { starts: ["REPEAT"] });
    const came = await lead({ email: "again@example.test" });
    check(!(await call(came)), "a rule for repeats leaves new ones alone");
    await runCapture({ actor: { id: adminId, tenantId, changeSource: { kind: "WEB_FORM", label: "Website" } } as any, origin: { way: "FORM" } as any, settings: captureSettings.parse({}), lead: { values: { name: "Asha Test", email: "again@example.test" } }, answer: () => ({}) } as any);
    check((await call(came))?.start === "REPEAT", "somebody who comes in again is called");
    await clear();

    // ---- a lead and its opportunity: one call
    await noRules();
    const typeId = randomUUID(), stageId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [stageId, tenantId, typeId]);
    await rule({}); await rule({}, { module: "OPPORTUNITY", typeId, position: 1 });
    const pair = await lead();
    const made = await createOpportunityForTenant(form, { title: "Admission", leadId: pair, opportunityTypeId: typeId, stageId });
    same((await q(`select "opportunityId" from "FirstCall" where "leadId" = $1`, [pair])).map((row) => row.opportunityId), [made.id], "a lead and its opportunity are one call");
    await clear(); await noRules(); await rule({}, { module: "OPPORTUNITY", typeId });
    const known = await lead();
    check(!(await call(known)), "a rule for opportunities leaves leads alone");
    const deal = await createOpportunityForTenant(form, { title: "Admission", leadId: known, opportunityTypeId: typeId, stageId });
    await until(async () => (await offers(known)).length === 1, "a new opportunity is offered");
    // Theirs to call without being able to open the record.
    await acceptFirstCall(as(anu), (await call(known)).id);
    same((await q(`select "ownerId" from "Opportunity" where id = $1`, [deal.id]))[0].ownerId, anu, "the opportunity's owner changes, for a rule about opportunities");
    await clear();

    // ---- the phone rings by itself
    await noRules(); await rule({ how: "RING" }); await online([anu]);
    const rung = await lead();
    await until(async () => (await call(rung))?.callLogId, "their phone rings without a click");
    now = await call(rung);
    same([now.status, (await offers(rung))[0].kind, now.calls], ["RINGING", "RING", 0], "it isn't taken before they pick up");
    await outcome(rung, "no-answer", { outcomeReason: "AGENT_NOT_REACHED" });
    same([(await call(rung)).status, (await offers(rung, "MISSED")).length], ["OFFERING", 1], "they didn't pick up: the next one");
    await clear();
    const answered = await lead();
    await until(async () => (await call(answered))?.callLogId, "rings");
    const ringing = (await q(`select * from "TelephonyCallLog" where "leadId" = $1`, [answered]))[0];
    await recordTelephonyCallEvent(tenantId, { provider: ringing.provider, callId: ringing.callId, status: "answered" });
    same([(await call(answered)).status, (await call(answered)).takenBy], ["CALLING", anu], "picked up: they have it");
    await outcome(answered, "completed");
    same((await call(answered)).endReason, "REACHED", "and spoke to them");

    // ---- working hours
    await noRules();
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", weekday: "short" }).format(new Date()), today = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts);
    await rule({ hours: { days: [(today + 2) % 7], start: "09:00", end: "10:00", skipHolidays: false } });
    const night = await lead();
    await until(async () => (await call(night))?.trySince > new Date(), "outside working hours it waits");
    now = await call(night);
    check(now.status === "WAITING" && new Date(now.nextAt).toISOString().slice(11, 16) === "03:30" && (await offers(night)).length === 0, "until the next opening, nine in the morning");
    check(new Date(now.openSince) > new Date(), "the night doesn't count as waiting");
    await clear();

    // ---- somebody calls from the lead's page
    await noRules(); await rule({}); const byHand = await lead();
    await until(async () => (await offers(byHand)).length === 1, "asked");
    await recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "own-1", direction: "OUTBOUND", status: "dialing", leadId: byHand, agentId: dev, toNumber: "+919800000999" }, as(dev));
    same([(await call(byHand)).status, (await call(byHand)).takenBy, (await offers(byHand)).length], ["CALLING", dev, 0], "a call from the lead's page counts, and nobody else is asked");
    await clear();

    // ---- missed calls
    await noRules(); const caller = await lead();
    await rule({ unknownCallers: true }, { starts: ["MISSED_CALL"] });
    const number = (await q(`select phone from "Lead" where id = $1`, [caller]))[0].phone;
    await recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "in-1", direction: "INBOUND", status: "missed", fromNumber: number, toNumber: "8045000000", leadId: caller });
    same((await call(caller))?.start, "MISSED_CALL", "a missed call is called back");
    await recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "in-2", direction: "INBOUND", status: "missed", fromNumber: "+919811111111", toNumber: "8045000000" });
    const stranger = (await q(`select * from "Lead" where "tenantId" = $1 and phone = '+919811111111'`, [tenantId]))[0];
    check(stranger && stranger.source === "Missed call" && (await call(stranger.id))?.start === "MISSED_CALL", "an unknown number becomes a lead first");
    check((await q(`select "leadId" from "TelephonyCallLog" where "callId" = 'in-2'`))[0].leadId === stranger.id, "and the call is on it");
    await clear();

    // ---- the voice bot first
    await noRules(); const botId = randomUUID();
    await q(`insert into "VoiceBot" (id, "tenantId", name, status, config, "createdBy") values ($1, $2, 'Bot', 'LIVE', '{}', $3)`, [botId, tenantId, adminId]);
    await rule({ how: "BOT", bot: { id: botId, then: "CONNECT", message: { whatsapp: null, sms: null } } });
    const botLead = async (label: string) => { const id = await lead(); await until(async () => (await call(id))?.voiceBotCallId, label); return id; };
    const wants = await botLead("the bot's call waits in its queue");
    same((await freeForBotCall(tenantId, (await call(wants)).voiceBotCallId)).map((p) => p.id), [anu], "somebody free can take over during the call");
    await firstCallBotEnded(tenantId, (await call(wants)).voiceBotCallId, { status: "COMPLETED", outcome: "interested", blockedReason: null, summary: "Wants to know the fees." });
    await due(wants);
    now = await call(wants);
    check(now.botNotes.summary === "Wants to know the fees." && (await offers(wants)).length === 1, "interested: offered to a person with the bot's notes");
    await clear();
    const no = await botLead("queued");
    await firstCallBotEnded(tenantId, (await call(no)).voiceBotCallId, { status: "COMPLETED", outcome: "not_interested", blockedReason: null });
    same((await call(no)).endReason, "NOT_INTERESTED", "not interested: over");
    const connected = await botLead("queued");
    await firstCallBotEnded(tenantId, (await call(connected)).voiceBotCallId, { status: "COMPLETED", outcome: "transferred", blockedReason: null, connectedUserId: anu });
    same([(await call(connected)).endReason, (await call(connected)).reachedBy], ["REACHED", anu], "connected during the call: reached");
    const unanswered = await botLead("queued");
    await firstCallBotEnded(tenantId, (await call(unanswered)).voiceBotCallId, { status: "NO_ANSWER", outcome: "NO_ANSWER", blockedReason: null });
    same([(await call(unanswered)).status, (await call(unanswered)).tryNo], ["WAITING", 1], "the bot wasn't answered: people go on with the tries");
    const refusedBot = await botLead("queued");
    await firstCallBotEnded(tenantId, (await call(refusedBot)).voiceBotCallId, { status: "FAILED", outcome: "FAILED", blockedReason: null });
    same([(await call(refusedBot)).status, (await call(refusedBot)).tryNo], ["OFFERING", 0], "the bot's call failed: people at once, and no try is used");
    await clear();
    const abroad = await lead({ phone: "+447400123456" });
    await until(async () => (await call(abroad))?.status === "OFFERING", "a number the bot may not call: people do, at once");
    same((await q(`select status, "blockedReason" from "VoiceBotCall" where "leadId" = $1`, [abroad])).map((row) => [row.status, row.blockedReason]), [["BLOCKED", "OTHER_COUNTRY"]], "and the bot's list says why it didn't");
    await clear();
    await q(`update "VoiceBot" set config = '{"calling":{"days":[0,1,2,3,4,5,6],"start":"00:00","end":"23:59","skipHolidays":false},"dailyLimit":1000,"retries":{"attempts":3,"gapsMinutes":[120,1440]}}' where id = $1`, [botId]);
    // Refused only when it is about to be dialled: the lead's number was changed meanwhile, or the bot's countries.
    await q(`update "VoiceBotCall" set status = 'CANCELLED' where "tenantId" = $1 and status = 'QUEUED'`, [tenantId]);
    const changed = await botLead("queued");
    await q(`update "VoiceBotCall" set phone = '+447400123456' where "leadId" = $1`, [changed]);
    await dispatchVoiceBotCalls({ tenantId, place: async () => undefined });
    same((await call(changed)).status, "OFFERING", "refused just before dialling: people do, at once");
    await clear();
    // The day's minutes of outgoing bot calls are used up.
    const ranOut = await botLead("queued while there were minutes left");
    await q(`insert into "VoiceBotCall" (id, "tenantId", "botId", trigger, status, phone, "dialedAt", "answeredAt", "endedAt", "durationSeconds", "processedAt") values ('used-' || $1, $1, $2, 'MANUAL', 'COMPLETED', '+919811111111', now(), now(), now(), 36000, now())`, [tenantId, botId]);
    await dispatchVoiceBotCalls({ tenantId, place: async () => undefined });
    same([(await call(ranOut)).status, (await q(`select status, "blockedReason" from "VoiceBotCall" where "leadId" = $1`, [ranOut])).map((row) => [row.status, row.blockedReason])], ["OFFERING", [["BLOCKED", "MINUTES_USED"]]], "the minutes ran out while the bot's call waited: people do, at once, and the bot doesn't call tomorrow");
    await clear();
    const usedUp = await lead();
    await until(async () => (await call(usedUp))?.status === "OFFERING", "with the minutes used up the bot isn't asked at all: people do, at once");
    same((await q(`select id from "VoiceBotCall" where "leadId" = $1`, [usedUp])).length, 0, "and no bot call is left waiting");
    await clear();
    await q(`delete from "VoiceBotCall" where id = 'used-' || $1`, [tenantId]);
    const late = await botLead("queued"), lateBot = (await call(late)).voiceBotCallId;
    await due(late);
    same((await call(late)).status, "BOT", "a queued bot call has some minutes to begin");
    await q(`update "FirstCall" set "trySince" = now() - interval '11 minutes' where "leadId" = $1`, [late]); await due(late);
    same([(await offers(late)).length, (await q(`select status from "VoiceBotCall" where id = $1`, [lateBot]))[0].status], [1, "CANCELLED"], "it didn't begin: people do it, and the bot doesn't call as well");
    await clear();
    const paused = await botLead("queued");
    await q(`update "VoiceBot" set status = 'PAUSED' where id = $1`, [botId]); await due(paused);
    same((await offers(paused)).length, 1, "the bot was paused: people do it");
    await clear();
    const atOnce = await lead();
    await until(async () => (await call(atOnce))?.status === "OFFERING", "a paused bot isn't asked at all");
    await clear();
    await q(`update "VoiceBot" set status = 'DRAFT' where id = $1`, [botId]);
    const cannot = await lead();
    await until(async () => (await call(cannot))?.status === "OFFERING", "a bot that can't call: people do");
    await clear();

    // ---- booked calls
    await noRules(); const booker = await lead();
    check(await offerBookedCall(tenantId, { leadId: booker, opportunityId: null, userId: bala, bookingId: "b1" }), "a booked call is offered without any rule");
    same((await offers(booker)).map((o) => [o.userId, o.kind]), [[bala, "GIVEN"]], "to the person who was booked");
    await due(booker);
    same((await offers(booker)).map((o) => o.userId), [anu], "and to a colleague who is there when they don't take it");
    await bookedCallOver(tenantId, "b1", "The booking was cancelled.");
    same([(await call(booker)).endReason, (await offers(booker)).length], ["CLOSED", 0], "the booking was cancelled: nobody calls");
    // Booked with another number than the lead's: that one is called, and is the only one shown.
    const bookingId = randomUUID();
    await q(`insert into "Booking" (id, "tenantId", "userId", "leadId", kind, "startsAt", "endsAt", name, phone, "timeZone", "tokenHash", "bookedBy") values ($1, $2, $3, $4, 'PHONE', now(), now() + interval '15 minutes', 'Asha Test', '+919822222222', 'Asia/Kolkata', $1, 'STAFF')`, [bookingId, tenantId, anu, booker]);
    await offerBookedCall(tenantId, { leadId: booker, opportunityId: null, userId: anu, bookingId });
    await acceptFirstCall(as(anu), (await call(booker)).id);
    same((await q(`select "toNumber" from "TelephonyCallLog" where "leadId" = $1 order by "createdAt" desc limit 1`, [booker]))[0].toNumber, "+919822222222", "the number they booked with is called");
    same((await firstCallDetail(as(anu), (await call(booker)).id)).call.phone, "+919822222222", "and is the one that is shown");
    await clear();
    await offerBookedCall(tenantId, { leadId: booker, opportunityId: null, userId: anu, bookingId: "b2" });
    const shown = await runInWorkspace(randomUUID(), () => q(`select count(*)::int as n from "FirstCall" where "tenantId" = $1 and "endedAt" is null`, [tenantId]));
    same(shown[0].n, 1, "one student, one first call");
    check((await advanceDue()).failed === 0, "the round has no failures");
    // Deleted while somebody is asked, and restored: the first call comes back ended.
    const boss = { ...admin, role: { permissions: { recordAccess: "ALL", modules: { admin: "full", leads: "full", opportunities: "full" } } } };
    same((await deleteLeadsForTenant(boss, [booker])).deleted, 1, "a lead with an open first call can be deleted");
    same((await q(`select count(*)::int as n from "FirstCall" where "leadId" = $1`, [booker]))[0].n, 0, "its first calls go with it");
    const [{ id: binId }] = await q(`select id from "RecycleBinItem" where "tenantId" = $1 and "recordId" = $2`, [tenantId, booker]);
    same(await restoreFromRecycleBin(boss, [binId]), { restored: 1, failed: [] }, "and it can be restored");
    same((await q(`select count(*)::int as n, count(*) filter (where "endedAt" is null)::int as open from "FirstCall" where "leadId" = $1`, [booker])).map((r) => [Number(r.n) > 0, r.open]), [[true, 0]], "with its first calls, none of them open");
  }); } finally {
    setTelephonyTransportForTests(null);
    dns.lookup = realLookup;
    // Several passes, so that rows go in the order of their references whatever the order of the tables.
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => String(row.table_name));
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
  console.log(`first-call-smoke: ${checks} checks passed`);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
