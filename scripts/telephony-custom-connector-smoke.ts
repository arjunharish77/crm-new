/**
 * Local-only real-database check for the custom phone connector:
 *   - click-to-call goes through the dialler transport with the call log id, callback URL, the
 *     agent's extension and the team caller ID in the request, and stores the dialler's call id;
 *   - a call update echoing the CRM call id updates that call (no second row);
 *   - a form-encoded update to the secret URL is mapped by the workspace's field names, and its
 *     status word is mapped case-insensitively (BUSY / noanswer);
 *   - an inbound update from a known number links the lead and pops up for its owner; from an
 *     unknown number it pops up for the default queue team, and with no queue team for the admins;
 *   - a call to a team's own number pops up for that team;
 *   - a wrong token is a 404 and records nothing;
 *   - the inbound call's activity names the phone system, not a person;
 *   - the inbound routing lookup answers the lead's owner (Agents-table phone, else profile phone,
 *     never the default agent phone), found: false for an unknown caller, several owners, a
 *     deleted owner or an owner with no phone, a uniform 404 for a wrong token, and records nothing.
 * The dialler is a stand-in installed through the telephony transport seam (the SSRF guard
 * refuses local servers). Temporary tenant, removed afterwards.
 * Run: tsx scripts/telephony-custom-connector-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { buildClickToCallPayloadForTenant } from "../src/lib/server/telephony-click-to-call";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { openCallUpdateToken } from "../src/lib/server/telephony-call-update-token";
import { GET as callUpdateGet, POST as callUpdatePost } from "../src/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route";
import { GET as routingGet } from "../src/app/api/integrations/telephony/routing/u/[settingId]/[token]/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const dnsPromises = require("node:dns/promises");

const PUBLIC_URL = "https://crm.smoke.invalid";
const DIALLER_URL = "https://dialer.smoke.example/api/outboundcall";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const savedAppUrl = process.env.APP_URL;
  process.env.APP_URL = PUBLIC_URL; // callback URLs are built from it
  // Save checks the dialler host with a real DNS lookup; the stand-in host resolves to a public
  // address here so the smoke never depends on the internet. Every other name resolves normally.
  const realLookup = dnsPromises.lookup;
  dnsPromises.lookup = (hostname: string, options?: unknown) =>
    String(hostname).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(hostname, options);
  const sent: Array<{ url: string; init: any }> = [];
  setTelephonyTransportForTests(async (url, init) => {
    sent.push({ url, init });
    return { status: 200, ok: true, headers: new Headers(), text: JSON.stringify({ msg: "success", callid: `MC-${sent.length}` }), truncated: false } as any;
  });

  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Custom connector smoke', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    for (const name of ["lead", "opportunity", "activity"]) {
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), tenantId, name]);
    }
    const adminPermissions = { recordAccess: "ALL", modules: { admin: "full" } };
    const repPermissions = { recordAccess: "OWN" };
    const adminRole = randomUUID();
    const repRole = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now()), ($4, $2, 'Smoke rep', $5, now())`,
      [adminRole, tenantId, adminPermissions, repRole, repPermissions]);
    const team = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenantId, name]);
      return id;
    };
    const admissionsTeamId = await team("Admissions");
    const queueTeamId = await team("Front desk");
    const person = async (name: string, roleId: string, teamId: string | null = null) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, now())`,
        [id, tenantId, `connector.${id.slice(0, 8)}@smoke.invalid`, name, roleId, teamId]);
      return id;
    };
    // The admin is created first: the oldest user is the placeholder author of agent-less updates, never
    // their agent (22 Dec 2026; scripts/telephony-mcube-agent-smoke.ts checks the attribution).
    const adminUser = { id: await person("Smoke admin", adminRole), tenantId, isTenantAdmin: true, role: { permissions: adminPermissions } } as any;
    const rep = { id: await person("Smoke rep", repRole, admissionsTeamId), tenantId, isTenantAdmin: false, role: { permissions: repPermissions } } as any;
    const ownerUserId = await person("Smoke owner", repRole);
    const queueA = await person("Smoke queue A", repRole);
    const queueB = await person("Smoke queue B", repRole);
    for (const userId of [queueA, queueB]) {
      await q(`insert into "TeamMember" (id, "tenantId", "teamId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, queueTeamId, userId]);
    }
    const objectId = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead'`, [tenantId])).rows[0].id;
    const lead = async (name: string, national: string, ownerId: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`,
        [id, tenantId, objectId, name, `+91${national}`, national, ownerId]);
      return id;
    };
    const ashaLeadId = await lead("Asha", "9876543210", ownerUserId);
    const raviLeadId = await lead("Ravi", "9123456780", rep.id);

    const saved = await saveTelephonySettingsForTenant(adminUser, {
      provider: "custom", customProviderName: "Smoke dialler", isActive: true,
      clickToCallUrl: DIALLER_URL, clickToCallMethod: "POST", clickToCallRequestType: "FORM",
      clickToCallTemplate: "exenumber={{agent.phone.national}}&custnumber={{lead.phone.national}}&ext={{agent.extension}}&cli={{callerId.national}}&refid={{call.id}}&refurl={{callbackUrl}}",
      clickToCallResponseKeyword: "success", clickToCallResponseCallIdPath: "callid",
      outboundCallerId: "8045000000", inboundNumber: "8045000000",
      userAgentMappings: [{ userId: rep.id, phoneNumber: "9000000001", agentId: "201" }],
      callUpdateFieldMap: { crmCallId: "refid", providerCallId: "callid", status: "dialstatus", from: "callfrom", to: "callto", direction: "direction", duration: "duration", agentId: "empid" },
      callStatusMappings: [{ provider: "ANSWER", crm: "completed" }, { provider: "BUSY", crm: "busy" }, { provider: "noanswer", crm: "no-answer" }],
      enableTeamAssignment: true,
      teamTelephony: [{ teamId: admissionsTeamId, callerId: "8045000001", inboundNumber: "8045000002", agentPanelUrl: "" }],
      defaultCallQueueTeamId: queueTeamId, enableAgentPopup: true,
      // Calling quiet hours (on by default) would block the click-to-call when this runs at night.
      callingQuietHours: { enabled: false },
    });
    const settingId = String(saved.id);
    // G5 review fix 7: the token is stored sealed; it is opened here as the URL routes open it.
    const storedToken = (await q(`select "webhookToken", "tenantId"::text as "tenantId" from "IntegrationSetting" where id = $1`, [settingId])).rows[0];
    check(!/^[0-9a-f]{64}$/.test(storedToken.webhookToken), "the call-update token is not stored in clear");
    const token = openCallUpdateToken(storedToken.webhookToken, storedToken.tenantId, settingId) ?? "";
    check(/^[0-9a-f]{64}$/.test(token), "the workspace has a 64-hex call-update token");

    // ---- Click-to-call through the custom connector (the rep is on Admissions: team caller ID) ----
    const result: any = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9123456780", leadId: raviLeadId });
    check(result.success && result.callLogId, "click-to-call succeeded and returned the call log id");
    check(sent.length === 1, "the request went through the dialler transport");
    equal([sent[0].url, sent[0].init.method, sent[0].init.headers["Content-Type"]], [DIALLER_URL, "POST", "application/x-www-form-urlencoded"], "a form POST to the dialler URL");
    const form = new URLSearchParams(String(sent[0].init.body));
    equal(form.get("refid"), result.callLogId, "the CRM call log id is in the request");
    equal([form.get("ext"), form.get("exenumber"), form.get("custnumber")], ["201", "9000000001", "9123456780"], "agent extension, mapped agent phone and the lead's national number are used");
    equal(form.get("cli"), "8045000001", "the rep's team caller ID is used");
    equal(form.get("refurl"), `${PUBLIC_URL}/api/integrations/telephony/webhook/u/${settingId}/${token}`, "the callback URL is the secret call-update URL");
    const logged = (await q(`select "providerCallId", "fromNumber", status, "leadId" from "TelephonyCallLog" where id = $1`, [result.callLogId])).rows[0];
    equal([logged.providerCallId, logged.fromNumber, logged.status, logged.leadId], ["MC-1", "+918045000001", "dialing", raviLeadId], "the dialler's call id and the team caller ID are stored");

    const post = (body: string, contentType: string, useToken = token) => callUpdatePost(
      new Request(`http://localhost/api/integrations/telephony/webhook/u/${settingId}/${useToken}`, { method: "POST", headers: { "content-type": contentType }, body }),
      { params: Promise.resolve({ settingId, token: useToken }) });
    const outboundRows = async () => (await q(`select id, status, duration, "ringSeconds" from "TelephonyCallLog" where "tenantId" = $1 and direction = 'OUTBOUND' order by "createdAt"`, [tenantId])).rows;

    // ---- The echoed CRM call id (JSON); status mapped case-insensitively ----
    let response = await post(JSON.stringify({ refid: result.callLogId, dialstatus: "answer", duration: "00:01:35", ring_time: "12" }), "application/json");
    check(response.status === 200, "the echoed update is accepted");
    equal((await response.json()).callLogId, result.callLogId, "it answers with the same call");
    let rows = await outboundRows();
    check(rows.length === 1 && rows[0].status === "completed" && rows[0].duration === 95, "the same row is updated: answer -> completed, 95 s");
    equal(rows[0].ringSeconds, 12, "the ring time is kept beside the length");
    await post(JSON.stringify({ refid: result.callLogId, dialstatus: "answer" }), "application/json");
    equal((await outboundRows())[0].ringSeconds, 12, "a later update without a ring time keeps it");

    // ---- A second call matched by the dialler's call id, from a form post; BUSY -> busy ----
    // The same person and number again: only after 10 seconds (INT-19; scripts/second-press-smoke.ts).
    await assert.rejects(buildClickToCallPayloadForTenant(rep, { phoneNumber: "9123456780", leadId: raviLeadId }), { code: "CALL_JUST_PLACED" }); checks++;
    await q(`update "RequestIdempotencyKey" set "createdAt" = "createdAt" - interval '11 seconds' where "tenantId" = $1 and source = $2`, [tenantId, `call:${rep.id}`]);
    const second: any = await buildClickToCallPayloadForTenant(rep, { phoneNumber: "9123456780", leadId: raviLeadId });
    check(second.success && sent.length === 2, "the second call went through the dialler transport");
    response = await post("callid=MC-2&dialstatus=BUSY", "application/x-www-form-urlencoded");
    check(response.status === 200, "the form update is accepted");
    equal((await q(`select status from "TelephonyCallLog" where id = $1`, [second.callLogId])).rows[0].status, "busy", "matched by the dialler's call id; BUSY -> busy");
    rows = await outboundRows();
    check(rows.length === 2, "no extra row was created for either update");

    const popup = async (callLogId: string) => {
      const found = (await q(`select "userId", data->>'routedBy' as reason from "Notification" where "tenantId" = $1 and data->>'type' = 'INBOUND_CALL' and data->>'callLogId' = $2`, [tenantId, callLogId])).rows;
      return { users: found.map((row) => String(row.userId)).sort(), reasons: [...new Set(found.map((row) => row.reason))] };
    };
    const inboundRow = async (providerCallId: string) => (await q(`select id, "leadId", status, direction from "TelephonyCallLog" where "tenantId" = $1 and "providerCallId" = $2`, [tenantId, providerCallId])).rows;

    // ---- GET with a query string; inbound from Asha's number: lead linked, popup to her owner ----
    response = await callUpdateGet(
      new Request(`http://localhost/api/integrations/telephony/webhook/u/${settingId}/${token}?callid=IN-1&direction=inbound&callfrom=09876543210&callto=8045000000&dialstatus=NoAnswer`),
      { params: Promise.resolve({ settingId, token }) });
    check(response.status === 200, "the GET update is accepted");
    const [inbound] = await inboundRow("IN-1");
    equal([inbound?.direction, inbound?.leadId, inbound?.status], ["INBOUND", ashaLeadId, "no-answer"], "inbound linked to the matching lead; NoAnswer -> no-answer");
    equal(await popup(inbound.id), { users: [ownerUserId], reasons: ["lead-owner"] }, "the popup went to the lead's owner");

    // ---- Unknown caller: the default queue team; then with no queue team: the admins ----
    response = await post("callid=IN-2&direction=in&callfrom=9999988888&callto=8045000000&dialstatus=ringing", "application/x-www-form-urlencoded");
    const [unknownCaller] = await inboundRow("IN-2");
    check(response.status === 200 && unknownCaller?.leadId === null, "an unknown caller is logged without a lead");
    equal(await popup(unknownCaller.id), { users: [queueA, queueB].sort(), reasons: ["queue-team"] }, "an unknown caller pops up for the queue team");
    await q(`update "IntegrationSetting" set config = config - 'defaultCallQueueTeamId' where id = $1`, [settingId]);
    await post("callid=IN-3&direction=in&callfrom=9999977777&callto=8045000000&dialstatus=ringing", "application/x-www-form-urlencoded");
    const [noQueue] = await inboundRow("IN-3");
    equal(await popup(noQueue.id), { users: [adminUser.id], reasons: ["admins"] }, "with no queue team, admins get the popup");

    // ---- Team number first: a call to Admissions' own number pops up for Admissions ----
    await post("callid=IN-4&direction=in&callfrom=9999966666&callto=8045000002&dialstatus=ringing", "application/x-www-form-urlencoded");
    const [teamCall] = await inboundRow("IN-4");
    equal(await popup(teamCall.id), { users: [rep.id], reasons: ["team-number"] }, "a call to the team number pops up for the team");

    // ---- A wrong token is a 404 and records nothing ----
    const count = async () => (await q(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1`, [tenantId])).rows[0].n;
    const before = await count();
    response = await post("callid=X&dialstatus=BUSY", "application/x-www-form-urlencoded", "0".repeat(64));
    check(response.status === 404, "a wrong token is a 404");
    equal(await count(), before, "and records nothing");

    // ---- The inbound call's activity names the phone system, not a person ----
    const activity = (await q(`select "createdSource" from "Activity" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc limit 1`, [tenantId, ashaLeadId])).rows[0];
    check(activity?.createdSource?.kind === "TELEPHONY" && /Smoke dialler/.test(activity.createdSource.label), "the inbound call activity carries the telephony source");

    // ---- Inbound routing lookup: the lead's owner only (owner decision 2026-12-13) ----
    const route = async (qs: string, useToken = token) => {
      const res = await routingGet(new Request(`http://localhost/api/integrations/telephony/routing/u/${settingId}/${useToken}?${qs}`), { params: Promise.resolve({ settingId, token: useToken }) });
      return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text() };
    };
    const logsBeforeRouting = await count();
    const routed = await route("caller=9123456780&landing=8045000000&callId=R-1");
    equal(routed, { status: 200, body: { found: true, routedBy: "lead-owner", agentPhone: "9000000001", agentPhoneE164: "+919000000001", agentPhoneDigits: "919000000001", agentId: "201", agentName: "Smoke rep", leadId: raviLeadId } },
      "a known caller is routed to the lead's owner with their Agents-table phone and agent id");
    equal(await route("caller=%2B91-9123456780&format=text"), { status: 200, body: "9000000001" }, "format=text answers only the owner's 10-digit number");
    equal((await route("caller=9876543210")).body, { found: false, reason: "OWNER_HAS_NO_PHONE" }, "an owner with no phone anywhere is not routed (never the default agent phone)");
    await q(`update "User" set phone = '+919811122233' where id = $1`, [ownerUserId]);
    equal((await route("caller=9876543210")).body.agentPhone, "9811122233", "an owner without an Agents row is routed to their profile phone");
    equal((await route("caller=9999955555")).body, { found: false, reason: "LEAD_NOT_FOUND" }, "an unknown caller answers found: false");
    const secondRavi = await lead("Ravi again", "9123456780", ownerUserId);
    equal((await route("caller=9123456780")).body, { found: false, reason: "MULTIPLE_OWNERS" }, "two leads with different owners are not guessed between");
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [secondRavi]);
    await q(`update "User" set "deletedAt" = now() where id = $1`, [ownerUserId]);
    equal((await route("caller=9876543210")).body, { found: false, reason: "OWNER_INACTIVE" }, "a deleted owner is not routed");
    equal((await route("caller=9123456780", "0".repeat(64))).status, 404, "a wrong token is the uniform 404");
    equal(await count(), logsBeforeRouting, "routing lookups record nothing");

    console.log(`telephony-custom-connector-smoke: ${checks} checks passed`);
  } finally {
    setTelephonyTransportForTests(null);
    dnsPromises.lookup = realLookup;
    if (savedAppUrl === undefined) delete process.env.APP_URL; else process.env.APP_URL = savedAppUrl;
    // Several passes so rows are removed in foreign-key order whatever the table order.
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
