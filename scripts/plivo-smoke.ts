/**
 * Local-only real-database check for the Plivo connector fixes (2026-10-26):
 *   - a signed callback is accepted through the real route; a wrong signature and a switched-off
 *     connector get the same 403; a replayed callback (same nonce) changes nothing;
 *   - an answered outbound call ends "completed" with the customer leg's talk time, not the
 *     agent leg's;
 *   - an unanswered outbound call ends "no-answer", and a later hangup doesn't turn it "completed";
 *   - two callbacks for a new inbound call arriving together make one call log and one Activity;
 *   - an inbound call that rang and was then missed goes to the missed-callback queue;
 *   - updates of one call that arrive at the same moment (Plivo's and another phone system's): one does the outcome
 *     steps, a late "ringing" never takes an ended call back, Plivo's first outcome stays, and what only adds data
 *     (recording, duration) to an ended call is saved;
 *   - used nonces are cleared by housekeeping after 2 days.
 * A temporary tenant, removed afterwards.
 * Run: tsx scripts/plivo-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { encryptSecretAtRest } from "../src/lib/server/secret-encryption";
import { plivoV3SignedString, syncPlivoEvent as syncPlivoEventNow } from "../src/lib/server/plivo";
import { recordTelephonyCallEvent as recordTelephonyCallEventNow } from "../src/lib/server/telephony-webhook";
import { createAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { HOUSEKEEPING_RULES } from "../src/lib/server/housekeeping";
import { POST } from "../src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route";
import { withTemporaryTenantRole } from "./lib/temporary-tenant-role";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const PUBLIC_URL = "https://crm.smoke.invalid";
const AUTH_TOKEN = "smoke-plivo-token";

// What a signed-in person does runs in their workspace, as the server does it for a request; Plivo's callbacks, the bot
// service and the worker are left to name their workspace themselves. So the checks also hold with row security on.
const tenantId = randomUUID();
const asRequest = <A extends unknown[], T>(run: (...args: A) => Promise<T>) => (...args: A) => runInWorkspace(tenantId, () => run(...args));
const syncPlivoEvent = asRequest(syncPlivoEventNow);
const recordTelephonyCallEvent = asRequest(recordTelephonyCallEventNow);

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  process.env.APP_URL = PUBLIC_URL;
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Plivo smoke', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), tenantId]);
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Smoke callbacks')`, [teamId, tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke agent', $3, now())`, [roleId, tenantId, { recordAccess: "ALL" }]);
    const agentId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, phone, "phoneCountryCode", "phoneNational", "roleId", "updatedAt") values ($1, $2, $3, 'Smoke agent', 'x', '+919000000001', '91', '9000000001', $4, now())`, [agentId, tenantId, `plivo.${agentId.slice(0, 8)}@smoke.invalid`, roleId]);
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const leadId = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, 'Smoke caller', '+919000000099', '91', '9000000099', $4, now())`, [leadId, tenantId, objectId, agentId]);
    const config = {
      provider: "plivo", plivoAuthId: "MASMOKE", plivoAuthTokenEncrypted: encryptSecretAtRest(AUTH_TOKEN, { purpose: "telephony.plivo_auth_token", tenantId }),
      outboundCallerId: "+918000000000", inboundNumber: "+918000000000", defaultAgentNumber: "+919000000002", defaultCallQueueTeamId: teamId,
    };
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive", "updatedAt") values ($1, $2, 'TELEPHONY', $3, true, now())`, [randomUUID(), tenantId, config]);
    const agent = { id: agentId, tenantId };
    const call = async (callId: string) => (await q(`select * from "TelephonyCallLog" where "tenantId" = $1 and provider = 'plivo' and "callId" = $2`, [tenantId, callId])).rows;
    const callActivities = async () => Number((await q(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "leadId" = $2`, [tenantId, leadId])).rows[0].n);

    const send = (action: string, query: Record<string, string>, form: Record<string, string>, options: { nonce?: string; token?: string } = {}) => {
      const url = new URL(`/api/integrations/telephony/plivo/${tenantId}/${action}`, PUBLIC_URL);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const body = new URLSearchParams(form);
      const nonce = options.nonce ?? randomUUID();
      const signature = createHmac("sha256", options.token ?? AUTH_TOKEN).update(plivoV3SignedString(url.toString(), body, nonce)).digest("base64");
      const request = new Request(url.toString().replace(PUBLIC_URL, "http://127.0.0.1:3000"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-plivo-signature-v3": signature, "x-plivo-signature-v3-nonce": nonce },
        body: body.toString(),
      });
      return POST(request, { params: Promise.resolve({ tenantId, action }) });
    };

    // Outbound, answered: logged by click-to-call first, then Plivo's callbacks.
    const answered = randomUUID();
    await recordTelephonyCallEvent(tenantId, { provider: "plivo", callId: answered, direction: "OUTBOUND", fromNumber: "+918000000000", toNumber: "+919000000099", status: "dialing", leadId, agentId }, agent);
    equal((await send("event", { callId: answered, source: "ring" }, { CallUUID: "a-1", Direction: "outbound" })).status, 200, "a signed callback is accepted");
    const badSignature = await send("event", { callId: answered, source: "ring" }, { CallUUID: "a-1" }, { token: "wrong" });
    equal([badSignature.status, await badSignature.text()], [403, "Forbidden"], "a wrong signature is refused");
    await syncPlivoEvent(tenantId, new URLSearchParams({ CallUUID: "a-1", Direction: "outbound" }), "answer", answered);
    equal((await send("event", { callId: answered, source: "dial" }, { DialAction: "answer", DialBLegUUID: "b-1" })).status, 200, "the customer answering is accepted");
    equal((await call(answered))[0].status, "answered", "the customer answering marks the call answered");
    const hangupNonce = randomUUID();
    await send("event", { callId: answered, source: "dial" }, { DialAction: "hangup", DialBLegUUID: "b-1", DialBLegDuration: "42", DialBLegHangupCauseName: "NORMAL_CLEARING" }, { nonce: hangupNonce });
    await send("event", { callId: answered, source: "hangup" }, { CallUUID: "a-1", CallStatus: "completed", Duration: "95" });
    const [completed] = await call(answered);
    equal([completed.status, completed.duration], ["completed", 42], "an answered call is completed with the customer leg's talk time");
    check(completed.ringSeconds !== null && completed.ringSeconds >= 0 && completed.ringSeconds < 60, "with how long the customer's phone rang");
    check(completed.endedAt, "the end time is recorded");
    check((await q(`select 1 from "TelephonyWebhookNonce" where "tenantId" = $1 and nonce = $2`, [tenantId, hangupNonce])).rowCount === 1, "a handled callback's nonce is kept");
    const replay = await send("event", { callId: answered, source: "dial" }, { DialAction: "hangup", DialBLegDuration: "999" }, { nonce: hangupNonce });
    equal(await replay.json(), { ok: true, duplicate: true }, "a replayed callback is recognised");
    equal((await call(answered))[0].duration, 42, "a replayed callback changes nothing");
    equal(await callActivities(), 1, "the answered call has one Activity");

    // Outbound, customer never answered.
    const unanswered = randomUUID();
    await recordTelephonyCallEvent(tenantId, { provider: "plivo", callId: unanswered, direction: "OUTBOUND", toNumber: "+919000000099", status: "dialing", leadId, agentId }, agent);
    await syncPlivoEvent(tenantId, new URLSearchParams({ CallUUID: "a-2" }), "answer", unanswered);
    await syncPlivoEvent(tenantId, new URLSearchParams({ DialStatus: "no-answer" }), "dial-status", unanswered);
    await send("event", { callId: unanswered, source: "hangup" }, { CallUUID: "a-2", CallStatus: "completed", Duration: "40" });
    const [missedOut] = await call(unanswered);
    equal([missedOut.status, missedOut.duration, missedOut.metadata.outcomeReason], ["no-answer", null, "CUSTOMER_NO_ANSWER"], "an unanswered call stays no-answer with no talk time");
    check(missedOut.ringSeconds !== null, "and how long it rang");

    // Inbound: two callbacks for a call the CRM hasn't logged yet arrive together.
    const inbound = `in-${randomUUID()}`;
    const inboundParams = { CallUUID: inbound, Direction: "inbound", From: "919000000099", To: "918000000000" };
    await Promise.all([
      syncPlivoEvent(tenantId, new URLSearchParams(inboundParams), "answer", inbound),
      syncPlivoEvent(tenantId, new URLSearchParams({ ...inboundParams, DialAction: "hangup" }), "dial", inbound),
    ]);
    const inboundRows = await call(inbound);
    equal(inboundRows.length, 1, "callbacks arriving together make one call log");
    equal([inboundRows[0].leadId, inboundRows[0].agentId, inboundRows[0].fromNumber], [leadId, agentId, "+919000000099"], "the caller is matched to the lead and its owner");
    equal(await callActivities(), 3, "and one Activity for it");
    await syncPlivoEvent(tenantId, new URLSearchParams({ ...inboundParams, DialStatus: "timeout" }), "dial-status", inbound);
    const [missedIn] = await call(inbound);
    equal([missedIn.status, missedIn.queueId, missedIn.queueType], ["no-answer", teamId, "MISSED_CALLBACK"], "a missed inbound call goes to the missed-callback queue");

    // ---- Updates of one call at the same moment -------------------------------------------------------------------
    for (const [name, event] of [["After a call", "CALL_COMPLETED"], ["After a missed call", "CALL_MISSED"]]) {
      await asRequest(() => createAutomationForTenant({ id: agentId, tenantId, isTenantAdmin: true } as any, {
        name, trigger: { type: event }, isActive: true, asDraft: false,
        workflow: { nodes: [{ id: "trigger", type: "trigger", position: { x: 0, y: 0 }, data: { label: event } }, { id: "note", type: "action", position: { x: 0, y: 100 }, data: { type: "create_task", title: name } }], edges: [{ id: "e1", source: "trigger", target: "note" }] },
      } as any))();
    }
    const followUps = async (title: string) => Number((await q(`select count(*)::int as n from "Task" where "tenantId" = $1 and title = $2`, [tenantId, title])).rows[0].n);
    const callOf = async (provider: string, callId: string) => (await q(`select c.*, a.outcome from "TelephonyCallLog" c left join "Activity" a on a.id::text = c."activityId"::text where c."tenantId" = $1 and c.provider = $2 and c."callId" = $3`, [tenantId, provider, callId])).rows[0];
    // All of them have read the call before any of them can write it: the row is held until they wait for it.
    const together = async (id: string, updates: Array<() => Promise<unknown>>) => {
      const holder = await pool.connect();
      try {
        await holder.query("begin");
        await holder.query(`select 1 from "TelephonyCallLog" where id = $1 for update`, [id]);
        const running: Array<Promise<unknown>> = [];
        for (const update of updates) {
          running.push(update()); // the next one starts when this one waits, so they write in this order
          for (let waited = 0; waited < 100; waited++) {
            const blocked = Number((await q(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%TelephonyCallLog%'`)).rows[0].n);
            if (blocked >= running.length) break;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
        }
        await holder.query("commit");
        await Promise.all(running);
      } finally { holder.release(); }
    };
    for (const provider of ["custom", "plivo"]) {
      const callId = randomUUID(), tell = (status: string, extra: Record<string, unknown> = {}) => () => recordTelephonyCallEvent(tenantId, { provider, callId, direction: "OUTBOUND", toNumber: "+919000000099", leadId, status, ...extra }, agent);
      const made = await tell("ringing")() as { id: string };
      const before = await followUps("After a call");
      await together(made.id, [tell("completed", { duration: 42 }), tell("completed", { duration: 42 }), tell("completed", { duration: 42 })]);
      equal(await followUps("After a call") - before, 1, `${provider}: the same end told three times at once has its steps done once`);
      const ended = await callOf(provider, callId);
      equal([ended.status, ended.duration, ended.outcome], ["completed", 42, "SUCCESS"], `${provider}: and the call and its activity say so`);

      await tell("ringing", { metadata: { late: true } })();
      await tell("completed", { recordingUrl: "https://recordings.smoke.invalid/1.mp3", duration: 43 })();
      const filled = await callOf(provider, callId);
      equal([filled.status, filled.metadata.late, filled.recordingUrl, filled.duration], ["completed", true, "https://recordings.smoke.invalid/1.mp3", 43], `${provider}: what comes after the end is added to it`);
      equal(await followUps("After a call") - before, 1, `${provider}: and starts nothing again`);

      const lateId = randomUUID(), late = (status: string, extra: Record<string, unknown> = {}) => () => recordTelephonyCallEvent(tenantId, { provider, callId: lateId, direction: "OUTBOUND", toNumber: "+919000000099", leadId, status, ...extra }, agent);
      const ringing = await late("dialing")() as { id: string };
      await together(ringing.id, [late("completed", { duration: 7 }), late("ringing"), late("ringing")]);
      const kept = await callOf(provider, lateId);
      equal([kept.status, kept.duration, kept.outcome], ["completed", 7, "SUCCESS"], `${provider}: a late "ringing" beside the end doesn't take the call back`);

      // A call nobody was linked to ends; then two updates name its lead at once.
      const looseId = randomUUID(), loose = (extra: Record<string, unknown> = {}) => () => recordTelephonyCallEvent(tenantId, { provider, callId: looseId, direction: "OUTBOUND", toNumber: "+919000000099", status: "completed", ...extra }, agent);
      const unlinked = await loose()() as { id: string };
      const beforeLink = await followUps("After a call");
      await together(unlinked.id, [loose({ leadId }), loose({ leadId })]);
      equal(await followUps("After a call") - beforeLink, 1, `${provider}: a lead named for an ended call starts its steps once`);
    }
    // Plivo's two legs report at once: one end wins, and it is the only one that counts.
    const legs = randomUUID();
    const leg = (status: string, outcomeReason?: string) => () => recordTelephonyCallEvent(tenantId, { provider: "plivo", callId: legs, direction: "OUTBOUND", toNumber: "+919000000099", leadId, status, ...(outcomeReason ? { metadata: { outcomeReason } } : {}) }, agent);
    const legCall = await leg("ringing")() as { id: string };
    const [callsBefore, missedBefore] = [await followUps("After a call"), await followUps("After a missed call")];
    await together(legCall.id, [leg("completed"), leg("no-answer", "AGENT_HUNG_UP")]);
    const [afterCall, afterMissed, legRow] = [await followUps("After a call") - callsBefore, await followUps("After a missed call") - missedBefore, await callOf("plivo", legs)];
    equal(afterCall + afterMissed, 1, "two different ends at once: the steps of one");
    equal([legRow.status, legRow.metadata.outcomeReason ?? null], afterCall ? ["completed", null] : ["no-answer", "AGENT_HUNG_UP"], "and the call, its reason and the steps agree");

    // Switched off: the same 403 as a bad signature.
    await q(`update "IntegrationSetting" set "isActive" = false where "tenantId" = $1`, [tenantId]);
    const disabled = await send("event", { callId: answered, source: "ring" }, { CallUUID: "a-1" });
    equal([disabled.status, await disabled.text()], [403, "Forbidden"], "a switched-off connector gives the same refusal");

    // Housekeeping clears nonces after 2 days.
    const rule = HOUSEKEEPING_RULES.find((entry) => entry.table === "TelephonyWebhookNonce")!;
    const oldNonce = randomUUID();
    await q(`insert into "TelephonyWebhookNonce" (id, "tenantId", provider, nonce, "createdAt") values ($1, $2, 'plivo', $3, now() - interval '3 days')`, [randomUUID(), tenantId, oldNonce]);
    await q(`delete from "TelephonyWebhookNonce" where "tenantId" = $1 and ${rule.where}`, [tenantId]);
    equal((await q(`select nonce from "TelephonyWebhookNonce" where "tenantId" = $1 and nonce = any($2)`, [tenantId, [oldNonce, hangupNonce]])).rows.map((row) => row.nonce), [hangupNonce], "old nonces are cleared, recent ones kept");

    console.log(`Plivo smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

withTemporaryTenantRole(main)
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
