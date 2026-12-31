/**
 * Local-only real-database check of the rest of the lead sources (docs/crm/LEAD_SOURCES_PLAN.md): Meta's lead forms and
 * the ad costs of Meta and Google against stand-ins, an agency's files, and an agency's own page with its emailed links.
 * Nothing leaves this computer. Temporary tenants. Run: tsx scripts/lead-sources-connected-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { loadCustomFieldValues } from "../src/lib/repositories/custom-field-values-postgres";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import * as agencyPages from "../src/lib/server/capture/agency-page";
import * as connections from "../src/lib/server/capture/connections";
import { setGoogleHttpForTests } from "../src/lib/server/capture/google-ads";
import { processDue, processNow } from "../src/lib/server/capture/intake";
import * as privacy from "../src/lib/repositories/privacy-postgres";
import * as leadStore from "../src/lib/repositories/leads-postgres";
import * as bin from "../src/lib/server/recycle-bin";
import * as metaWay from "../src/lib/server/capture/meta";
import * as metaSetup from "../src/lib/server/capture/meta-setup";
import * as sources from "../src/lib/server/capture/sources";
import * as adCosts from "../src/lib/server/capture/spend";
import { closeUploads } from "../src/lib/server/capture/sweep";
import * as uploads from "../src/lib/server/capture/uploads";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const word = (text: string) => text.replace(/ /g, "-");
const TOKEN = word("stand in access token"), SECRET = word("stand in app secret"), PAGE_TOKEN = word("stand in page token");
const PAGE = "1001", FORM = "2001", OTHER_FORM = "2002", APP = "300300";
const today = new Date().toISOString().slice(0, 10), daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

// As in the app: whoever asks is in their own workspace.
const inOwn = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
  const first = args[0] as string | { tenantId: string };
  return runInWorkspace(typeof first === "string" ? first : first.tenantId, () => work(...args));
};
const [listConnections, readConnection, removeConnection] = [inOwn(connections.listConnections), inOwn(connections.readConnection), inOwn(connections.removeConnection)];
// What the settings and the agency's page ask for; the emailed links, Meta's calls and the worker open the workspace themselves.
const agencyPage = { ...agencyPages, addContact: inOwn(agencyPages.addContact), agencyLeads: inOwn(agencyPages.agencyLeads), listContacts: inOwn(agencyPages.listContacts), removeContact: inOwn(agencyPages.removeContact) };
const meta = { ...metaWay, fetchMissed: inOwn(metaWay.fetchMissed), fetchWeek: inOwn(metaWay.fetchWeek), formsOfPage: inOwn(metaWay.formsOfPage), sweepSoon: inOwn(metaWay.sweepSoon) };
const spend = { ...adCosts, addSpend: inOwn(adCosts.addSpend), campaignsOf: inOwn(adCosts.campaignsOf), listSpend: inOwn(adCosts.listSpend), readSpend: inOwn(adCosts.readSpend), removeSpend: inOwn(adCosts.removeSpend) };
const [addRows, columnsOf, listUploads, startUpload, templateColumns] = [inOwn(uploads.addRows), inOwn(uploads.columnsOf), inOwn(uploads.listUploads), inOwn(uploads.startUpload), inOwn(uploads.templateColumns)];
const [runPrivacyDeleteForLead, deleteLeadsForTenant, restoreFromRecycleBin] = [inOwn(privacy.runPrivacyDeleteForLead), inOwn(leadStore.deleteLeadsForTenant), inOwn(bin.restoreFromRecycleBin)];
const [connect, followPageOf] = [inOwn(metaSetup.connect), inOwn(metaSetup.followPageOf)];
const [createSource, readSource, sourceLog, updateSource] = [inOwn(sources.createSource), inOwn(sources.readSource), inOwn(sources.sourceLog), inOwn(sources.updateSource)];

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, pattern, label); checks++; };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants;

  // ---- Meta's stand-in: checks every call as Meta would.
  const asked: string[] = [], leads = new Map<string, Record<string, unknown>>();
  const askedDays: string[] = [];
  let brokenForm = "", tokenIsOver = false, busy = false, theirHook = "", rights = ["leads_retrieval", "pages_show_list", "pages_read_engagement", "pages_manage_metadata", "ads_read"], currency = "INR", costs: Array<Record<string, unknown>> = [];
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) }) as never;
  const lead = (id: string, formId: string, values: Record<string, string>, more: Record<string, unknown> = {}) => { const row = { id, form_id: formId, created_time: new Date().toISOString(), campaign_name: "June intake", campaign_id: "77", platform: "ig", field_data: Object.entries(values).map(([name, value]) => ({ name, values: [value] })), ...more }; leads.set(id, row); return row; };
  setMetaHttpForTests(async (url, init) => {
    const target = new URL(url), path = target.pathname.replace("/v26.0/", ""), token = init.headers.Authorization.replace("Bearer ", "");
    asked.push(`${init.method} ${path}`);
    assert.ok(![TOKEN, SECRET, PAGE_TOKEN].some((secret) => url.includes(secret)), "no secret in the address");
    if (target.searchParams.get("appsecret_proof") !== createHmac("sha256", SECRET).update(token).digest("hex")) return reply(400, { error: { code: 100, message: "Invalid appsecret_proof provided in the API argument" } });
    if (tokenIsOver && token !== `${APP}|${SECRET}`) return reply(401, { error: { code: 190, message: "Error validating access token" } });
    if (busy) return reply(500, { error: { code: 2, message: "temporary" } });
    if (path === `${APP}/subscriptions`) {
      assert.equal(token, `${APP}|${SECRET}`, "the app's own token");
      if (init.method === "GET") return reply(200, { data: theirHook ? [{ object: "page", callback_url: theirHook, active: true, fields: [{ name: "feed" }] }] : [] });
      const body = JSON.parse(String(init.body));
      assert.ok(body.verify_token && body.fields.includes("leadgen"));
      return reply(200, { success: true });
    }
    if (token === TOKEN) {
      if (path === "me/permissions") return reply(200, { data: rights.map((permission) => ({ permission, status: "granted" })) });
      if (path === "me/accounts") return reply(200, { data: [{ id: PAGE, name: "The school" }] });
      if (path === "me/adaccounts") return reply(200, { data: [{ account_id: "555", name: "Main ads", currency }] });
      if (path === PAGE) return reply(200, { id: PAGE, access_token: PAGE_TOKEN });
      if (path === "act_555") return reply(200, { currency });
      if (path === "act_555/insights") {
        const { since, until } = JSON.parse(target.searchParams.get("time_range")!), only = target.searchParams.has("filtering") ? JSON.parse(target.searchParams.get("filtering")!)[0].value as string[] : null;
        askedDays.push(since);
        return reply(200, { data: costs.filter((item) => String(item.date_start) >= since && String(item.date_start) <= until && (!only || only.includes(String(item.campaign_id)))) });
      }
    }
    if (token === PAGE_TOKEN) {
      if (path === `${PAGE}/subscribed_apps`) return reply(200, { success: true });
      if (path === `${PAGE}/leadgen_forms`) return reply(200, { data: [{ id: FORM, name: "MBA form", status: "ACTIVE", questions: [{ key: "full_name" }, { key: "phone_number" }, { key: "which_city" }] }, { id: OTHER_FORM, name: "BBA form", status: "ACTIVE", questions: [] }] });
      const of = /^(\d+)\/leads$/.exec(path)?.[1];
      if (of && of === brokenForm) return reply(400, { error: { code: 100, message: "Object does not exist" } });
      if (of) return reply(200, { data: [...leads.values()].filter((item) => item.form_id === of) });
      if (leads.has(path)) return reply(200, leads.get(path));
    }
    return reply(400, { error: { code: 100, message: "Unsupported get request" } });
  });
  // ---- Google's stand-in.
  let grantIsOver = false, googleRows: unknown[] = [];
  setGoogleHttpForTests(async (url, init) => {
    if (url.endsWith("/oauth2/v3/token")) { const sent = new URLSearchParams(init.body); assert.equal(sent.get("grant_type"), "refresh_token"); return (grantIsOver ? reply(400, { error: "invalid_grant" }) : reply(200, { access_token: word("stand in google access") })); }
    const account = /customers\/(\d+)\/googleAds:searchStream$/.exec(url)?.[1];
    assert.equal(init.headers["login-customer-id"], "1234567890"); assert.ok(init.headers["developer-token"]);
    if (account === "1234567890") return reply(200, [{ results: [{ customerClient: { id: "9998887776", descriptiveName: "Search ads", currencyCode: "INR" } }] }]);
    return account === "9998887776" ? reply(200, [{ results: googleRows }]) : reply(403, [{ error: { details: [{ errors: [{ errorCode: { authorizationError: "USER_PERMISSION_DENIED" } }] }] } }]);
  });

  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'The school', now())`, [id]);
    const role = randomUUID(), adminId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [role, tenantId, { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write" } }]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, 'ACTIVE', now())`, [adminId, tenantId, `admin.${adminId.slice(0, 8)}@smoke.invalid`, role]);
    const object = randomUUID(), dealObject = randomUUID(), type = randomUUID();
    for (const [id, name] of [[object, "lead"], [dealObject, "opportunity"]]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [id, tenantId, name]);
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "createdAt", "updatedAt") values ($1, $2, $3, 'city', 'City', 'TEXT', true, true, now(), now())`, [randomUUID(), tenantId, object]);
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, tenantId, dealObject]);
    const won = randomUUID();
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, 'New', 1, false, false, now()), ($4, $2, $3, 'Enrolled', 2, true, true, now())`, [randomUUID(), tenantId, type, won]);
    const admin = { id: adminId, tenantId }, here = <T>(run: () => Promise<T>) => runInWorkspace(tenantId, run);
    const city = (id: string) => here(async () => (await loadCustomFieldValues(tenantId, "LEAD", [id])).get(id)?.city);
    const source = async (id: string) => (await here(() => readSource(tenantId, id)))!;
    const make = (input: Record<string, unknown>) => createSource(admin, { kind: "META", isActive: true, connectionId: null, settings: {}, name: "x", ...input } as never);
    const change = async (id: string, over: { settings?: Record<string, unknown>; isActive?: boolean }) => { const now = await source(id); await updateSource(admin, id, { name: now.name, isActive: over.isActive ?? now.isActive, connectionId: now.connectionId, settings: { ...now.settings, ...over.settings } } as never, now.version); };

    // ---- Connecting: the keys are tried first, and never come back.
    const keys = { accessToken: TOKEN, appSecret: SECRET };
    await refused(connect(admin, null, { kind: "META", name: "Meta", appId: APP, keys: { ...keys, appSecret: "wrong" } }), /doesn't belong to this access token/, "a wrong app secret is found out");
    await refused(connect(admin, null, { kind: "META", name: "Meta", appId: "abc", keys }), /app ID/, "the app's id is a number");
    same((await listConnections(tenantId)).length, 0, "nothing is kept of keys that don't work");
    rights = rights.filter((item) => item !== "pages_manage_metadata");
    const first = await connect(admin, null, { kind: "META", name: "Meta", appId: APP, keys });
    let shown = first.connections[0];
    check(shown.config.missing?.length === 1 && /pages_manage_metadata/.test(shown.config.missing[0]), "a right that is missing is named");
    rights.push("pages_manage_metadata");
    theirHook = "https://elsewhere.example/hook";
    shown = (await connect(admin, first.id, { kind: "META", name: "Meta app", appId: APP, keys: {} })).connections[0];
    check(shown.name === "Meta app" && shown.config.hook?.on === false && /another system/.test(shown.config.hook.note ?? "") && !asked.includes(`POST ${APP}/subscriptions`) === false, "an address another system has is left alone");
    theirHook = "";
    shown = (await connect(admin, first.id, { kind: "META", name: "Meta app", appId: APP, keys: {} })).connections[0];
    check(shown.config.hook?.on === true && !shown.config.missing?.length && shown.config.pages?.[0]?.id === PAGE && shown.config.accounts?.[0]?.id === "555", "it knows its page and ad account");
    const raw = JSON.stringify(await q(`select * from "CaptureConnection" where id = $1`, [first.id])) + JSON.stringify(shown) + JSON.stringify(await q(`select * from "AuditLog" where "tenantId" = $1`, [tenantId]));
    check(![TOKEN, SECRET].some((secret) => raw.includes(secret)), "the keys are nowhere to be read");

    // Meta's check of the address.
    const connection = (await here(() => readConnection(tenantId, first.id)))!, verify = (await import("../src/lib/server/capture/connections")).keysOf<any>(connection).verifyToken;
    const ask = (token: string) => meta.verifyMetaHook(first.id, new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "12345" }));
    same([await ask(verify), await ask("no"), await meta.verifyMetaHook(randomUUID(), new URLSearchParams({ "hub.mode": "subscribe", "hub.verify_token": verify, "hub.challenge": "1" }))], ["12345", null, null], "only the right word is answered");

    // ---- Forms and leads.
    await refused(make({ name: "No page", connectionId: first.id }), /page/i, "a Meta source needs a page");
    const mba = await make({ name: "MBA on Instagram", connectionId: first.id, settings: { page: { id: PAGE, name: "The school" }, forms: [{ id: FORM, name: "MBA form" }], makes: "BOTH", typeId: type, mapping: [{ from: "which_city", to: "custom:city" }] } });
    same(await here(() => followPageOf(tenantId, mba)), null, "the page tells the app of new leads");
    same((await here(() => meta.formsOfPage(connection, PAGE))).map((form) => [form.id, form.questions.length]), [[FORM, 3], [OTHER_FORM, 0]], "the forms of a page with their questions");
    const news = (id: string, formId = FORM) => Buffer.from(`{"object":"page","entry":[{"id":"${PAGE}","changes":[{"field":"leadgen","value":{"leadgen_id":${id},"form_id":"${formId}","page_id":"${PAGE}"}}]}]}`);
    const signed = (body: Buffer) => `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
    const post = async (body: Buffer, signature: string | null = signed(body)) => { const got = await meta.receiveMetaHook(first.id, body, signature); if (got) await meta.processMetaNews(got); return got; };
    lead("90000000000000001", FORM, { full_name: "Asha", phone_number: "+919800000501", which_city: "Pune" });
    same([await post(news("90000000000000001"), null), await post(news("90000000000000001"), signed(Buffer.from("x")))], [null, null], "without Meta's signature nothing is taken");
    const got = await post(news("90000000000000001")), [event] = await q(`select * from "CaptureEvent" where id = $1`, [got!.eventIds[0]]);
    const [asha] = await q(`select * from "Lead" where id = $1`, [event.leadId]);
    check(event.status === "DONE" && asha.name === "Asha" && asha.phone === "+919800000501" && (await city(asha.id)) === "Pune" && asha.source === "MBA on Instagram", "a lead of the form is made");
    check(event.opportunityId && event.campaign.campaign === "June intake" && event.campaign.form === "MBA form" && event.payload === null, "with an opportunity and its campaign, and nothing kept twice");
    same((await post(news("90000000000000001")))!.eventIds, [], "Meta telling it twice makes one");
    await post(news("90000000000000002", OTHER_FORM));
    check((await listConnections(tenantId))[0].config.unmatched?.formId === OTHER_FORM && (await q(`select 1 from "CaptureEvent" where "externalId" like '%90000000000000002'`)).length === 0, "a form no source takes is said, not kept");
    lead("90000000000000003", FORM, { full_name: "<test lead: dummy data for full_name>", phone_number: "<test lead: dummy data for phone_number>" });
    const tested = await post(news("90000000000000003"));
    check((await q(`select status from "CaptureEvent" where id = $1`, [tested!.eventIds[0]]))[0].status === "TEST", "Meta's test lead makes nothing");

    // Meta is away for a moment: tried again later. A lead it doesn't give: refused in words.
    busy = true; lead("90000000000000004", FORM, { full_name: "Bala", phone_number: "9800000502" });
    const later = (await post(news("90000000000000004")))!.eventIds[0];
    check((await q(`select status, attempts, "leadId" from "CaptureEvent" where id = $1`, [later]))[0].status === "WAITING", "when Meta is away the lead waits");
    busy = false;
    await q(`update "CaptureEvent" set "nextAttemptAt" = now() where id = $1`, [later]);
    check((await here(() => processNow(tenantId, later))).state === "DONE", "and is made later");
    const gone = (await post(news("90000000000000009")))!.eventIds[0], [lost] = await q(`select status, reason from "CaptureEvent" where id = $1`, [gone]);
    check(lost.status === "REFUSED" && /Meta doesn't give this lead/.test(lost.reason), "a lead Meta doesn't give is listed with the reason");

    // Missed ones are found by the hourly look, once.
    lead("90000000000000005", FORM, { full_name: "Chitra", phone_number: "9800000503" }); lead("90000000000000006", OTHER_FORM, { full_name: "Not ours", phone_number: "9800000504" });
    await meta.sweepSoon(tenantId, mba);
    // Only this workspace's: other workspaces of a shared test database are left out by asking for the source itself.
    same(await here(async () => meta.fetchMissed(await source(mba), new Date(Date.now() - 86_400_000))), 1, "the missed lead is found");
    same(await here(async () => meta.fetchWeek(await source(mba))), 0, "and not a second time");
    await here(() => processDue({ until: Date.now() + 20_000, tenantId }));
    check((await q(`select 1 from "Lead" where "tenantId" = $1 and name = 'Chitra'`, [tenantId])).length === 1 && (await q(`select 1 from "Lead" where "tenantId" = $1 and name = 'Not ours'`, [tenantId])).length === 0, "a form of another source isn't touched");

    // The token is over: said once to the admins, the leads wait, and all is well with a new one.
    tokenIsOver = true; meta.forgetPageTokens();
    const stuck = (await post((lead("90000000000000007", FORM, { full_name: "Dev", phone_number: "9800000505" }), news("90000000000000007"))))!.eventIds[0];
    await here(() => processNow(tenantId, stuck));
    const told = async () => (await q(`select 1 from "Notification" where "tenantId" = $1 and title like 'A lead source connection%'`, [tenantId])).length;
    check(/access token/.test((await listConnections(tenantId))[0].lastError ?? "") && (await told()) === 1, "the admins are told once that the token is over");
    tokenIsOver = false;
    await connect(admin, first.id, { kind: "META", name: "Meta app", appId: APP, keys: { accessToken: TOKEN } });
    check((await here(() => processNow(tenantId, stuck))).state === "DONE" && (await listConnections(tenantId))[0].lastError === null, "with a new token the lead is made");
    await change(mba, { isActive: false });
    same((await post(news("90000000000000008")))!.eventIds, [], "a source that is off takes nothing");
    await change(mba, { isActive: true });

    // Somebody the CRM knows: what a form anybody can fill in says never fills or changes the phone or email.
    const known = async (id: string) => (await q(`select phone, email from "Lead" where id = $1`, [id]))[0];
    lead("90000000000000010", FORM, { full_name: "Asha", phone_number: "+919800000501", email: "stranger@home.example" });
    const [claimed] = await q(`select "leadId", "leadFields" from "CaptureEvent" where id = $1`, [(await post(news("90000000000000010")))!.eventIds[0]]);
    same([claimed.leadId, claimed.leadFields.find((item: any) => item.key === "email").outcome, await known(asha.id)], [asha.id, "KEPT", { phone: "+919800000501", email: null }], "an ad's form can't put its email on a lead the CRM has");

    // The hourly look: an hour that failed is made up for, and one form that can't be read doesn't hold up the others.
    const swept = async () => (await q(`select "sweptAt", "lastError" from "CaptureSource" where id = $1`, [mba]))[0];
    lead("90000000000000011", FORM, { full_name: "Gita", phone_number: "9800000511" });
    const before1 = (await swept()).sweptAt;
    tokenIsOver = true; meta.forgetPageTokens(); await meta.sweepSoon(tenantId, mba); await meta.sweepMeta(Date.now() + 15_000);
    same((await swept()).sweptAt, before1, "an hour that failed doesn't count as looked through");
    tokenIsOver = false; await connect(admin, first.id, { kind: "META", name: "Meta app", appId: APP, keys: { accessToken: TOKEN } });
    await change(mba, { settings: { forms: [{ id: "2009", name: "Old form" }, { id: FORM, name: "MBA form" }] } });
    brokenForm = "2009"; await meta.sweepMeta(Date.now() + 15_000); brokenForm = "";
    check((await q(`select 1 from "CaptureEvent" where "sourceId" = $1 and "externalId" like '%90000000000000011'`, [mba])).length === 1 && /“Old form”/.test((await swept()).lastError), "its leads are found the next time, and the form that can't be read is named");
    await change(mba, { settings: { forms: [{ id: FORM, name: "MBA form" }] } }); await meta.sweepSoon(tenantId, mba); await meta.sweepMeta(Date.now() + 15_000);
    check((await swept()).lastError === null && (await swept()).sweptAt, "and all is well again");
    await here(() => processDue({ until: Date.now() + 20_000, tenantId }));

    // A lead that is deleted doesn't come back by itself; from the recycle bin it does, with its row; an erased one never.
    const gita = (await q(`select id from "Lead" where "tenantId" = $1 and name = 'Gita'`, [tenantId]))[0].id, boss = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write" } } } } as any;
    const rowsOf = () => q(`select status, "leadId", "personKeys", payload, "leadFields" from "CaptureEvent" where "sourceId" = $1 and "externalId" like '%90000000000000011'`, [mba]);
    const lookAgain = async () => { const found = await here(async () => meta.fetchWeek(await source(mba))); await here(() => processDue({ until: Date.now() + 20_000, tenantId })); return found; };
    const listed = async () => (await sourceLog(tenantId, mba)).rows.length, listedBefore = await listed();
    await here(async () => { await q(`delete from "Opportunity" where "leadId" = $1`, [gita]); await deleteLeadsForTenant(boss, [gita]); });
    same([await rowsOf(), await lookAgain(), (await q(`select 1 from "Lead" where "tenantId" = $1 and name = 'Gita'`, [tenantId])).length, await listed()], [[{ status: "GONE", leadId: null, personKeys: [], payload: null, leadFields: null }], 0, 0, listedBefore - 1], "a deleted lead stays deleted though Meta still has it, and nothing of it is kept or listed");
    const [binned] = await q(`select id from "RecycleBinItem" where "tenantId" = $1 and "recordId" = $2`, [tenantId, gita]);
    same((await here(() => restoreFromRecycleBin(boss, [binned.id]))).restored, 1, "it can be restored");
    same([(await rowsOf()).map((item) => [item.status, item.leadId]), await lookAgain(), await listed()], [[["DONE", gita]], 0, listedBefore], "with where it came from, once");
    await here(() => runPrivacyDeleteForLead(boss, gita));
    same([(await rowsOf()).map((item) => [item.status, item.leadId, item.leadFields]), await lookAgain()], [[["GONE", null, null]], 0], "somebody whose data was erased isn't fetched again");

    // ---- What the ads cost.
    costs = [{ date_start: daysAgo(2), campaign_id: "77", campaign_name: "June intake", spend: "1200.50", clicks: "40", impressions: "900" }, { date_start: daysAgo(1), campaign_id: "77", campaign_name: "June intake", spend: "300", clicks: "9", impressions: "200" }, { date_start: daysAgo(1), campaign_id: "88", campaign_name: "Other", spend: "5000", clicks: "1", impressions: "1" }];
    same((await here(() => spend.campaignsOf(tenantId, first.id, "555"))).map((item) => [item.id, item.amount]), [["88", 5000], ["77", 1500.5]], "the campaigns to choose from");
    await change(mba, { settings: { spend: { connectionId: first.id, accountId: "555", campaigns: ["77"] } } });
    same(await here(async () => spend.readSpend(await source(mba))), 2, "two days are read");
    costs[1].spend = "350";
    await here(async () => spend.readSpend(await source(mba)));
    const total = async (id: string) => Number((await q(`select coalesce(sum(amount), 0) as total from "CaptureSpend" where "sourceId" = $1`, [id]))[0].total);
    same(await total(mba), 1550.5, "a day that Meta corrects isn't counted twice");
    askedDays.length = 0; await q(`update "CaptureSource" set "spendReadAt" = now() - interval '30 days' where id = $1`, [mba]);
    await here(async () => spend.readSpend(await source(mba)));
    check(askedDays[0] === daysAgo(37) && askedDays.length === 4 && (await total(mba)) === 1550.5, "after a month without an answer the whole gap is read, in parts");
    currency = "USD";
    await refused(here(async () => spend.readSpend(await source(mba))), /USD/, "costs in another currency aren't added up");
    same(await total(mba), 1550.5, "and what was read stays");
    currency = "INR";
    await refused(make({ name: "Same ads", connectionId: first.id, settings: { page: { id: PAGE, name: "" }, forms: [{ id: OTHER_FORM, name: "" }], spend: { connectionId: first.id, accountId: "555", campaigns: ["77"] } } }), /count|same/i, "two sources can't count the same campaign");
    const secondWay = await connect(admin, null, { kind: "META", name: "Meta again", appId: APP, keys });
    await refused(make({ name: "Same ads", connectionId: secondWay.id, settings: { page: { id: PAGE, name: "" }, forms: [{ id: OTHER_FORM, name: "" }], spend: { connectionId: secondWay.id, accountId: "555", campaigns: ["77"] } } }), /count|same/i, "nor through another connection to the same ad account");
    await removeConnection(admin, secondWay.id);

    const googleKeys = { developerToken: word("stand in developer token"), clientSecret: word("stand in client secret"), refreshToken: word("stand in refresh token") };
    await refused(connect(admin, null, { kind: "GOOGLE_ADS", name: "Google", clientId: "client", managerId: "123", keys: googleKeys }), /ten digits/, "the account number has ten digits");
    const google = await connect(admin, null, { kind: "GOOGLE_ADS", name: "Google", clientId: "client", managerId: "123-456-7890", keys: googleKeys });
    same(google.connections.find((item) => item.id === google.id)!.config.accounts, [{ id: "9998887776", name: "Search ads", currency: "INR" }], "Google's ad accounts");
    const search = await make({ kind: "GOOGLE_ADS", name: "Search ads", settings: { spend: { connectionId: google.id, accountId: "9998887776", campaigns: [] } } });
    googleRows = [{ segments: { date: daysAgo(1) }, campaign: { id: "1", name: "Brand" }, metrics: { costMicros: "2500000000", clicks: "10", impressions: "100" }, customer: { currencyCode: "INR" } }];
    await here(async () => spend.readSpend(await source(search)));
    same(await total(search), 2500, "Google's millionths become rupees");
    grantIsOver = true; const toldBefore = await told();
    await refused(here(async () => spend.readSpend(await source(search))), /refresh token/, "a refresh token that is over");
    check(/refresh token/.test((await listConnections(tenantId)).find((item) => item.id === google.id)!.lastError ?? "") && (await told()) === toldBefore + 1, "is told to the admins");
    grantIsOver = false;
    await refused(removeConnection(admin, google.id), /Search ads/, "a connection in use isn't removed");

    // Typed in.
    await refused(spend.addSpend(admin, search, { fromDay: today, toDay: daysAgo(3), amount: 5 }), /last day/, "a period the wrong way round");
    const typed = await spend.addSpend(admin, search, { fromDay: daysAgo(30), toDay: daysAgo(1), amount: 9000, note: "Agency fee" });
    same((await here(() => spend.listSpend(tenantId, search))).map((item) => [item.origin, item.amount]).sort(), [["GOOGLE_ADS", 2500], ["TYPED", 9000]], "both kinds are listed");
    await refused(spend.removeSpend({ id: adminId, tenantId: otherId }, search, typed), /SPEND_NOT_FOUND/, "not from another workspace");
    await spend.removeSpend(admin, search, typed); same(await total(search), 2500, "and it can be taken out again");

    // ---- An agency's file.
    const agency = await make({ kind: "AGENCY", name: "Bright Leads", settings: { makes: "BOTH", typeId: type, mapping: [{ from: "Town", to: "custom:city" }], shows: ["STATUS", "CONTACTED", "STAGE", "ENROLLED"] } });
    same(await here(async () => templateColumns(await source(agency))), ["Name", "Phone", "Email", "Town"], "the template has the usual columns and the matched ones");
    same((await here(async () => columnsOf(await source(agency), ["Student Name", "Mobile No.", "Town", "Shoe size"]))).map((item) => item.goesTo), ["Name", "Phone", "City", null], "where each column goes");
    await refused(here(async () => startUpload(await source(agency), { fileName: "a.csv", total: 1, columns: ["Name", "Town"] }, {})), /phone number or an email/, "a file without phone or email");
    const upload = await here(async () => startUpload(await source(agency), { fileName: "june.xlsx", total: 4, columns: ["Name", "Phone", "Town"] }, { userId: adminId }));
    const rows = [{ number: 2, values: { Name: "Esha", Phone: "9800000601", Town: "Nagpur" } }, { number: 3, values: { Name: "Asha again", Phone: "9800000501", Town: "Delhi" } }, { number: 4, values: { Name: "No phone" } }, { number: 5, values: { Name: "Farid", Phone: "9800000602" } }];
    same(await here(async () => addRows(await source(agency), upload, { rows: rows.slice(0, 2), last: false })), { received: 2 }, "the first part");
    same(await here(async () => addRows(await source(agency), upload, { rows: rows.slice(0, 2), last: false })), { received: 2 }, "the same part again changes nothing");
    await refused(here(async () => addRows(await source(agency), upload, { rows: [6, 7, 8].map((number) => ({ number, values: { Phone: "9800000699" } })), last: false })), /more rows/, "more rows than announced");
    same(await here(async () => addRows(await source(agency), upload, { rows: rows.slice(2), last: true })), { received: 4 }, "the last part");
    same(await here(async () => addRows(await source(agency), upload, { rows: rows.slice(2), last: true })), { received: 4 }, "a last part sent twice is fine");
    await refused(here(async () => addRows(await source(mba), upload, { rows: [], last: true })), /UPLOAD_NOT_FOUND/, "not through another source");
    const [keyed] = await q(`select "personKeys" from "CaptureEvent" where "uploadId" = $1 and "rowNumber" = 2`, [upload]);
    check(keyed.personKeys.length === 1 && /9800000601$/.test(keyed.personKeys[0]), "a waiting row can be found by its phone number");
    await here(() => processDue({ until: Date.now() + 30_000, tenantId })); await closeUploads();
    const [file] = await here(() => listUploads(tenantId, agency, { staffNames: true }));
    same([file.status, file.total, file.waiting, file.made, file.again, file.refused, file.by], ["DONE", 4, 0, 2, 1, 1, "Admin"], "the file's result");
    const [kept] = await q(`select name from "Lead" where id = $1`, [asha.id]);
    check(kept.name === "Asha" && (await city(asha.id)) === "Pune", "what the CRM had stays, by the rules");

    // ---- The agency's page.
    const person = await agencyPage.addContact(admin, agency, { email: " Ravi@Agency.Example ", name: "Ravi" }), mail = async () => q(`select body, subject, "sourceType" from "CommunicationOutbox" where "tenantId" = $1 and recipient = 'ravi@agency.example' order by "createdAt" desc`, [tenantId]);
    const linkOf = (body: string) => /#in=([A-Za-z0-9_-]{43})/.exec(body)?.[1] ?? "";
    const [invitation] = await mail(), token = linkOf(invitation?.body ?? "");
    check(token && invitation.sourceType === "PORTAL_CODE" && !JSON.stringify(await q(`select * from "CaptureAccess" where "tenantId" = $1`, [tenantId])).includes(token), "the invitation has a link, of which only a hash is kept");
    same([await agencyPage.signIn(mba, token), await agencyPage.signIn(agency, token.replace(/^./, (c) => (c === "A" ? "B" : "A")))], [null, null], "a link works on its own page only");
    const session = (await agencyPage.signIn(agency, token))!;
    same(await agencyPage.signIn(agency, token), null, "and once");
    const who = (await agencyPage.visitor(agency, session.session))!;
    check(who.contact.email === "ravi@agency.example" && who.source.workspace === "The school" && (await agencyPage.visitor(mba, session.session)) === null && (await agencyPage.visitor(agency, token)) === null, "signed in to this page only");
    const before = (await mail()).length;
    await agencyPage.askForLink(agency, "stranger@agency.example"); await agencyPage.askForLink(randomUUID(), "ravi@agency.example");
    check((await mail()).length === before && (await q(`select 1 from "CommunicationOutbox" where "tenantId" = $1 and recipient = 'stranger@agency.example'`, [tenantId])).length === 0, "nobody else gets a link");
    await agencyPage.askForLink(agency, "RAVI@agency.example");
    const second = linkOf((await mail())[0].body);
    await q(`update "CaptureAccess" set "expiresAt" = now() - interval '1 second' where "tenantId" = $1 and kind = 'LINK' and "usedAt" is null`, [tenantId]);
    check(second !== token && (await agencyPage.signIn(agency, second)) === null, "a link that is too old doesn't work");

    // What it sees: its own rows, and how the ones it brought are doing.
    const esha = (await q(`select id from "Lead" where "tenantId" = $1 and name = 'Esha'`, [tenantId]))[0].id;
    await q(`update "Opportunity" set "stageId" = $2 where "leadId" = $1`, [esha, won]);
    await q(`update "Lead" set phone = '+919811111111', "phoneNational" = '9811111111', email = 'private@home.example' where id = $1`, [esha]);
    const page = await here(() => agencyPage.agencyLeads(who.source)), by = (row: number) => page.rows.find((item) => item.row === row)!;
    same(page.rows.map((item) => [item.row, item.state]), [[2, "NEW"], [3, "KNOWN"], [4, "REFUSED"], [5, "NEW"]], "its rows in the order of the file");
    check(by(2).stage === "Enrolled" && by(2).enrolled === true && by(2).contacted === false && by(5).enrolled === false, "how the new ones are doing");
    check(by(2).phone === "+919800000601" && !JSON.stringify(page).includes("private@home.example") && !JSON.stringify(page).includes("9811111111"), "what the CRM learned later isn't shown");
    check(!("status" in by(3)) && !("stage" in by(3)) && !JSON.stringify(by(3)).includes("Pune"), "nothing about somebody the CRM already had");
    check(/phone|email/i.test(by(4).reason ?? ""), "a refused row says why");
    same((await here(() => agencyPage.agencyLeads(who.source, { filter: "REFUSED" }))).rows.length, 1, "and can be filtered");
    await change(agency, { settings: { shows: [] } });
    const quiet = (await agencyPage.visitor(agency, session.session))!;
    check(!("status" in (await here(() => agencyPage.agencyLeads(quiet.source))).rows[0]), "with nothing chosen, nothing is shown");
    same((await here(() => agencyPage.agencyLeads(await0(who.source, mba)))).rows.some((item) => item.name === "Esha"), false, "another source's leads are never in it");

    // Taken off the list: out at once.
    await agencyPage.removeContact(admin, agency, person.id);
    same([await agencyPage.visitor(agency, session.session), (await agencyPage.listContacts(tenantId, agency)).length], [null, 0], "somebody who is removed is out at once");
    await agencyPage.addContact(admin, agency, { email: "ravi@agency.example" });
    const again = (await agencyPage.signIn(agency, linkOf((await mail())[0].body)))!;
    await agencyPage.signOut(who.source, again.session);
    same(await agencyPage.visitor(agency, again.session), null, "signing out ends it");
    await refused(agencyPage.addContact({ id: adminId, tenantId: otherId }, agency, { email: "x@y.example" }), /SOURCE_NOT_FOUND/, "another workspace can't add anybody");
    check((await sourceLog(tenantId, agency)).rows.length === 4, "the admin sees the same rows");

    console.log(`lead-sources-connected-smoke: ${checks} checks passed`);
  } finally {
    setMetaHttpForTests(null); setGoogleHttpForTests(null);
    for (const id of tenants) await cleanUp(q, id);
  }
}
/** The same visitor with another source's id, as if the page mixed them up. */
const await0 = <T extends { id: string }>(source: T, id: string): T => ({ ...source, id });

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
