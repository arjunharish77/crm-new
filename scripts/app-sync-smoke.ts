/**
 * Local-only real-database check of what a connected app is sent by the scheduled sync (BE-15; owner, 25 Dec 2026:
 * only what changes, everything only when an admin asks for it). src/lib/server/marketplace-sync.ts.
 *   - a newly connected app gets the records changed since it was connected, not the older ones;
 *   - every change goes, oldest first, 200 at a time; a run stops at 1,000 for each part of the CRM, but never
 *     between records changed at the same moment (a bulk change), and the next run carries on without repeating;
 *   - a part that stopped at its limit holds the other part back to the same moment;
 *   - a run that fails leaves the place where it was, waits, and sends the same records again;
 *   - "Send everything" sends every record, in runs, and is written to the audit log;
 *   - a duplicate merged away is not sent; a preview counts what a run would send;
 *   - the app is sent what it may read itself: only the parts of the CRM it was granted, only the records its
 *     install may see, and without the fields hidden from it;
 *   - a place left by the release before this one (moved on by a failed run) starts from the last run that worked.
 * The app is a stand-in: `fetch` is replaced, nothing leaves this machine. Temporary tenant, removed afterwards.
 * Run: tsx scripts/app-sync-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { listStagesForType } from "../src/lib/repositories/stages-postgres";
import { countEverythingForApp, dryRunSync, processDueAppSyncs, sendEverythingToApp } from "../src/lib/server/marketplace-sync";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID();

  // The stand-in app: keeps what it is sent, and can be down.
  const received: Array<{ module: string; ids: string[] }> = [];
  let appDown = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    if (appDown) return new Response("down", { status: 503 });
    const body = JSON.parse(String(init?.body));
    received.push({ module: body.module, ids: body.records.map((record: { id: string }) => record.id) });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const sent = (module: string) => received.filter((batch) => batch.module === module).flatMap((batch) => batch.ids);
  const reset = () => { received.length = 0; };

  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'App sync smoke', now())`, [tenantId]);
    const roleId = randomUUID(); const adminId = randomUUID();
    const permissions = { recordAccess: "ALL", modules: { admin: "full", leads: "full", opportunities: "full" } };
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', $3, now())`, [roleId, tenantId, permissions]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, 'ACTIVE', now())`, [adminId, tenantId, `sync.${adminId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin = { id: adminId, tenantId, roleId, isTenantAdmin: true, role: { permissions } } as any;
    const as = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: adminId, roleId }, run);
    const insert = async (table: string, values: Record<string, unknown>) => {
      const all: Record<string, unknown> = { id: randomUUID(), tenantId, ...values }; const columns = Object.keys(all);
      await q(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return all.id as string;
    };
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const leadObject = await insert("ObjectDefinition", { name: "lead", label: "Lead", updatedAt: ago(0) });
    const opportunityObject = await insert("ObjectDefinition", { name: "opportunity", label: "Opportunity", updatedAt: ago(0) });
    const type = await as(() => createOpportunityTypeConfigForTenant(admin, { name: "Smoke type" }));
    const stage = (await as(() => listStagesForType(admin, type.id))).find((one: any) => !one.isClosed)!;
    const lead = (name: string, minutes: number, values: Record<string, unknown> = {}) => insert("Lead", { objectId: leadObject, name, status: "New", ownerId: adminId, createdBy: adminId, createdAt: ago(minutes), updatedAt: ago(minutes), ...values });
    const opportunity = (title: string, leadId: string, minutes: number) => insert("Opportunity", { objectId: opportunityObject, leadId, opportunityTypeId: type.id, stageId: stage.id, title, ownerId: adminId, createdBy: adminId, updatedAt: ago(minutes) });

    // Connected an hour ago. Five leads are older; three changed since; then a bulk change of 1,250 at one
    // moment; then two newer ones. One changed lead was merged away.
    const older = [] as string[]; for (let index = 0; index < 5; index++) older.push(await lead(`Older ${index}`, 3000 + index));
    const first = [await lead("First", 50), await lead("Second", 45), await lead("Third", 40)];
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "createdBy", "createdAt", "updatedAt")
             select gen_random_uuid()::text, $1, $2, 'Bulk ' || n, 'New', $3, $3, now() - interval '2 days', now() - interval '20 minutes' from generate_series(1, 1250) n`, [tenantId, leadObject, adminId]);
    const bulkMoment = (await q(`select distinct "updatedAt"::text as at from "Lead" where "tenantId" = $1 and name like 'Bulk %'`, [tenantId])).rows.map((row: any) => row.at);
    const newer = [await lead("Newer one", 10), await lead("Newer two", 9)];
    await lead("Merged away", 30, { mergedIntoId: first[0] });
    const [earlyDeal, lateDeal] = [await opportunity("Early deal", first[0], 25), await opportunity("Late deal", first[1], 5)];

    const appId = await insert("MarketplaceApp", { name: "Stand-in", ownerId: adminId, webhookUrl: "https://93.184.216.34/hook" });
    const installId = await insert("TenantAppInstall", { appId, status: "INSTALLED", requestedBy: adminId, createdAt: ago(60) });
    await insert("TenantAppSyncConfig", { installId, syncCadenceMinutes: 1, enabledModules: ["leads", "opportunities"] });
    for (const moduleKey of ["leads", "opportunities"]) await insert("TenantAppPermissionGrant", { installId, moduleKey, scope: "read" });
    const state = async () => (await q(`select case when "lastSyncError" = 'MORE_TO_SEND' then 'CATCHING_UP' else "lastSyncStatus" end as status, "lastSyncedAt"::text as through, "lastSyncError" as error from "TenantAppSyncConfig" where "installId" = $1`, [installId])).rows[0];
    const preview = async () => { const { preview: parts } = await as(() => dryRunSync(admin, installId)); return [parts.leads.count, parts.opportunities.count]; };

    // ---- what changed since it was connected, oldest first, in runs
    equal(await preview(), [1255, 2], "a preview counts what changed since the app was connected: not the older leads, not the merged one");
    equal((await processDueAppSyncs(25)).processed, 1, "the sync is due");
    const firstRun = sent("leads");
    equal([firstRun.length, new Set(firstRun).size, firstRun.slice(0, 3), received.filter((batch) => batch.module === "leads").every((batch) => batch.ids.length <= 200)], [1253, 1253, first, true],
      "the first run sends the oldest changes first, 200 at a time, and goes past its limit of 1,000 to finish the 1,250 changed at one moment");
    equal(sent("opportunities"), [earlyDeal], "the other part is held back to that moment: the earlier opportunity goes, the later one waits");
    equal([(await state()).status, bulkMoment.includes((await state()).through)], ["CATCHING_UP", true], "the place is the moment of the bulk change, to the microsecond, and it says more is to come");

    reset(); await q(`update "TenantAppSyncConfig" set "syncCadenceMinutes" = null where "installId" = $1`, [installId]);
    equal((await processDueAppSyncs(25)).processed, 1, "one that is catching up is due at once, also without a cadence");
    equal([sent("leads"), sent("opportunities"), (await state()).status], [newer, [lateDeal], "OK"], "the next run sends the rest and nothing a second time");
    reset();
    equal([(await processDueAppSyncs(25)).processed, received.length], [0, 0], "then nothing is due");

    // ---- a change, the app down, and up again
    await q(`update "TenantAppSyncConfig" set "syncCadenceMinutes" = 1, "lastSyncedAt" = "lastSyncedAt" - interval '5 minutes' where "installId" = $1`, [installId]);
    await q(`update "Lead" set company = 'Changed', "updatedAt" = now() where id = $1`, [older[0]]);
    const before = (await state()).through;
    appDown = true; await processDueAppSyncs(25);
    equal([(await state()).status, (await state()).through, (await state()).error], ["FAILED", before, "HTTP 503"], "a run that fails leaves the place where it was");
    appDown = false;
    equal([(await processDueAppSyncs(25)).processed, received.length], [0, 0], "and waits before it is tried again");
    await q(`update "TenantAppSyncRun" set "createdAt" = now() - interval '5 minutes' where "installId" = $1 and status = 'FAILED'`, [installId]);
    await processDueAppSyncs(25);
    equal([sent("leads").filter((id) => id === older[0]).length, (await state()).status], [1, "OK"], "what the failed run held is sent by the next one");

    // ---- everything, when an admin asks
    reset();
    equal(await as(() => countEverythingForApp(admin, installId)), { leads: 1260, opportunities: 2 }, "\"Send everything\" says how many records that is");
    await as(() => sendEverythingToApp(admin, installId));
    let runs = 0; while ((await state()).status === "CATCHING_UP" && runs < 10) { await processDueAppSyncs(25); runs++; }
    equal([runs, new Set(sent("leads")).size, sent("leads").length, new Set(sent("opportunities")).size, (await state()).status], [2, 1260, 1260, 2, "OK"], "then every lead and opportunity goes once, over two runs");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and action = 'SYNC_EVERYTHING' and "entityId" = $2 and "userId" = $3`, [tenantId, installId, adminId])).rows[0].n, 1, "and the audit log says who asked");

    // ---- a place the release before this one left: a failed run had moved it on
    await q(`delete from "TenantAppSyncRun" where "installId" = $1`, [installId]);
    for (const [status, minutes] of [["SUCCESS", 30], ["FAILED", 2]] as const) await insert("TenantAppSyncRun", { installId, status, recordsSynced: 0, createdAt: ago(minutes) });
    await q(`update "TenantAppSyncConfig" set "lastSyncStatus" = 'FAILED', "lastSyncedAt" = (select "createdAt" from "TenantAppSyncRun" where "installId" = $1 and status = 'FAILED') where "installId" = $1`, [installId]);
    equal(await preview(), [1253, 2], "it starts from the last run that worked (30 minutes ago: the bulk change, the newer leads, today's change), so what the failed run held isn't lost");

    // ---- an app that may read less: one person's leads, without their email, and no opportunities
    reset();
    const repId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Rep', 'x', $4, 'ACTIVE', now())`, [repId, tenantId, `rep.${repId.slice(0, 8)}@smoke.invalid`, roleId]);
    const repsLead = await lead("The rep's", 8, { ownerId: repId, email: "parent@smoke.invalid" });
    const narrowApp = await insert("MarketplaceApp", { name: "Narrow", ownerId: adminId, webhookUrl: "https://93.184.216.34/narrow" });
    const narrowInstall = await insert("TenantAppInstall", { appId: narrowApp, status: "INSTALLED", requestedBy: adminId, createdAt: ago(60), recordAccess: "OWN", ownerUserId: repId, fieldPermissions: { leads: { email: "hidden" } } });
    await insert("TenantAppSyncConfig", { installId: narrowInstall, syncCadenceMinutes: 1, enabledModules: ["leads", "opportunities"] });
    await insert("TenantAppPermissionGrant", { installId: narrowInstall, moduleKey: "leads", scope: "read" });
    equal([(await as(() => dryRunSync(admin, narrowInstall))).preview, await as(() => countEverythingForApp(admin, narrowInstall))].map((one: any) => [one.leads?.count ?? one.leads, one.opportunities?.count ?? one.opportunities ?? null]),
      [[1, 0], [1, null]], "a preview and \"Send everything\" count only what that app may read");
    const calls: Array<{ module: string; records: Array<Record<string, unknown>> }> = [];
    const standIn = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => { calls.push(JSON.parse(String(init?.body))); return new Response("ok", { status: 200 }); }) as typeof fetch;
    await q(`update "TenantAppSyncConfig" set "lastSyncedAt" = now() where "installId" <> $1`, [narrowInstall]);
    await processDueAppSyncs(25);
    globalThis.fetch = standIn;
    equal([calls.map((call) => call.module), calls[0]?.records.map((record) => record.id), calls[0]?.records.some((record) => record.email)], [["leads"], [repsLead], false],
      "it is sent that person's lead only, without the email, and no opportunities");

    // ---- an app connected just now
    const lateInstall = await insert("TenantAppInstall", { appId: await insert("MarketplaceApp", { name: "Late", ownerId: adminId, webhookUrl: "https://93.184.216.34/late" }), status: "INSTALLED", requestedBy: adminId });
    await insert("TenantAppSyncConfig", { installId: lateInstall, syncCadenceMinutes: 1, enabledModules: ["leads"] });
    await insert("TenantAppPermissionGrant", { installId: lateInstall, moduleKey: "leads", scope: "read" });
    equal((await as(() => dryRunSync(admin, lateInstall))).preview.leads.count, 0, "an app connected now is sent nothing from before");
    console.log(`app-sync-smoke: ${checks} checks passed`);
  } finally {
    globalThis.fetch = realFetch;
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 5; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
