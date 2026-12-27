/**
 * Local-only real-database check of three fixes:
 *   - gamification redemption: request, fail (refund) and fulfil against the real tables, ledger append-only;
 *   - case SLA pause/resume: the due dates move by the paused time (needs slaPausedAt in the case row);
 *   - case create link check and the read-only case options for a non-admin.
 * Temporary workspace, removed afterwards. Run: npx tsx scripts/case-points-fixes-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createTenantRole, createTenantScopedUser } from "../src/lib/server/admin";
import { createLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { assertCaseLinksVisible, createCaseForTenant, listCaseCreateOptions, pauseCaseSla, resumeCaseSla } from "../src/lib/repositories/cases-postgres";
import { requestGamificationRedemption, updateGamificationRedemptionStatus, upsertGamificationSettingsForTenant, writeGamificationPointsLedgerEntry, getPointsBalanceForUser } from "../src/lib/server/gamification";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const stamp = randomUUID().slice(0, 8);
  // The workspace is set up by the platform; the checks themselves run as its people, also with row security on.
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const { tenantId, userId: adminId } = await createTenantWithAdmin({ name: `Case points smoke ${stamp}`, adminName: "Smoke Admin", adminEmail: `cps.${stamp}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    await runWithTenantContext({ tenantId, userId: adminId, roleId: null }, async () => {
    const admin: any = await getCurrentUserById(adminId);
    const role = await createTenantRole(tenantId, { name: "Rep", permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", activities: "write", tasks: "write" } } } as any);
    const repId = ((await createTenantScopedUser(tenantId, { name: "Rep", email: `rep.${stamp}@smoke.invalid`, password: "Smoke-Pass-2026!", roleId: role.id } as any)) as any).id as string;
    const rep: any = await getCurrentUserById(repId);

    // Gamification redemption
    await upsertGamificationSettingsForTenant(admin, { redemptionCatalog: [{ key: "perk", name: "Day off", pointsCost: 40, rewardType: "INTERNAL_PERK" }] } as any);
    await writeGamificationPointsLedgerEntry(admin, { userId: adminId, points: 100, entryType: "EARNED" });
    const ledgerCount = async () => Number((await q(`select count(*) from "GamificationPointsLedger" where "tenantId" = $1`, [tenantId])).rows[0].count);
    const first: any = await requestGamificationRedemption(admin, { redemptionType: "INTERNAL_PERK", rewardName: "Day off", catalogItemKey: "perk" } as any);
    check(first.status === "REQUESTED" && (await getPointsBalanceForUser(admin, adminId)) === 60, "a request spends the points");
    const failed: any = await updateGamificationRedemptionStatus(admin, first.id, { status: "FAILED", failureReason: "no budget" });
    check(failed?.status === "FAILED" && (await getPointsBalanceForUser(admin, adminId)) === 100, "a failed redemption refunds with a new ledger row");
    check((await ledgerCount()) === 3, "ledger holds earn, spend and refund rows");
    await assert.rejects(updateGamificationRedemptionStatus(admin, first.id, { status: "FULFILLED" }), /REDEMPTION_ALREADY_REVIEWED/); checks++;
    const second: any = await requestGamificationRedemption(admin, { redemptionType: "INTERNAL_PERK", rewardName: "Day off", catalogItemKey: "perk" } as any);
    const done: any = await updateGamificationRedemptionStatus(admin, second.id, { status: "FULFILLED" });
    check(done?.status === "FULFILLED" && (await getPointsBalanceForUser(admin, adminId)) === 60, "a fulfilled redemption keeps the spend");
    await assert.rejects(q(`update "GamificationPointsLedger" set points = 0 where "tenantId" = $1`, [tenantId]), /append-only|cannot|not allowed|prevent|permission denied for table GamificationPointsLedger/i); checks++; // final gate 2026-12-15: since G-W2 the app login has no UPDATE on this ledger (privilege refusal)

    // SLA pause / resume
    const theCase: any = await createCaseForTenant(admin, { subject: "SLA check" });
    check(theCase.resolutionDueAt, "default SLA sets a due date");
    const paused: any = await pauseCaseSla(admin, theCase.id);
    check(paused.slaPausedAt, "pause stamps slaPausedAt in the returned case");
    const again: any = await pauseCaseSla(admin, theCase.id);
    check(new Date(again.slaPausedAt).getTime() === new Date(paused.slaPausedAt).getTime(), "pausing twice keeps the first pause time");
    await q(`update "Case" set "slaPausedAt" = now() - interval '30 minutes' where id = $1`, [theCase.id]);
    const resumed: any = await resumeCaseSla(admin, theCase.id);
    const shiftMin = (new Date(resumed.resolutionDueAt).getTime() - new Date(theCase.resolutionDueAt).getTime()) / 60_000;
    check(resumed.slaPausedAt === null && shiftMin >= 30 && shiftMin < 32, `resume moves the due date by the paused time (${shiftMin.toFixed(1)} min)`);
    check(resumed.slaPausedTotalMinutes >= 30, "paused minutes accumulate");

    // Case link visibility and read-only options
    const lead = await createLeadForTenant({ ...admin, bulkCreate: true }, { name: "Hidden Lead", email: `h.${stamp}@x.example`, phone: "+919812345679" });
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [adminId, lead.id]);
    await assert.rejects(assertCaseLinksVisible(rep, { relatedLeadId: lead.id }), /CASE_LINK_NOT_ACCESSIBLE/); checks++;
    await assertCaseLinksVisible(admin, { relatedLeadId: lead.id }); checks++;
    await q(`update "Lead" set "ownerId" = $1 where id = $2`, [repId, lead.id]);
    await assertCaseLinksVisible(rep, { relatedLeadId: lead.id }); checks++;
    const options = await listCaseCreateOptions(rep);
    check(options.statuses.length > 0 && options.queues.length > 0 && options.priorities.length > 0, "a non-admin gets statuses, queues and priorities");
    });
    console.log(`case-points-fixes smoke OK (${checks} checks)`);
  } finally {
    // The ledger refuses DELETE; the direct (owner) connection skips its trigger for this cleanup only.
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      await direct.query(`delete from "GamificationPointsLedger" where "tenantId" = $1`, [tenantId]);
      await direct.query("commit");
    } finally {
      await direct.end();
    }
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "PasswordHistory" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
