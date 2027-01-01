/**
 * Local-only real-database check that a lead is still found by its phone after a duplicate was merged into it
 * (audit of January 2027, INT-07 and CQ-02). A merge keeps the merged-away row, with its phone, email, owner
 * and status; every look-up that finds leads by something other than their id must leave that row out
 * (src/lib/server/live-lead.ts). Two leads share a number and have different owners; one is merged into the
 * other; then the number is looked up the way an incoming call, a first WhatsApp message, the incoming-call
 * window, the dialler's "who owns this caller" and the agent pop-up do, and the lists and counts that read
 * leads by owner or by source are read. Temporary workspace, removed afterwards.
 *
 * Run it on a DISPOSABLE cluster:   tsx scripts/merged-lead-lookups-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createManualDedupeMatchForTenant, mergeRecordsForTenant } from "../src/lib/repositories/dedupe-postgres";
import { createLeadForTenant, getLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { getCallCenterWorkspaceForTenant } from "../src/lib/server/call-center";
import { getInboundCallerContextForTenant } from "../src/lib/server/inbound-caller-context";
import { callerLeadOwner } from "../src/lib/server/telephony-agents";
import { findSingleLeadByPhone } from "../src/lib/server/telephony-lead-match";
import { getAgentPopupContextForTenant } from "../src/lib/server/telephony-settings";
import { voiceBotLeadSources } from "../src/lib/server/voice-bots";
import { findLeadByPhone, leadsWithPhone } from "../src/lib/server/whatsapp/store";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspace was not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };

  const tenantId = randomUUID();
  // Unique per run: two modes can run side by side on one database.
  const n = String(Date.now()).slice(-6) + String(process.pid % 100).padStart(2, "0");
  const phone = `+9198${n}`, source = `Fair ${n}`;
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [tenantId, `Merged look-ups smoke ${n}`]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata" } }]);
    const person = async (name: string, permissions: Record<string, unknown>) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenantId, `merged.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return (await getCurrentUserById(id)) as any;
    };
    const admin = await person("Admin", { modules: { admin: "full" }, recordAccess: "ALL", isTenantAdmin: true });
    const first = await person("First owner", { modules: { leads: "full", opportunities: "full" }, recordAccess: "OWN" });
    const second = await person("Second owner", { modules: { leads: "full", opportunities: "full" }, recordAccess: "OWN" });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, run);
    const sourceCount = async () => (await as(admin, () => voiceBotLeadSources(admin))).find((row) => row.source === source)?.count ?? 0;
    const callList = async (user: any) => (await as(user, () => getCallCenterWorkspaceForTenant(user))).myOpenLeads.map((lead: any) => lead.id);

    const kept = await as(admin, () => createLeadForTenant(admin, { name: "Meera (web form)", phone, source }, null, undefined, { ownerId: first.id }));
    const other = await as(admin, () => createLeadForTenant(admin, { name: "Meera (import)", phone, source }, null, undefined, { ownerId: second.id }));

    // ---- Before the merge: two live leads share the number, and a shared number is never guessed at ----
    equal((await as(admin, () => findSingleLeadByPhone(tenantId, phone)))?.id ?? null, null, "before: an incoming call is linked to neither of two leads with the number");
    equal((await leadsWithPhone(pool, tenantId, phone)).sort(), [kept.id, other.id].sort(), "before: WhatsApp sees both leads");
    equal(await sourceCount(), 2, "before: both leads count for their source");
    equal(await callList(second), [other.id], "before: the second owner's call list holds their lead");

    const match = await as(admin, () => createManualDedupeMatchForTenant(admin, "LEAD", [kept.id, other.id]));
    await as(admin, () => mergeRecordsForTenant(admin, { matchId: match.id, survivorId: kept.id, loserId: other.id, keepFrom: { ownerId: kept.id } }));
    const rows = await q(`select id, phone, "ownerId", "mergedIntoId" from "Lead" where id = any($1::text[])`, [[kept.id, other.id]]);
    const merged = rows.find((row) => row.id === other.id);
    equal([merged.mergedIntoId, merged.phone, merged.ownerId], [kept.id, phone, second.id], "the merge keeps the merged-away row, with its phone and its owner");
    equal(await as(admin, () => getLeadForTenant(admin, other.id)), null, "and nobody can open it");
    // The merge writes both rows at the same moment; the pop-up takes the row changed last, so the merged-away one is made that row.
    await q(`update "Lead" set "updatedAt" = "updatedAt" + interval '1 second' where id = $1`, [other.id]);

    // ---- After the merge: one lead has the number, the kept one ----
    equal((await as(admin, () => findSingleLeadByPhone(tenantId, phone)))?.id ?? null, kept.id, "an incoming call is linked to the kept lead");
    equal(await leadsWithPhone(pool, tenantId, phone), [kept.id], "WhatsApp sees one lead with the number");
    equal(await findLeadByPhone(pool, tenantId, phone), kept.id, "and a first message from it goes to the kept lead");
    const callWindow = await as(admin, () => getInboundCallerContextForTenant(admin, phone));
    equal(callWindow.leadMatches.map((lead: any) => lead.id), [kept.id], "the incoming-call window lists the person once");
    const routed = await as(admin, () => callerLeadOwner(tenantId, phone));
    equal(routed.found && [routed.leadId, routed.ownerId], [kept.id, first.id], "the call rings the kept lead's owner (the merged-away lead's owner is not a second owner)");
    const popup = await as(admin, () => getAgentPopupContextForTenant(admin, { phoneNumber: phone }));
    equal(popup.lead?.id ?? null, kept.id, "the agent pop-up names the kept lead, not the one merged away after it");
    equal(await callList(second), [], "the merged-away lead has left its owner's call list");
    equal(await callList(first), [kept.id], "the kept lead stays in its owner's");
    equal(await sourceCount(), 1, "the source is counted once");

    console.log(`Merged lead look-ups smoke: ${checks} checks passed.`);
  } finally {
    await removeWorkspaces(q, [tenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
