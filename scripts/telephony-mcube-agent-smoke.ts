/**
 * Local-only real-database check: who an inbound dialler call is attributed to (22 Dec 2026).
 *
 * The UNext case: MCUBE sends the agent as `emp_phone` (national 10 digits) only on hang-up, the
 * workspace's Call updates field for the agent is the default `agentId`, and users' phones are stored
 * in E.164. The call showed "with Arjun Admin" (the oldest user, a placeholder) instead of the lead's
 * owner Nikhil. MCUBE can't change anything, so the CRM must cope. Checked here, with MCUBE's exact
 * payloads:
 *   - the routing lookup answers the lead's owner (unchanged);
 *   - "ringing" (no agent): attributed to the lead's owner (owner decision 22 Dec), never the oldest user;
 *   - hang-up with emp_phone: the agent the dialler names (E.164 vs national matched), one row, missed;
 *   - forwarded: the answering agent replaces the owner, and the call's activity follows;
 *   - a hang-up arriving before "ringing": the dialler's agent stays;
 *   - a later update without an agent never overwrites the dialler's agent;
 *   - an unknown caller with no agent: nobody (not the oldest user);
 *   - ambiguous or inactive agent phones aren't guessed (the lead owner fallback applies);
 *   - phone formats (+91 spaced, 91..., 0..., national) and an Agents-table extension resolve;
 *   - junk agent values ("", "null", "NA", "0") count as no agent;
 *   - several lead owners: no fallback.
 * Temporary tenant, removed afterwards. Run: tsx scripts/telephony-mcube-agent-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { openCallUpdateToken } from "../src/lib/server/telephony-call-update-token";
import { POST as callUpdatePost } from "../src/app/api/integrations/telephony/webhook/u/[settingId]/[token]/route";
import { GET as routingGet } from "../src/app/api/integrations/telephony/routing/u/[settingId]/[token]/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const dnsPromises = require("node:dns/promises");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const savedAppUrl = process.env.APP_URL;
  process.env.APP_URL = "https://crm.smoke.invalid";
  // Saving checks the dialler host with a DNS lookup; the stand-in host resolves to a public address.
  const realLookup = dnsPromises.lookup;
  dnsPromises.lookup = (hostname: string, options?: unknown) =>
    String(hostname).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(hostname, options);
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'MCUBE agent smoke', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    for (const name of ["lead", "opportunity", "activity"]) {
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), tenantId, name]);
    }
    const adminPermissions = { recordAccess: "ALL", modules: { admin: "full" } };
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, tenantId, adminPermissions]);
    let order = 0;
    const person = async (name: string, phone: string | null, active = true) => {
      const id = randomUUID();
      order += 1;
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", phone, status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now() - make_interval(mins => $8), now())`,
        [id, tenantId, `mcube.${id.slice(0, 8)}@smoke.invalid`, name, roleId, phone, active ? "ACTIVE" : "INACTIVE", 100 - order]);
      return id;
    };
    // The oldest user first: the old code attributed agent-less updates to them.
    const arjun = await person("Arjun Admin", "+917000004808");
    const nikhil = await person("Nikhil Behera", "+917537849369");
    const ravi = await person("Ravi Forward", "+919811100000");
    const twinA = await person("Twin A", "+919822200000");
    const twinB = await person("Twin B", "+919822200000");
    const gone = await person("Old Agent", "+919833300000", false);
    const adminUser = { id: arjun, tenantId, isTenantAdmin: true, role: { permissions: adminPermissions } } as any;
    void twinA; void twinB; void gone;

    const objectId = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead'`, [tenantId])).rows[0].id;
    const lead = async (name: string, national: string, ownerId: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`,
        [id, tenantId, objectId, name, `+91${national}`, national, ownerId]);
      return id;
    };
    const nikhilLead = await lead("nikhil", "7037934768", nikhil);

    // UNext's setup: custom dialler, default field names (the agent field is "agentId"), MCUBE status words.
    const saved = await saveTelephonySettingsForTenant(adminUser, {
      provider: "custom", customProviderName: "Mcube", isActive: true, inboundNumber: "8031128040",
      clickToCallUrl: "https://dialer.smoke.example/api/outboundcall", clickToCallMethod: "POST", clickToCallRequestType: "FORM",
      clickToCallTemplate: "exenumber={{agent.phone.national}}&custnumber={{lead.phone.national}}&refurl={{callbackUrl}}", clickToCallResponseKeyword: "success",
      userAgentMappings: [{ userId: ravi, phoneNumber: "", agentId: "201" }],
      callStatusMappings: [{ provider: "CANCEL", crm: "missed" }, { provider: "ANSWER", crm: "completed" }],
      enableAgentPopup: true, callingQuietHours: { enabled: false },
    });
    const settingId = String(saved.id);
    const stored = (await q(`select "webhookToken", "tenantId"::text as "tenantId" from "IntegrationSetting" where id = $1`, [settingId])).rows[0];
    const token = openCallUpdateToken(stored.webhookToken, stored.tenantId, settingId) ?? "";

    const post = async (body: Record<string, unknown>) => {
      const response = await callUpdatePost(
        new Request(`http://localhost/api/integrations/telephony/webhook/u/${settingId}/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        { params: Promise.resolve({ settingId, token }) });
      assert.equal(response.status, 200, `the update is accepted: ${JSON.stringify(body)}`);
      return response.json();
    };
    const call = async (callId: string) => (await q(
      `select c.status, c."agentId", c."leadId", c.metadata->>'agentSource' as source, a."createdBy" as "activityBy", (select count(*)::int from "TelephonyCallLog" x where x."tenantId" = c."tenantId" and x."providerCallId" = $2) as rows
         from "TelephonyCallLog" c left join "Activity" a on a.id::text = c."activityId"::text where c."tenantId" = $1 and c."providerCallId" = $2`,
      [tenantId, callId])).rows[0];
    const ringing = (callId: string, from = "7037934768") => ({ startedAt: "2026-12-22 12:48:41", callId, to: "8031128040", from, dialstatus: "ringing", direction: "inbound" });
    const hangup = (callId: string, extra: Record<string, unknown>, from = "7037934768") => ({
      startedAt: "2026-12-22 12:48:41", callId, to: "8031128040", from, status: "CANCEL",
      recordingUrl: `https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/9180/${callId}.wav`, direction: "inbound",
      endedAt: "2026-12-22 12:48:55", duration: "", refid: "", clicktocalldid: "8031128040", ...extra,
    });

    // ---- The routing lookup answers the lead's owner (unchanged) ----
    const routed = await routingGet(new Request(`http://localhost/api/integrations/telephony/routing/u/${settingId}/${token}?caller=7037934768`), { params: Promise.resolve({ settingId, token }) });
    const routedBody = await routed.json();
    equal([routedBody.found, routedBody.agentName, routedBody.agentPhone], [true, "Nikhil Behera", "7537849369"], "the routing lookup answers the lead's owner and their national number");

    // ---- 1. The exact UNext call: ringing (no agent), then hang-up with emp_phone ----
    await post(ringing("70379347681797923921"));
    let row = await call("70379347681797923921");
    equal([row.agentId, row.source, row.leadId, row.activityBy], [nikhil, "lead-owner", nikhilLead, nikhil], "ringing with no agent: the lead's owner (not the oldest user), and the activity is theirs");
    await post(hangup("70379347681797923921", { emp_phone: "7537849369" }));
    row = await call("70379347681797923921");
    equal([row.status, row.agentId, row.source, row.rows, row.activityBy], ["missed", nikhil, "dialler", 1, nikhil], "hang-up: emp_phone (national) matches the E.164 profile phone; one row, missed");

    // ---- 2. Forwarded: answered by someone else; the call and its activity move to them ----
    await post(ringing("C-FWD"));
    await post(hangup("C-FWD", { emp_phone: "9811100000", status: "ANSWER", duration: "30" }));
    row = await call("C-FWD");
    equal([row.status, row.agentId, row.source, row.activityBy], ["completed", ravi, "dialler", ravi], "forwarded: the answering agent replaces the owner, and the activity follows");

    // ---- 3. Hang-up before ringing: the dialler's agent stays ----
    await post(hangup("C-ORDER", { emp_phone: "9811100000" }));
    await post(ringing("C-ORDER"));
    row = await call("C-ORDER");
    equal([row.status, row.agentId, row.source, row.rows], ["missed", ravi, "dialler", 1], "a late ringing update doesn't undo the outcome or the dialler's agent");

    // ---- 4. A later update without an agent never overwrites the dialler's agent ----
    await post({ ...ringing("C-KEEP"), emp_phone: "9811100000" });
    await post(hangup("C-KEEP", {}));
    row = await call("C-KEEP");
    equal([row.agentId, row.source], [ravi, "dialler"], "the lead-owner fallback never replaces an agent the dialler named");

    // ---- 5. Unknown caller, no agent: nobody (not the oldest user) ----
    await post(ringing("C-UNKNOWN", "9999900000"));
    await post(hangup("C-UNKNOWN", {}, "9999900000"));
    row = await call("C-UNKNOWN");
    equal([row.agentId, row.source, row.leadId], [null, null, null], "an unknown caller with no agent named has no agent");

    // ---- 6. Ambiguous and inactive agent phones aren't guessed: the lead owner fallback applies ----
    await post(hangup("C-TWIN", { emp_phone: "9822200000" }));
    row = await call("C-TWIN");
    equal([row.agentId, row.source], [nikhil, "lead-owner"], "two active users with the agent's number: not guessed; the lead's owner");
    await post(hangup("C-GONE", { emp_phone: "9833300000" }));
    row = await call("C-GONE");
    equal([row.agentId, row.source], [nikhil, "lead-owner"], "an inactive user's number: not used; the lead's owner");

    // ---- 7. Phone formats and an Agents-table extension (unknown caller, so no fallback) ----
    for (const [index, value] of ["+91 75378 49369", "917537849369", "07537849369", "7537849369"].entries()) {
      await post(hangup(`C-FMT-${index}`, { emp_phone: value }, "9999900001"));
      row = await call(`C-FMT-${index}`);
      equal([row.agentId, row.source], [nikhil, "dialler"], `the agent's number written as "${value}" matches`);
    }
    await post(hangup("C-EXT", { emp_phone: "201" }, "9999900001"));
    row = await call("C-EXT");
    equal([row.agentId, row.source], [ravi, "dialler"], "an Agents-table extension matches");

    // ---- 8. Junk agent values count as no agent ----
    for (const [index, value] of ["", "null", "NA", "0"].entries()) {
      await post(hangup(`C-JUNK-${index}`, { emp_phone: value }, "9999900001"));
      row = await call(`C-JUNK-${index}`);
      equal([row.agentId, row.source], [null, null], `emp_phone "${value}" is no agent`);
    }

    // ---- 9. Several owners for the caller's number: no fallback ----
    await lead("nikhil (second record)", "7037934768", ravi);
    await post(ringing("C-MULTI"));
    row = await call("C-MULTI");
    equal([row.agentId, row.source], [null, null], "two leads with different owners: nobody is guessed");

    console.log(`telephony-mcube-agent-smoke: ${checks} checks passed`);
  } finally {
    dnsPromises.lookup = realLookup;
    if (savedAppUrl === undefined) delete process.env.APP_URL; else process.env.APP_URL = savedAppUrl;
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
