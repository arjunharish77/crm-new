/**
 * Local-only real-database check of the automatic dialler in call campaigns (docs/crm/FIRST_CONTACT_PLAN.md, decision 6;
 * src/lib/server/campaign-dialler.ts): nobody is dialled before a run, or while the agent is offline, on a call, asked for
 * a first call, or owes an outcome; one run per agent; people who can't be called are skipped with the reason; a phone
 * system that fails; PREVIEW and a workspace without a phone system; a campaign that is paused, finished or a bot's;
 * hidden numbers; the settings with their audit line. The dialler is a stand-in: no call is made. Temporary tenants.
 * Run: tsx scripts/campaign-dialler-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import type { RunAnswer, RunRequest } from "../src/lib/campaign-dialler";
import { middayZone } from "./lib/midday-zone";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createCallCampaignForTenant, getNextCampaignCallForAgent, updateCallCampaignForTenant } from "../src/lib/server/call-campaigns";
import { campaignRunStep, phoneSystem } from "../src/lib/server/campaign-dialler";
import { logCallDispositionForTenant } from "../src/lib/server/dispositions";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { recordTelephonyCallEvent } from "../src/lib/server/telephony-webhook";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const dnsPromises = require("node:dns/promises");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  process.env.APP_URL = "https://crm.smoke.invalid";
  // The stand-in's address is looked up when the settings are saved; nothing goes out.
  const realLookup = dnsPromises.lookup;
  dnsPromises.lookup = (hostname: string, options?: unknown) => (String(hostname).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(hostname, options));
  const sent: string[] = [];
  let phoneWorks = true, onDial: (() => Promise<void>) | null = null;
  setTelephonyTransportForTests(async (_url, init) => {
    sent.push(String(init.body)); await onDial?.();
    return { status: phoneWorks ? 200 : 500, ok: phoneWorks, headers: new Headers(), text: phoneWorks ? '{"msg":"success"}' : "down", truncated: false } as any;
  });

  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Campaign dialler check', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: middayZone(), defaultPhoneCountry: "IN" } }]);
    const objects: Record<string, string> = {};
    for (const name of ["lead", "opportunity", "activity"]) { objects[name] = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]); }
    const role = async (name: string, permissions: object) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, name, permissions]); return { id, permissions }; };
    const adminRole = await role("Admin", { recordAccess: "ALL", modules: { admin: "full" } }), agentRole = await role("Agent", { recordAccess: "OWN" });
    const person = async (name: string, of: { id: string; permissions: object }, teamId: string | null = null) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`, [id, tenantId, `dialler.${id.slice(0, 8)}@smoke.invalid`, name, of.id, teamId]);
      return { id, tenantId, isTenantAdmin: of === adminRole, role: { permissions: of.permissions } } as any;
    };
    const teamId = randomUUID(); await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Counsellors')`, [teamId, tenantId]);
    const admin = await person("Admin", adminRole), agent = await person("Agent", agentRole, teamId), outsider = await person("Outsider", agentRole);
    const as = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: null }, work);
    let number = 0;
    const lead = async (name: string, change: { phone?: string | null; ownerId?: string; doNotCall?: boolean } = {}) => {
      const id = randomUUID(), national = `98000${String(10_000 + number++)}`, phone = change.phone === undefined ? `+91${national}` : change.phone;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "doNotCall", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`, [id, tenantId, objects.lead, name, phone, phone && "91", phone && national, change.ownerId ?? agent.id, !!change.doNotCall]);
      return id;
    };
    const settings = (change: Record<string, unknown> = {}) => as(admin, () => saveTelephonySettingsForTenant(admin, {
      provider: "custom", customProviderName: "Stand-in", isActive: true, clickToCallUrl: "https://dialer.smoke.example/api/call", clickToCallMethod: "POST", clickToCallRequestType: "FORM",
      clickToCallTemplate: "customer={{lead.phone.national}}&call={{call.id}}", clickToCallResponseKeyword: "success", outboundCallerId: "8045000000", inboundNumber: "8045000000", callingQuietHours: { enabled: false }, ...change,
    }));
    const group = randomUUID(), outcome = randomUUID();
    await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Calls')`, [group, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name) values ($1, $2, $3, 'Spoke')`, [outcome, tenantId, group]);
    const online = (user: any, status: string) => q(`insert into "AgentAvailability" (id, "tenantId", "userId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, now(), now()) on conflict ("tenantId", "userId") do update set status = excluded.status`, [randomUUID(), tenantId, user.id, status]);

    // The settings.
    const make = (input: Record<string, unknown>, people: string[] = []) => as(admin, async () => {
      const made = await createCallCampaignForTenant(admin, { name: "Campaign", ...input });
      for (const id of people) await q(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", "createdAt") values ($1, $2, $3, $4, clock_timestamp())`, [randomUUID(), tenantId, made.id, id]);
      return (await updateCallCampaignForTenant(admin, made.id, { status: "ACTIVE" })).id as string;
    });
    const plain = await make({}, [await lead("By hand")]);
    same(await q(`select dialler, "diallerPause" from "CallCampaign" where id = $1`, [plain]), [{ dialler: "MANUAL", diallerPause: 10 }], "a campaign stays one at a time unless it is chosen");
    await assert.rejects(make({ dialler: "AUTO", diallerPause: 301 }), /CAMPAIGN_DIALLER_INVALID/); checks++;
    await as(admin, () => updateCallCampaignForTenant(admin, plain, { dialler: "AUTO", diallerPause: 45 }));
    const [audit] = await q(`select before, after from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'UPDATE' order by "createdAt" desc limit 1`, [tenantId, plain]);
    check(audit.before.dialler === "MANUAL" && audit.after.dialler === "AUTO" && audit.after.diallerPause === 45, "the change is in the audit log, before and after");
    await as(admin, () => updateCallCampaignForTenant(admin, plain, { dialler: "MANUAL" }));

    const step = (campaignId: string, run: string, request: RunRequest, user = agent) => as(user, () => campaignRunStep(user, campaignId, run, request)) as Promise<RunAnswer<any>>;
    const is = async <K extends RunAnswer["is"]>(asked: Promise<RunAnswer<any>>, kind: K, label: string) => { const answer = await asked; same(answer.is, kind, `${label}: ${JSON.stringify(answer)}`); return answer as Extract<RunAnswer<any>, { is: K }>; };
    const member = async (id: string) => (await q(`select * from "CallCampaignMember" where id = $1`, [id]))[0];
    const memberOf = async (campaignId: string, leadId: string) => (await q(`select * from "CallCampaignMember" where "campaignId" = $1 and "leadId" = $2`, [campaignId, leadId]))[0];
    const ended = async (callLogId: string, status = "completed") => { const [log] = await q(`select "callId", provider from "TelephonyCallLog" where id = $1`, [callLogId]); await as(admin, () => recordTelephonyCallEvent(tenantId, { provider: log.provider, callId: log.callId, status, duration: 40, endedAt: new Date().toISOString() })); };
    const saveOutcome = (campaignMemberId: string, callLogId: string | null) => as(agent, () => logCallDispositionForTenant(agent, { dispositionOutcomeId: outcome, campaignMemberId, callLogId } as any));

    // Without a phone system the next person's details open instead, and the agent dials.
    const asha = await lead("Asha"), blocked = await lead("Blocked", { doNotCall: true }), noNumber = await lead("No number", { phone: null }), hidden = await lead("Closed", { ownerId: admin.id }), last = await lead("Last");
    const auto = await make({ dialler: "AUTO", diallerPause: 0 }, [asha, blocked, noNumber, hidden, last]);
    same(await phoneSystem(tenantId), "NONE", "there is no phone system yet");
    const first = randomUUID();
    await is(step(auto, first, { do: "NEXT" }), "END", "nothing happens without a run");
    const offline = await is(step(auto, first, { do: "START" }), "WAIT", "not while the agent isn't Online");
    same([offline.why, sent.length], ["OFFLINE", 0], "and it says why");
    await online(agent, "ONLINE");
    same((await is(step(auto, first, { do: "LOOK" }), "READY", "then it is ready")).mode, "PREVIEW", "AUTO can't dial without a phone system");
    const opened = await is(step(auto, first, { do: "NEXT" }), "OPEN", "the next person's details open");
    same([opened.person.record.name, sent.length], ["Asha", 0], "nobody was dialled");
    const byHand = await is(step(auto, first, { do: "CALL", memberId: opened.person.member.id }), "CALLING", "Call");
    check(byHand.call.byHand && sent.length === 0, "the agent dials with their own phone");
    await is(step(auto, first, { do: "NEXT" }), "CALLING", "the outcome comes first");
    await is(step(auto, first, { do: "STOP" }), "STOPPED", "stopped");
    await is(step(auto, first, { do: "NEXT" }), "END", "a stopped run doesn't go on");
    await q(`update "CallCampaignMember" set status = 'PENDING', attempts = 0, "assignedTo" = null where "campaignId" = $1`, [auto]);
    await q(`delete from "RequestIdempotencyKey" where "tenantId" = $1`, [tenantId]);

    // AUTO.
    await settings();
    const run = randomUUID();
    same((await is(step(auto, run, { do: "START" }), "READY", "Start")).mode, "AUTO", "with a phone system it dials");
    same(sent.length, 0, "Start itself dials nobody");
    // Two questions at the same moment: one call.
    const both = await Promise.all([step(auto, run, { do: "NEXT" }), step(auto, run, { do: "NEXT" })]);
    same([both.filter((one) => one.is === "CALLING").length > 0, sent.length], [true, 1], "one person per agent, also when it is asked twice at once");
    const call = both.find((one) => one.is === "CALLING") as Extract<RunAnswer<any>, { is: "CALLING" }>, log = call.call.callLogId!;
    check(call.person.record.name === "Asha" && call.call.outcomes && sent[0].includes("customer=9800010001"), "the first in line is called, by the usual door");
    await is(step(auto, run, { do: "NEXT" }), "CALLING", "no second call while this one is on: the page gets it back");
    same((await is(step(auto, run, { do: "LOOK", without: true }), "CALLING", "nor by leaving out the outcome during the call")).call.callLogId, log, "it is the same call");
    await is(step(auto, run, { do: "NEXT" }, outsider), "END", "somebody else can't use the run");

    // The outcome saved during the call: the end still counts.
    await saveOutcome(call.person.member.id, log);
    same((await member(call.person.member.id)).status, "COMPLETED", "the outcome is recorded as before");
    same((await is(step(auto, run, { do: "NEXT" }), "WAIT", "not before the call has ended")).why, "ON_CALL", "it is still on");
    await q(`update "TelephonyCallLog" set status = 'answered' where id = $1`, [log]);
    await is(step(auto, run, { do: "OVER" }), "STILL_ON", "the phone system says it is on: the agent's word doesn't count");
    await q(`update "TelephonyCallLog" set status = 'dialing' where id = $1`, [log]);
    await is(step(auto, run, { do: "OVER" }), "OVER", "a phone system that never says so: the agent does");
    await is(step(auto, run, { do: "LOOK" }), "READY", "and the next one may start");

    // On another call, or asked for a first call.
    await as(agent, () => recordTelephonyCallEvent(tenantId, { provider: "custom", callId: "incoming", direction: "INBOUND", status: "answered", agentId: agent.id, toNumber: "8045000000", fromNumber: "9811111111" }));
    same((await is(step(auto, run, { do: "NEXT" }), "WAIT", "not while they speak to somebody who rang")).why, "ON_CALL", "on a call");
    await q(`update "TelephonyCallLog" set status = 'completed', "endedAt" = now() where "tenantId" = $1 and "callId" = 'incoming'`, [tenantId]);
    const firstCall = randomUUID(), offer = randomUUID();
    await q(`insert into "FirstCall" (id, "tenantId", "ruleName", settings, "leadId", start, status) values ($1, $2, 'Rule', '{}', $3, 'NEW', 'OFFERING')`, [firstCall, tenantId, last]);
    await q(`insert into "FirstCallOffer" (id, "tenantId", "firstCallId", "leadId", "userId", kind) values ($1, $2, $3, (select "leadId" from "FirstCall" where id = $3), $4, 'TURN')`, [offer, tenantId, firstCall, agent.id]);
    same((await is(step(auto, run, { do: "NEXT" }), "WAIT", "not while they are asked for a first call")).why, "ASKED", "asked");
    await q(`update "FirstCallOffer" set kind = 'ALL' where id = $1`, [offer]);
    await is(step(auto, run, { do: "LOOK" }), "READY", "asked together with everybody else: that doesn't hold them");
    await q(`update "FirstCall" set status = 'CALLING', "takenBy" = $2, "takenAt" = now() where id = $1`, [firstCall, agent.id]);
    same((await is(step(auto, run, { do: "NEXT" }), "WAIT", "not during a first call")).why, "ON_CALL", "on a first call");
    await q(`delete from "FirstCall" where id = $1`, [firstCall]);
    same(sent.length, 1, "nobody was dialled in all that time");

    // Skipped with the reason; the closed lead is called without telling its number.
    const second = await is(step(auto, run, { do: "NEXT" }), "CALLING", "the next one");
    same(second.skipped?.map((one) => [one.name, one.words]), [["Blocked", "The lead is marked Do not call."], ["No number", "There is no phone number."]], "who was skipped, and why");
    same([(await memberOf(auto, blocked)).status, (await memberOf(auto, noNumber)).status], ["DO_NOT_CALL", "QUEUED"], "do not call is final, a missing number is not");
    check(second.person.record === null && second.person.member.leadId === hidden && !JSON.stringify(second).includes("98000100"), "somebody they can't open is called, and the number isn't told");
    await ended(second.call.callLogId!, "completed");
    await is(step(auto, run, { do: "NEXT" }), "CALLING", "without its outcome nothing goes on");

    // A second window takes over; the call whose outcome is missing comes along.
    const other = randomUUID();
    same((await is(step(auto, other, { do: "START" }), "CALLING", "started in another window")).call.callLogId, second.call.callLogId, "the open outcome is asked for there");
    check((await is(step(auto, run, { do: "NEXT" }), "END", "the first window stops")).words.includes("another window"), "and says why");
    await is(step(auto, run, { do: "STOP" }), "STOPPED", "its goodbye");
    await is(step(auto, other, { do: "LOOK", without: true }), "READY", "doesn't end the new run; the agent goes on without an outcome");
    same((await member(second.person.member.id)).status, "COMPLETED", "somebody they spoke to isn't called again");

    // The phone system fails: said, and never taken for the student's fault.
    phoneWorks = false;
    const failed = await is(step(auto, other, { do: "NEXT" }), "FAILED", "the phone system is down");
    check(!failed.words.includes("down") && (await memberOf(auto, last)).status === "QUEUED", "in plain words; the person comes back later");
    phoneWorks = true;
    await is(step(auto, other, { do: "NEXT" }), "END", "nobody else is due");

    // Quiet hours: the claim is undone and the run ends.
    await q(`update "CallCampaignMember" set status = 'PENDING', attempts = 0, "nextEligibleAt" = null where "campaignId" = $1 and "leadId" = any($2)`, [auto, [last, hidden]]);
    await settings({ callingQuietHours: { enabled: true, start: "00:00", end: "23:59" } });
    const quiet = await is(step(auto, other, { do: "NEXT" }), "END", "not in quiet hours");
    same([quiet.words.includes("this hour"), (await memberOf(auto, hidden)).status, (await memberOf(auto, hidden)).attempts], [true, "PENDING", 0], "nobody lost an attempt, also not somebody closed to the agent");
    await settings();

    // Paused while a call is being started and afterwards; finished; a bot's; deleted.
    const third = randomUUID();
    await is(step(auto, third, { do: "START" }), "READY", "again");
    let during: RunAnswer | null = null;
    onDial = async () => { during = await step(auto, third, { do: "NEXT" }); };
    const starting = await is(step(auto, third, { do: "NEXT" }), "CALLING", "a call that takes a while to start"); onDial = null;
    same([(during as any)?.is, (during as any)?.why], ["WAIT", "BUSY"], "a second question meanwhile starts nothing");
    await as(admin, () => updateCallCampaignForTenant(admin, auto, { status: "PAUSED" }));
    await is(step(auto, third, { do: "OVER" }), "OVER", "the end of a call may still be said");
    await saveOutcome(starting.person.member.id, starting.call.callLogId);
    check((await is(step(auto, third, { do: "NEXT" }), "END", "a paused campaign")).words.includes("paused"), "says so");
    await as(admin, () => updateCallCampaignForTenant(admin, auto, { status: "COMPLETED" }));
    check((await is(step(auto, randomUUID(), { do: "START" }), "END", "a finished campaign")).words.includes("finished"), "says so");
    await q(`update "CallCampaign" set status = 'ACTIVE', "dialledBy" = 'BOT' where id = $1`, [auto]);
    check((await is(step(auto, randomUUID(), { do: "START" }), "END", "a voice bot's campaign")).words.includes("voice bot"), "has no dialler");
    await is(step(plain, randomUUID(), { do: "START" }), "END", "nor has one at a time");
    await is(step(randomUUID(), randomUUID(), { do: "START" }), "END", "a campaign that isn't there");
    const ofTeam = await make({ dialler: "AUTO", assignedTeamId: teamId }, [await lead("Of the team")]), dialled = sent.length;
    await online(outsider, "ONLINE");
    await assert.rejects(step(ofTeam, randomUUID(), { do: "START" }, outsider), /FORBIDDEN/); checks++;
    same(sent.length, dialled, "nobody was dialled for them");

    // PREVIEW: the agent presses Call; somebody not called goes back when the run ends.
    const [ravi, meera] = [await lead("Ravi"), await lead("Meera")], preview = await make({ dialler: "PREVIEW" }, [ravi, meera]), look = randomUUID();
    await is(step(preview, look, { do: "START" }), "READY", "PREVIEW");
    same((await is(step(preview, look, { do: "NEXT" }), "OPEN", "details")).person.record.name, "Ravi", "of the first");
    await is(step(preview, look, { do: "STOP" }), "STOPPED", "paused before the call");
    const back = await memberOf(preview, ravi);
    same([back.status, back.attempts, back.assignedTo], ["PENDING", 0, null], "they go back as they were");
    const again = randomUUID();
    await is(step(preview, again, { do: "START" }), "READY", "again");
    const raviOpen = await is(step(preview, again, { do: "NEXT" }), "OPEN", "Ravi again");
    await online(agent, "BREAK");
    await is(step(preview, again, { do: "CALL", memberId: raviOpen.person.member.id }), "WAIT", "no call on a break");
    await online(agent, "ONLINE");
    await is(step(preview, again, { do: "CALL", memberId: (await memberOf(preview, meera)).id }), "SKIPPED", "only the person whose details are open");
    same(sent.length, dialled, "nobody was dialled so far");
    const raviCall = await is(step(preview, again, { do: "CALL", memberId: raviOpen.person.member.id }), "CALLING", "Call");
    same([sent.length, raviCall.call.byHand], [dialled + 1, false], "the phone system calls them");
    await ended(raviCall.call.callLogId!, "no-answer");
    await is(step(preview, again, { do: "LOOK", without: true }), "READY", "nobody answered, no outcome");
    same((await memberOf(preview, ravi)).status, "QUEUED", "they come back after the retry time");
    // The phone system is switched off meanwhile: by hand, and do not call still counts.
    await settings({ isActive: false });
    const meeraOpen = await is(step(preview, again, { do: "NEXT" }), "OPEN", "Meera");
    await q(`update "Lead" set "doNotCall" = true where id = $1`, [meera]);
    const refused = await is(step(preview, again, { do: "CALL", memberId: meeraOpen.person.member.id }), "SKIPPED", "marked Do not call in the meantime");
    same([refused.skipped?.[0].words, (await memberOf(preview, meera)).status], ["The lead is marked Do not call.", "DO_NOT_CALL"], "with the reason");

    // Get next call is as it was.
    const next = await as(agent, () => getNextCampaignCallForAgent(agent, plain));
    same([next?.record.name, next?.member.attempts], ["By hand", 1], "Get next call still works");
    same(await as(agent, () => getNextCampaignCallForAgent(agent, plain)), null, "and says when there is nobody");
    console.log(`campaign-dialler-smoke: ${checks} checks passed`);
  } finally {
    setTelephonyTransportForTests(null); dnsPromises.lookup = realLookup;
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
