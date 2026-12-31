/**
 * Local-only real-database check of the results told to Meta and Google (docs/crm/FIRST_CONTACT_PLAN.md, "Ad results"):
 * found once, sent once, only what may be sent, and nothing of a person kept or logged. Both are stand-ins; nothing leaves
 * this computer. Temporary tenants. Run: tsx scripts/ad-results-smoke.ts
 */
import { createRequire } from "module";
import { createHash, createHmac, randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import * as leadStore from "../src/lib/repositories/leads-postgres";
import * as opportunityStore from "../src/lib/repositories/opportunities-postgres";
import * as privacy from "../src/lib/repositories/privacy-postgres";
import { removeConnection, saveConnection } from "../src/lib/server/capture/connections";
import { setGoogleHttpForTests } from "../src/lib/server/capture/google-ads";
import * as results from "../src/lib/server/capture/results";
import { askGoogleLater, noticeMissed, sendDue, sweepAdResults } from "../src/lib/server/capture/results-send";
import { archiveSource, createSource } from "../src/lib/server/capture/sources";
import { runHousekeeping } from "../src/lib/server/housekeeping";
import * as bin from "../src/lib/server/recycle-bin";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const key = () => randomBytes(24).toString("hex");
const TOKEN = key(), SECRET = key(), DEVELOPER = key(), CLIENT = key(), REFRESH = key(), ACCESS = key();
const DATASET = "700100", ACCOUNT = "9998887776", MANAGER = "1234567890", ACTION = "880011", OLD_ACTION = "880022";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const soon = () => Date.now() + 30_000;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool(), q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, pattern, label); checks++; };
  // Everything that is logged from here on, to look for keys and people in it at the end.
  const logged: string[] = [];
  for (const name of ["log", "warn", "error"] as const) { const real = console[name]; console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); if (process.env.SHOW_LOG) real(...args); }; }
  const say = (text: string) => process.stdout.write(`${text}\n`);

  // ---- Meta's stand-in: refuses a whole message for one bad result, as the real one does.
  type MetaEvent = { event_name: string; event_time: number; event_id: string; action_source: string; user_data: Record<string, any>; custom_data: Record<string, any> };
  const metaTaken: MetaEvent[] = [], metaTests: any[] = [], badNumbers = new Set<string>(); let metaCalls = 0, metaState: "OK" | "BUSY" | "OVER" | "NO_DATASET" = "OK", raw = "";
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) }) as never;
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url), path = target.pathname.replace("/v26.0/", "");
    assert.ok(!url.includes(TOKEN) && !url.includes(SECRET), "no key in the address");
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(target.searchParams.get("appsecret_proof"), createHmac("sha256", SECRET).update(TOKEN).digest("hex"));
    if (metaState === "OVER") return reply(401, { error: { code: 190, message: "Error validating access token" } });
    if (metaState === "BUSY") return reply(500, { error: { code: 2, message: "temporary" } });
    if (path === "act_555/adspixels") return reply(200, { data: [{ id: DATASET, name: "Admissions" }] });
    if (path === DATASET && metaState !== "NO_DATASET") return reply(200, { id: DATASET });
    if (path === `${DATASET}/events` && metaState !== "NO_DATASET") {
      metaCalls += 1; raw = String(init.body);
      const body = JSON.parse(raw) as { data: MetaEvent[]; test_event_code?: string };
      if (body.test_event_code) { metaTests.push(body); return reply(200, { events_received: body.data.length }); }
      if (body.data.some((item) => !Object.keys(item.user_data ?? {}).length || Date.now() / 1000 - item.event_time > 7 * 86_400 || [...badNumbers].some((bad) => raw.includes(`"lead_id":${bad}`) && String(item.user_data.lead_id) === String(Number(bad))))) return reply(400, { error: { code: 100, message: "Invalid parameter for somebody.private@home.example" } });
      for (const item of body.data) if (!metaTaken.some((had) => had.event_id === item.event_id)) metaTaken.push(item);
      return reply(200, { events_received: body.data.length });
    }
    return reply(400, { error: { code: 100, message: "Unsupported get request" } });
  });
  // ---- Google's stand-in.
  type GoogleEvent = { eventTimestamp: string; transactionId: string; adIdentifiers?: { gclid: string }; userData?: { userIdentifiers: Array<Record<string, string>> }; conversionValue?: number; currency?: string };
  const googleTaken: Array<GoogleEvent & { action: string; consent: unknown }> = [], googleChecks: any[] = [], badClicks = new Set<string>(), later: Record<string, unknown> = {}; let googleState: "OK" | "NO_RIGHT" | "OVER" = "OK", requests = 0;
  setGoogleHttpForTests(async (url, init) => {
    assert.ok(![DEVELOPER, CLIENT, REFRESH, ACCESS].some((secret) => url.includes(secret)), "no key in the address");
    if (url.endsWith("/oauth2/v3/token")) return googleState === "OVER" ? reply(400, { error: "invalid_grant" }) : reply(200, { access_token: ACCESS });
    assert.equal(init.headers.Authorization, `Bearer ${ACCESS}`);
    if (url.includes("googleAds:searchStream")) { assert.ok(JSON.parse(init.body!).query.includes("UPLOAD_CLICKS")); return reply(200, [{ results: [{ conversionAction: { id: ACTION, name: "Enrolled" } }, { conversionAction: { id: OLD_ACTION, name: "Applied" } }] }]); }
    assert.ok(!("developer-token" in init.headers), "the Data Manager needs no developer token");
    if (url.includes("requestStatus:retrieve")) return reply(200, { requestStatusPerDestination: [later[new URL(url).searchParams.get("requestId")!] ?? { requestStatus: "PROCESSING" }] });
    assert.equal(url, "https://datamanager.googleapis.com/v1/events:ingest");
    if (googleState === "NO_RIGHT") return reply(403, { error: { code: 403, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } });
    const body = JSON.parse(init.body!);
    assert.equal(body.encoding, "HEX"); assert.equal(body.destinations[0].operatingAccount.accountId, ACCOUNT); assert.equal(body.destinations[0].loginAccount.accountId, MANAGER);
    const bad = (body.events as GoogleEvent[]).flatMap((item, at) => (badClicks.has(item.adIdentifiers?.gclid ?? "") ? [{ field: `events.events[${at}].ad_identifiers.gclid`, description: "for somebody.private@home.example", reason: "INVALID_AD_IDENTIFIER_FOR_ACCOUNT" }] : []));
    if (bad.length) return reply(400, { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: bad }] } });
    if (body.validateOnly) { googleChecks.push(body); return reply(200, { requestId: "" }); }
    for (const item of body.events) if (!googleTaken.some((had) => had.transactionId === item.transactionId)) googleTaken.push({ ...item, action: body.destinations[0].productDestinationId, consent: body.consent });
    return reply(200, { requestId: `request-${requests += 1}` });
  });

  const tenants = [randomUUID(), randomUUID(), randomUUID()], [tenantId, otherId, demoId] = tenants;
  try {
    type World = { admin: any; type: string; stages: Record<string, string>; object: string; dealObject: string };
    const worlds = new Map<string, World>();
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, environment, "updatedAt") values ($1, 'The school', $2, now())`, [id, id === demoId ? "SANDBOX" : "PRODUCTION"]);
      const role = randomUUID(), adminId = randomUUID(), object = randomUUID(), dealObject = randomUUID(), type = randomUUID(), permissions = { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write" } };
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [role, id, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, 'ACTIVE', now())`, [adminId, id, `admin.${adminId.slice(0, 8)}@smoke.invalid`, role]);
      for (const [one, name] of [[object, "lead"], [dealObject, "opportunity"]]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [one, id, name]);
      await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, id, dealObject]);
      const stages: Record<string, string> = {};
      for (const [order, [name, won]] of ([["New", false], ["Applied", false], ["Enrolled", true]] as const).entries()) { stages[name] = randomUUID(); await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $6, now())`, [stages[name], id, type, name, order, won]); }
      for (const [order, name] of ["NEW", "QUALIFIED", "LOST"].entries()) await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, "order", category) values ($1, $2, $3, $3, $4, 'OPEN') on conflict do nothing`, [randomUUID(), id, name, order]);
      worlds.set(id, { admin: { id: adminId, tenantId: id, role: { name: "Admin", permissions } }, type, stages, object, dealObject });
    }
    const { admin, type, stages } = worlds.get(tenantId)!, here = <T>(run: () => Promise<T>) => runInWorkspace(tenantId, run);
    let number = 0;
    const lead = async (name: string, more: Record<string, unknown> = {}, tenant = tenantId) => {
      const id = randomUUID(), row: Record<string, unknown> = { id, tenantId: tenant, objectId: worlds.get(tenant)!.object, name, status: "NEW", email: `${name.toLowerCase()}.private@home.example`, phone: `+9198111${String(10_000 + (number += 1))}`, updatedAt: new Date(), ...more }, columns = Object.keys(row);
      await q(`insert into "Lead" (${columns.map((item) => `"${item}"`).join(", ")}) values (${columns.map((_, at) => `$${at + 1}`).join(", ")})`, Object.values(row));
      return id;
    };
    const came = async (leadId: string, source: string, externalId: string | null, campaign: Record<string, string> = {}, over: { status?: string; way?: string; tenant?: string } = {}) => { await q(`insert into "CaptureEvent" (id, "tenantId", way, origin, "sourceId", "externalId", status, campaign, "leadId", "createdAt") values ($1, $2, $3, '{}', $4, $5, $6, $7, $8, now() - interval '1 minute')`, [randomUUID(), over.tenant ?? tenantId, over.way ?? "META", source, externalId, over.status ?? "DONE", JSON.stringify(campaign), leadId]); };
    const deal = async (leadId: string, stage = "New", amount: number | null = null, tenant = tenantId) => { const id = randomUUID(), world = worlds.get(tenant)!; await q(`insert into "Opportunity" (id, "tenantId", title, "leadId", "opportunityTypeId", "stageId", amount, "objectId", "updatedAt") values ($1, $2, 'Admission', $3, $4, $5, $6, $7, now())`, [id, tenant, leadId, world.type, world.stages[stage], amount, world.dealObject]); return id; };
    const status = (id: string, next: string) => here(() => leadStore.updateLeadForTenant(admin, id, { status: next } as never));
    const move = (id: string, stage: string) => here(() => opportunityStore.updateOpportunityForTenant(admin, id, { stageId: stages[stage] } as never));
    const rowsOf = (leadId: string) => q(`select "resultKey" as key, status, reason, attempts, value::float as value, "planId" from "AdResult" where "leadId" = $1 order by "createdAt", "resultKey"`, [leadId]);
    const one = async (leadId: string) => { const rows = await rowsOf(leadId); assert.equal(rows.length, 1, `one row, not ${rows.length}`); return rows[0]; };
    const due = (id = tenantId) => q(`update "AdResult" set "nextAttemptAt" = now() - interval '1 second' where "tenantId" = $1 and status = 'WAITING'`, [id]);

    // ---- Setting it up.
    const metaId = await here(() => saveConnection(admin, null, { kind: "META", name: "Meta" }, { accessToken: TOKEN, appSecret: SECRET, verifyToken: key() }, { appId: "300300", pages: [{ id: "1001", name: "The school" }], accounts: [{ id: "555", name: "Main ads" }] }));
    const googleId = await here(() => saveConnection(admin, null, { kind: "GOOGLE_ADS", name: "Google" }, { developerToken: DEVELOPER, clientSecret: CLIENT, refreshToken: REFRESH }, { clientId: "client", managerId: MANAGER, accounts: [{ id: ACCOUNT, name: "Search ads" }] }));
    const metaSource = await here(() => createSource(admin, { kind: "META", name: "MBA form", isActive: true, connectionId: metaId, settings: { page: { id: "1001", name: "The school" }, forms: [] } } as never));
    const googleSource = await here(() => createSource(admin, { kind: "GOOGLE_ADS", name: "Search form", isActive: true, connectionId: null, settings: {} } as never));
    const agency = await here(() => createSource(admin, { kind: "AGENCY", name: "Agency", isActive: true, connectionId: null, settings: {} } as never));
    const plan = (source: string, scope: "SOURCE" | "OTHERS" = "SOURCE", connection: string | null = null) => here(() => results.showResults(tenantId, source, scope, connection));
    const save = async (source: string, over: Record<string, unknown>, scope: "SOURCE" | "OTHERS" = "SOURCE", connection: string | null = null) => { const now = await plan(source, scope, connection); await here(() => results.saveResults(admin, source, { scope, connectionId: connection ?? now.connectionId, isActive: now.isActive, consent: !!now.consentAt, settings: now.settings, version: now.version, ...over })); return plan(source, scope, connection); };
    const metaResults = [{ when: { kind: "STATUS", status: "QUALIFIED" }, name: "Good lead" }, { when: { kind: "STAGE", typeId: type, stageId: stages.Applied }, name: "Applied", value: { kind: "FIXED", amount: 500 } }, { when: { kind: "WON", typeId: null }, name: "Enrolled", value: { kind: "AMOUNT" } }];
    const metaSettings = { account: { id: "555", name: "Main ads" }, dataset: { id: DATASET, name: "Admissions" }, results: metaResults };

    same([(await plan(metaSource)).isActive, (await plan(metaSource)).version], [false, null], "off at the start");
    await refused(here(() => results.showResults(tenantId, agency, "SOURCE")), /SOURCE_NOT_FOUND/, "an agency has no results");
    await refused(save(metaSource, { isActive: true, settings: { ...metaSettings, results: [] } }), /at least one result/, "needs a result");
    await refused(save(metaSource, { isActive: true, settings: { ...metaSettings, dataset: null } }), /dataset/, "needs a dataset");
    await refused(save(metaSource, { settings: { ...metaSettings, results: [metaResults[0], metaResults[0]] } }), /twice/, "the same one only once");
    await refused(save(metaSource, { settings: { ...metaSettings, results: Array.from({ length: 11 }, (_, at) => ({ ...metaResults[1], when: { kind: "STAGE", typeId: type, stageId: `${at}` } })) } }), /At most 10/, "ten at most");
    await refused(save(metaSource, { settings: { ...metaSettings, results: [{ when: { kind: "STAGE", typeId: type, stageId: randomUUID() }, name: "x" }] } }), /isn't there any more/, "only stages that are there");
    await refused(save(googleSource, { connectionId: metaId }), /Google Ads connection/, "the right kind of connection");
    same((await here(() => results.placesFor(tenantId, metaSource, null, "555"))).places, [{ id: DATASET, name: "Admissions" }], "the datasets to choose from");
    same((await here(() => results.placesFor(tenantId, googleSource, googleId, ACCOUNT))).places.length, 2, "the conversion actions to choose from");

    // ---- Before it is switched on nothing counts.
    const early = await lead("Early"); await came(early, metaSource, "111111111111101"); await status(early, "QUALIFIED");
    const on = await save(metaSource, { isActive: true, settings: metaSettings });
    check(on.isActive && on.startedAt && on.settings.results.every((item) => item.since), "switched on");
    await refused(here(() => results.saveResults(admin, metaSource, { scope: "SOURCE", isActive: false, settings: metaSettings, version: 99 })), /SOURCE_STALE/, "somebody else's change isn't lost");
    await sweepAdResults();
    same([(await rowsOf(early)).length, metaTaken.length], [0, 0], "nothing from before");

    // ---- Once, whoever sees it.
    const NUMBER = "987654321098765432".slice(0, 17), asha = await lead("Asha"); await came(asha, metaSource, NUMBER);
    await status(asha, "QUALIFIED");
    same((await one(asha)).status, "WAITING", "the save itself finds it");
    await Promise.all([noticeMissed(soon()), noticeMissed(soon())]);
    same((await rowsOf(asha)).length, 1, "the worker finds the same one");
    await Promise.all([sendDue(soon()), sendDue(soon()), sendDue(soon())]);
    same([metaTaken.length, metaCalls, (await one(asha)).status], [1, 1, "SENT"], "sent once, also by three workers at once");
    check(raw.includes(`"lead_id":${NUMBER}`), "the ad's lead number, digit by digit");
    same([Object.keys(metaTaken[0].user_data), metaTaken[0].event_name, metaTaken[0].action_source, metaTaken[0].custom_data], [["lead_id"], "Good lead", "system_generated", { lead_event_source: "CRM", event_source: "crm" }], "nothing else about the person");
    await status(asha, "LOST"); await status(asha, "QUALIFIED"); await sweepAdResults();
    same([(await rowsOf(asha)).length, metaTaken.length], [1, 1], "the same status again isn't sent again");

    const double = await lead("Double"); await came(double, metaSource, "111111111111103"); await q(`update "Lead" set "mergedIntoId" = $2 where id = $1`, [asha, double]); await status(double, "QUALIFIED"); await noticeMissed(soon());
    same((await rowsOf(double)).length, 0, "nor for the lead it was merged into"); await q(`update "Lead" set "mergedIntoId" = null where id = $1`, [asha]); await status(double, "LOST"); await q(`delete from "RecordHistory" where "recordId" = $1`, [double]);

    // ---- What no save reported, with a value.
    const bela = await lead("Bela"); await came(bela, metaSource, "111111111111102"); const belaDeal = await deal(bela, "New", 90000);
    await move(belaDeal, "Applied");
    await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [belaDeal, stages.Enrolled]);
    same((await rowsOf(bela)).map((row) => row.key), [`g:${stages.Applied}`], "a change past the CRM isn't seen at once");
    await sweepAdResults();
    same((await rowsOf(bela)).map((row) => [row.key.slice(0, 2), row.status, row.value]).sort(), [["g:", "SENT", 500], ["w:", "SENT", 90000]], "the worker finds it, with its value");
    same(metaTaken.filter((item) => item.event_name === "Enrolled").map((item) => item.custom_data), [{ lead_event_source: "CRM", event_source: "crm", value: 90000, currency: "INR" }], "and the amount goes along");

    // ---- Who is left out.
    const outs: Array<[string, Record<string, unknown>, ((id: string) => Promise<unknown>) | null, RegExp]> = [
      ["Flag", { doNotCall: true }, null, /do not contact/], ["Demo", { isDemoData: true }, null, /test lead/],
      ["Merged", {}, (id) => q(`update "Lead" set "mergedIntoId" = $2 where id = $1`, [id, asha]), /merged/],
      ["Consent", {}, (id) => q(`insert into "CommunicationConsent" (id, "tenantId", "entityType", "entityId", channel, status, "updatedAt") values ($1, $2, 'LEAD', $3, 'WHATSAPP', 'OPTED_OUT', now())`, [randomUUID(), tenantId, id]), /withdrew/],
      ["Listed", { phone: "+919811199999" }, () => q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'PHONE', '+919811199999', 'x', now())`, [randomUUID(), tenantId]), /do not contact/],
      ["Erase", {}, (id) => q(`insert into "PrivacyRequest" (id, "tenantId", "requestType", "entityType", "entityId", "requestedBy") values ($1, $2, 'DELETE', 'LEAD', $3, $4)`, [randomUUID(), tenantId, id, admin.id]), /deleted, or they asked/],
      ["Binned", {}, (id) => q(`update "Lead" set "deletedAt" = now() where id = $1`, [id]), /was deleted/],
      ["Twin", { email: "flag.private@home.example" }, null, /do not contact/],
    ];
    let at = 0; const before = metaTaken.length;
    for (const [name, more, after, reason] of outs) {
      const id = await lead(name, more); await came(id, metaSource, `1111111111112${(at += 1) + 10}`);
      await q(`update "Lead" set status = 'QUALIFIED' where id = $1`, [id]); if (after) await after(id);
      await sweepAdResults();
      const row = await one(id); same(row.status, "LEFT_OUT", `${name} is left out`); check(reason.test(row.reason), `${name}: ${row.reason}`);
    }
    same(metaTaken.length, before, "nothing about any of them was sent");
    const tried = await lead("Tried"); await came(tried, metaSource, "111111111111150", {}, { status: "TEST" }); await status(tried, "QUALIFIED"); await sweepAdResults();
    same((await rowsOf(tried)).length, 0, "a test of the form is no lead of the ad");

    // ---- One bad one doesn't spoil the others, and Meta's own words stay out.
    const many: string[] = []; for (let i = 0; i < 7; i += 1) { const id = await lead(`Many${i}`); await came(id, metaSource, `22222222222222${i}`); many.push(id); }
    badNumbers.add("222222222222224"); await q(`update "Lead" set status = 'QUALIFIED' where id = any($1::text[])`, [many]);
    await sweepAdResults();
    same((await Promise.all(many.map(one))).map((row) => row.status), ["SENT", "SENT", "SENT", "SENT", "REFUSED", "SENT", "SENT"], "only the bad one is refused");
    check(/didn't take this result/.test((await one(many[4])).reason), "with a reason in our words");
    badNumbers.clear();
    const listed = await here(() => results.listResults(admin, metaSource, "SOURCE", { filter: "REFUSED" }));
    same([listed.rows.length, listed.rows[0].leadName], [1, "Many4"], "it is in the list");
    same((await here(() => results.resend(admin, metaSource, { scope: "SOURCE", resultId: listed.rows[0].id }))).count, 1, "send again");
    await sweepAdResults(); same((await one(many[4])).status, "SENT", "and then it goes");

    // ---- Too old, faults and tries.
    const old = await lead("Old"); await came(old, metaSource, "111111111111160"); await status(old, "QUALIFIED"); await q(`update "AdResult" set "happenedAt" = now() - interval '8 days' where "leadId" = $1`, [old]);
    await sweepAdResults(); check(/last 7 days/.test((await one(old)).reason), "older than Meta takes: refused here, the message isn't spoiled");
    const chet = await lead("Chet"); await came(chet, metaSource, "111111111111161"); await status(chet, "QUALIFIED");
    metaState = "BUSY"; await sweepAdResults(); same([(await one(chet)).status, (await one(chet)).attempts], ["WAITING", 1], "Meta is down: tried again later");
    await sweepAdResults(); same((await one(chet)).attempts, 1, "not before its pause is over");
    metaState = "OVER"; await due(); await sweepAdResults();
    check(/access token/.test((await q(`select "lastError" from "CaptureConnection" where id = $1`, [metaId]))[0].lastError), "a token that ended is said at the connection");
    same((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title like 'A lead source connection%'`, [tenantId]))[0].n, 1, "and the admins are told");
    metaState = "NO_DATASET"; await due(); await sweepAdResults();
    same((await one(chet)).status, "WAITING", "a dataset that is gone isn't the lead's fault"); check(/dataset/.test((await plan(metaSource)).lastError ?? ""), "it is said with the settings");
    metaState = "BUSY"; for (let i = 0; i < 5; i += 1) { await due(); await sweepAdResults(); }
    same([(await one(chet)).status, (await one(chet)).attempts], ["FAILED", 8], "after eight tries it stops");
    metaState = "OK"; await here(() => results.resend(admin, metaSource, { scope: "SOURCE", resultId: null })); await sweepAdResults();
    same([(await one(chet)).status, (await plan(metaSource)).lastError], ["SENT", null], "send again works, and the fault is gone");

    // ---- Leads that came another way: only when somebody confirmed that they agreed.
    const dora = await lead("Dora"); await status(dora, "QUALIFIED"); await sweepAdResults();
    same((await rowsOf(dora)).length, 0, "another way: nothing without its own switch");
    await refused(save(metaSource, { isActive: true, settings: metaSettings }, "OTHERS"), /Confirm first/, "the switch needs the confirmation");
    const others = await save(metaSource, { isActive: true, consent: true, settings: metaSettings }, "OTHERS");
    check(others.consentAt && others.consentBy === "Admin", "who confirmed and when is kept");
    await status(dora, "LOST"); await status(dora, "QUALIFIED");
    const evan = await lead("Evan", { email: null, phone: null }); await status(evan, "QUALIFIED");
    const own = await lead("Own"); await came(own, googleSource, "g-1", {}, { way: "GOOGLE_ADS" }); await status(own, "QUALIFIED");
    await sweepAdResults();
    const doraRow = (await q(`select l.email, l.phone from "Lead" l where id = $1`, [dora]))[0], doraSent = metaTaken.at(-1)!;
    same([(await one(dora)).status, doraSent.user_data], ["SENT", { em: [hash(doraRow.email)], ph: [hash(doraRow.phone.slice(1))] }], "scrambled email and phone");
    check(/no lead number, click, email or phone/.test((await one(evan)).reason), "nothing to know them by: left out");
    same((await rowsOf(own)).length, 0, "a lead of another ad's form isn't one of them");
    const fern = await lead("Fern"); await status(fern, "QUALIFIED");
    const off = await save(metaSource, { isActive: false, consent: false }, "OTHERS");
    same([off.isActive, off.consentAt, off.consentBy], [false, null, null], "withdrawing it switches it off");
    check(/withdrawn/.test((await one(fern)).reason), "what waited isn't sent"); const quiet = metaTaken.length;
    await status(evan, "LOST"); await sweepAdResults(); same(metaTaken.length, quiet, "nothing goes any more");

    // ---- Google: the click, or scrambled email and phone; its answer comes later.
    const googleResults = [{ when: { kind: "STATUS", status: "QUALIFIED" }, name: "", action: { id: OLD_ACTION, name: "Applied" } }, { when: { kind: "WON", typeId: type }, name: "", action: { id: ACTION, name: "Enrolled" }, value: { kind: "AMOUNT" } }];
    await refused(save(googleSource, { isActive: true, settings: { account: { id: ACCOUNT, name: "Search ads" }, results: [{ ...googleResults[0], action: null }] } }, "SOURCE", googleId), /conversion action/, "each needs a conversion action");
    await save(googleSource, { isActive: true, settings: { account: { id: ACCOUNT, name: "Search ads" }, results: googleResults } }, "SOURCE", googleId);
    const clicks: string[] = []; for (let i = 0; i < 4; i += 1) { const id = await lead(`Click${i}`); await came(id, googleSource, `g-10${i}`, i === 3 ? {} : { clickId: `StandInClick-${i}` }, { way: "GOOGLE_ADS" }); clicks.push(id); }
    badClicks.add("StandInClick-1");
    for (const id of clicks) await status(id, "QUALIFIED");
    const clickDeal = await deal(clicks[0], "New", 1200); await move(clickDeal, "Enrolled");
    googleState = "NO_RIGHT"; await sweepAdResults();
    check(/right to send results/.test((await plan(googleSource, "SOURCE", googleId)).lastError ?? "") && (await rowsOf(clicks[2]))[0].status === "WAITING", "a token without the new right: said, and tried again");
    googleState = "OK"; await due(); await sweepAdResults();
    same((await Promise.all(clicks.map(rowsOf))).map((rows) => rows.map((row) => row.status)), [["SENT", "SENT"], ["REFUSED"], ["SENT"], ["SENT"]], "Google refuses the whole message for one: only that one is refused");
    check(/another Google Ads account/.test((await one(clicks[1])).reason), "Google's reason in our words");
    const won = googleTaken.find((item) => item.action === ACTION)!, clicked = googleTaken.find((item) => item.adIdentifiers?.gclid === "StandInClick-2")!, plain = googleTaken.find((item) => item.userData)!;
    same([won.conversionValue, won.currency, won.adIdentifiers, won.consent], [1200, "INR", { gclid: "StandInClick-0" }, undefined], "the won one with its value, as its own conversion action");
    same([!!clicked.userData, plain.userData!.userIdentifiers.map((item) => Object.values(item)[0])], [false, await q(`select email, phone from "Lead" where id = $1`, [clicks[3]]).then(([row]) => [hash(row.email), hash(row.phone)])], "the click alone; without one, scrambled email and phone");
    const open = (await q(`select settings from "AdResultPlan" where "sourceId" = $1`, [googleSource]))[0].settings.checks as Array<{ id: string; ids: string[] }>, clickCheck = open.find((item) => item.ids.includes(clicked.transactionId))!;
    check(!("checks" in (await plan(googleSource, "SOURCE", googleId)).settings), "what is still asked isn't shown");
    await save(googleSource, {}, "SOURCE", googleId);
    later[clickCheck.id] = { requestStatus: "PARTIAL_SUCCESS", errorInfo: { errorCounts: [{ reason: "PROCESSING_ERROR_REASON_CLICK_NOT_FOUND", recordCount: "1", recordIndices: [clickCheck.ids.indexOf(clicked.transactionId)] }] } };
    same(await askGoogleLater(soon()), 0, "Google isn't asked at once");
    await q(`update "AdResultPlan" set settings = jsonb_set(settings, '{checks}', (select jsonb_agg(k || '{"next": 0}'::jsonb) from jsonb_array_elements(settings->'checks') k)) where "sourceId" = $1`, [googleSource]);
    same(await askGoogleLater(soon()), 1, "later it says what it didn't count, also after a save");
    same([(await one(clicks[2])).status, (await one(clicks[2])).reason, (await rowsOf(clicks[0]))[0].status], ["REFUSED", "Google doesn't know this click.", "SENT"], "only that one");
    const googleOthers = await save(googleSource, { isActive: true, consent: true, settings: { account: { id: ACCOUNT, name: "Search ads" }, results: googleResults } }, "OTHERS", googleId);
    check(googleOthers.isActive, "others at Google"); const gina = await lead("Gina"); await status(gina, "QUALIFIED"); await sweepAdResults();
    same([(await one(gina)).status, googleTaken.at(-1)!.consent], ["SENT", { adUserData: "CONSENT_GRANTED" }], "their agreement goes along");

    // ---- Tests never hold a real person.
    await here(() => results.tryResults(admin, metaSource, { place: DATASET, name: "Good lead", testCode: "TEST12345" }));
    same([metaTests.length, metaTests[0].test_event_code, metaTests[0].data[0].user_data], [1, "TEST12345", { em: [hash("test@example.com")] }], "Meta's test with an invented person");
    await refused(here(() => results.tryResults(admin, metaSource, { place: DATASET, testCode: "" })), /test code/, "it needs the test code");
    await here(() => results.tryResults(admin, googleSource, { connectionId: googleId, account: ACCOUNT, place: ACTION }));
    same([googleChecks.length, googleChecks[0].validateOnly, googleChecks[0].events.length], [1, true, 1], "Google's check keeps nothing");

    // ---- Off, removed, deleted and brought back.
    const hema = await lead("Hema"); await came(hema, metaSource, "111111111111170"); await status(hema, "QUALIFIED"); await sweepAdResults(); const sentNow = metaTaken.length;
    await here(() => leadStore.deleteLeadsForTenant(admin, [hema])); same((await rowsOf(hema)).length, 0, "a deleted lead takes its results along");
    await sweepAdResults();
    const inBin = (await q(`select id from "RecycleBinItem" where "tenantId" = $1 and "recordId" = $2`, [tenantId, hema]))[0].id;
    same((await here(() => bin.restoreFromRecycleBin(admin, [inBin]))).restored, 1, "and is restored"); same((await one(hema)).status, "SENT", "with them");
    await sweepAdResults(); same([(await rowsOf(hema)).length, metaTaken.length], [1, sentNow], "a restored lead isn't sent twice");
    const inga = await lead("Inga", { status: "QUALIFIED", createdAt: new Date(Date.now() - 86_400_000) }); await came(inga, metaSource, "111111111111171"); await noticeMissed(soon());
    same((await rowsOf(inga)).length, 0, "an older lead that comes back into its status is no new result");
    await here(() => privacy.runPrivacyDeleteForLead(admin, hema)); same((await rowsOf(hema)).length, 0, "a privacy delete takes them along");
    const removed = await lead("Removed"); await came(removed, metaSource, "111111111111172"); const removedDeal = await deal(removed);
    await q(`with moved as (update "Opportunity" set "stageId" = $2 where id = $1 returning id) insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "toStageId", "changedById", notes) select $3, $4, id, $2, $5, 'Moved because the stage "Old" was removed' from moved`, [removedDeal, stages.Applied, randomUUID(), tenantId, admin.id]);
    await noticeMissed(soon()); same((await rowsOf(removed)).length, 0, "moved because its stage was deleted: no result");
    const joy = await lead("Joy"); await came(joy, metaSource, "111111111111173"); await status(joy, "QUALIFIED"); await save(metaSource, { isActive: false });
    check(/switched off/.test((await one(joy)).reason), "switched off: what waits isn't sent"); const atOff = metaTaken.length;
    await status(asha, "LOST"); const kim = await lead("Kim"); await came(kim, metaSource, "111111111111174"); await status(kim, "QUALIFIED");
    await save(metaSource, { isActive: true }); await sweepAdResults();
    same([(await rowsOf(kim)).length, metaTaken.length], [0, atOff], "what happened while it was off isn't sent later");

    // ---- Another workspace, and a demo one.
    await refused(runInWorkspace(otherId, () => results.showResults(otherId, metaSource, "SOURCE")), /SOURCE_NOT_FOUND/, "another workspace sees nothing");
    await refused(runInWorkspace(otherId, () => results.saveResults(worlds.get(otherId)!.admin, metaSource, { scope: "SOURCE", isActive: false, settings: {}, version: null })), /SOURCE_NOT_FOUND|connection/i, "and changes nothing");
    await refused(runInWorkspace(otherId, () => results.listResults(worlds.get(otherId)!.admin, metaSource, "SOURCE")), /SOURCE_NOT_FOUND/, "and lists nothing");
    const stranger = await lead("Stranger", {}, otherId); await q(`update "Lead" set status = 'QUALIFIED' where id = $1`, [stranger]); await sweepAdResults(); same((await rowsOf(stranger)).length, 0, "and its leads aren't sent");
    const demoAdmin = worlds.get(demoId)!.admin, inDemo = <T>(run: () => Promise<T>) => runInWorkspace(demoId, run);
    const demoMeta = await inDemo(() => saveConnection(demoAdmin, null, { kind: "META", name: "Meta" }, { accessToken: TOKEN, appSecret: SECRET, verifyToken: key() }, { appId: "300300" }));
    const demoSource = await inDemo(() => createSource(demoAdmin, { kind: "META", name: "Form", isActive: true, connectionId: demoMeta, settings: { page: { id: "1001", name: "x" }, forms: [] } } as never));
    await inDemo(() => results.saveResults(demoAdmin, demoSource, { scope: "SOURCE", isActive: true, settings: { ...metaSettings, results: [metaResults[0]] }, version: null }));
    const shown = await lead("Shown", {}, demoId); await came(shown, demoSource, "111111111111180", {}, { tenant: demoId }); await q(`update "Lead" set status = 'QUALIFIED' where id = $1`, [shown]); await sweepAdResults();
    check((await one(shown)).status === "LEFT_OUT" && /test workspace/.test((await one(shown)).reason) && metaTaken.length === atOff, "a demo workspace sends nothing");

    // ---- A lead the person may not open.
    const blind = { ...admin, role: { name: "Counsellor", permissions: { recordAccess: "OWN", modules: { leads: "read" } } }, id: randomUUID() };
    const hidden = await here(() => results.listResults(blind, metaSource, "SOURCE"));
    check(hidden.rows.length > 5 && hidden.rows.every((row) => row.leadId === null && row.leadName === null), "without a name and a link");
    const first = await here(() => results.listResults(admin, metaSource, "SOURCE", { before: null })); check(first.rows.some((row) => row.leadName === "Asha" && row.leadId === asha), "the admin sees them");

    // ---- Kept for 400 days, and nothing of anybody anywhere.
    await q(`update "AdResult" set "createdAt" = now() - interval '401 days' where "leadId" = $1`, [asha]); await runHousekeeping(); same((await rowsOf(asha)).length, 0, "old ones are cleared");
    const people = (await q(`select email, phone from "Lead" where "tenantId" = any($1::text[])`, [tenants])).flatMap((row) => [row.email, row.phone, row.phone?.slice(1)]).filter(Boolean) as string[], secrets = [TOKEN, SECRET, DEVELOPER, CLIENT, REFRESH, ACCESS, ...people, ...people.map(hash)];
    const kept = JSON.stringify([await q(`select * from "AdResult" where "tenantId" = any($1::text[])`, [tenants]), await q(`select * from "AdResultPlan" where "tenantId" = any($1::text[])`, [tenants]), await q(`select * from "Notification" where "tenantId" = any($1::text[])`, [tenants]), await q(`select * from "AuditLog" where "tenantId" = any($1::text[]) and "entityType" like 'CAPTURE%'`, [tenants]), await plan(metaSource), await plan(googleSource, "OTHERS", googleId), first]);
    same(secrets.filter((item) => kept.includes(item)), [], "no email, phone, key or scrambled value in a table or an answer");
    same(secrets.filter((item) => logged.join("\n").includes(item)), [], "nor in a log line");
    check(!kept.includes("somebody.private") && !logged.join("\n").includes("somebody.private"), "nor what Meta or Google wrote");
    check((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and metadata::text like '%results%'`, [tenantId]))[0].n >= 6, "each change is in the audit log");

    // ---- A source that is removed takes its results along; those of all other leads end with the last source that reaches them.
    const active = () => q(`select "sourceId" from "AdResultPlan" where "tenantId" = $1 and "connectionId" = $2 and "isActive"`, [tenantId, metaId]);
    const second = await here(() => createSource(admin, { kind: "META", name: "Second form", isActive: true, connectionId: metaId, settings: { page: { id: "1001", name: "The school" }, forms: [{ id: "77", name: "Second" }] } } as never));
    await save(metaSource, { isActive: true, consent: true, settings: { ...metaSettings, results: [metaResults[0]] } }, "OTHERS"); await save(metaSource, { isActive: true });
    same((await active()).length, 2, "both are on"); await here(() => archiveSource(admin, metaSource));
    same((await active()).map((row) => row.sourceId), [null], "the removed source's results are off, the others can still be reached");
    await here(() => archiveSource(admin, second)); same((await active()).length, 0, "nobody can reach them any more: off");
    await here(() => removeConnection(admin, metaId)); checks++;

    say(`ad-results-smoke: ${checks} checks passed`);
  } catch (error) { say(logged.slice(-12).join("\n")); throw error; } finally {
    setMetaHttpForTests(null); setGoogleHttpForTests(null);
    const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
    for (const id of tenants) { for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [id]).catch(() => undefined); await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined); }
  }
}

main().then(() => process.exit(0), (error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exit(1); });
