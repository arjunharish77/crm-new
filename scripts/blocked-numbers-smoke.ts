/** Local-only integration check of the blocked numbers. Temporary tenants; no provider calls or real messages. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { BlockedNumberError, blockNumber, liftBlockedNumber, listBlockedNumbers } from "../src/lib/server/blocked-numbers";
import { getContactFlagsCard } from "../src/lib/server/contact-flags-service";
import { isPhoneSuppressed, processCommunicationOutbox } from "../src/lib/server/communications";
import { createLeadForTenant } from "../src/lib/server/crm";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const tenants = [randomUUID(), randomUUID()];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks++; };
  const refused = async (run: () => Promise<unknown>, status: number, what: string) => { await assert.rejects(run, (error: any) => error instanceof BlockedNumberError && error.status === status, what); checks++; };
  try {
    const admins: any[] = [];
    for (const tenantId of tenants) {
      const roleId = randomUUID(), userId = randomUUID();
      await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "Blocked numbers check"]);
      await q('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), tenantId, { generalSettings: { defaultPhoneCountry: "IN" } }]);
      await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roleId, tenantId, "Tenant Admin", { recordAccess: "ALL" }]);
      await q('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [userId, tenantId, `${userId}@smoke.invalid`, "Admin", "not-a-real-password", roleId]);
      admins.push({ id: userId, tenantId, isTenantAdmin: true });
    }
    const [admin, other] = admins;
    equal(await blockNumber(admin, "SMS", { number: "98765 43210", note: "Asked by phone" }), { already: false }, "a number is blocked");
    equal(await blockNumber(admin, "SMS", { number: "+91 98765-43210" }), { already: true }, "the same number written another way is there already");
    await refused(() => blockNumber(admin, "SMS", { number: "12" }), 400, "half a number is refused");
    await refused(() => blockNumber(admin, "SMS", { number: " " }), 400, "no number is refused");
    // As a STOP reply and an older import leave them: another way of writing the number.
    for (const [channel, address] of [["WHATSAPP", "+919876543210"], ["WHATSAPP", "919876543210"]]) await q('insert into "CommunicationSuppression" (id,"tenantId",channel,address,reason) values ($1,$2,$3,$4,$5)', [randomUUID(), admin.tenantId, channel, address, "STOP"]);
    const sms = await listBlockedNumbers(admin, "SMS");
    equal([sms.total, sms.rows.map((row) => [row.address, row.reason]), sms.next], [1, [["+919876543210", "Asked by phone"]], null], "the list has it once, with the reason");
    equal([(await listBlockedNumbers(admin, "SMS", { search: "76543" })).total, (await listBlockedNumbers(admin, "SMS", { search: "11111" })).total, (await listBlockedNumbers(admin, "PHONE")).total, (await listBlockedNumbers(other, "SMS")).total], [1, 0, 0, 0], "found by part of the number, on its own channel and workspace only");

    // The lead is added after the block: its switches are off, and its card says what is blocked.
    const lead = await createLeadForTenant(admin, { name: "Added again", phone: "9876543210" });
    const card = await getContactFlagsCard(admin, "LEAD", lead.id);
    equal([card.flags.doNotSms, card.flags.doNotWhatsapp, card.blocked], [false, false, { doNotSms: "Asked by phone", doNotWhatsapp: "They replied STOP" }], "the lead's card shows the blocks");

    await refused(() => liftBlockedNumber(admin, sms.rows[0].id, " "), 400, "a lift needs a reason");
    await refused(() => liftBlockedNumber(other, sms.rows[0].id, "They asked again"), 404, "another workspace can't lift it");
    const wa = await listBlockedNumbers(admin, "WHATSAPP");
    await liftBlockedNumber(admin, wa.rows[0].id, "They asked again");
    equal([(await listBlockedNumbers(admin, "WHATSAPP")).total, (await listBlockedNumbers(admin, "SMS")).total], [0, 1], "a lift takes every spelling of the number off its own channel only");
    await refused(() => liftBlockedNumber(admin, wa.rows[0].id, "They asked again"), 404, "a second lift finds nothing");
    equal((await getContactFlagsCard(admin, "LEAD", lead.id)).blocked, { doNotSms: "Asked by phone" }, "the card follows");
    await blockNumber(admin, "PHONE", { number: "9876543210" });
    equal([await isPhoneSuppressed(admin.tenantId, "+919876543210"), await isPhoneSuppressed(other.tenantId, "+919876543210")], [true, false], "calls are blocked in that workspace");
    const audit = (await q(`select action, after as a from "AuditLog" where "tenantId" = $1 and "entityType" = 'COMMUNICATION_SUPPRESSION' order by "createdAt"`, [admin.tenantId])).rows;
    equal(audit.map((row: any) => row.action), ["CREATE", "DELETE", "CREATE"], "each change is in the audit log");
    assert.ok(JSON.stringify(audit[1].a).includes("They asked again")); checks++;

    // Blocked after the message was queued (a later time, quiet hours, a second try): it isn't sent.
    const queued = randomUUID();
    await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, status, attempts, "nextAttemptAt", dispatcher, "createdAt", "updatedAt") values ($1, $2, 'SMS', '+919811112222', 'Your class starts at 9', 'QUEUED', 0, now() - interval '1 minute', 'LEGACY', now(), now())`, [queued, admin.tenantId]);
    await blockNumber(admin, "SMS", { number: "9811112222" });
    await processCommunicationOutbox(100);
    equal((await q(`select status, error from "CommunicationOutbox" where id = $1`, [queued])).rows[0], { status: "SUPPRESSED", error: "SUPPRESSED" }, "a number blocked while its message waits doesn't get it");

    // Pages of 100, without gaps or repeats.
    await q(`insert into "CommunicationSuppression" (id,"tenantId",channel,address,reason,"createdAt") select gen_random_uuid()::text, $1, 'SMS', '+9190000' || lpad(n::text, 5, '0'), 'STOP', now() - (n / 10) * interval '1 minute' from generate_series(1, 150) n`, [other.tenantId]);
    const first = await listBlockedNumbers(other, "SMS"), second = await listBlockedNumbers(other, "SMS", { after: first.next });
    equal([first.rows.length, second.rows.length, second.next, new Set([...first.rows, ...second.rows].map((row) => row.id)).size, first.total], [100, 50, null, 150, 150], "the list pages through everything once");
    console.log(`Blocked numbers check passed (${checks} checks)`);
  } finally {
    for (const tenantId of tenants) {
      const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
      }
      await q('delete from "Tenant" where id = $1', [tenantId]);
    }
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
