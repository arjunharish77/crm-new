/**
 * Local-only real-database check that an installed marketplace app can create and update leads
 * and opportunities through the app actor: the AuditLog row must be written (userId is a real
 * user, FK) and record the app as the change source.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/app-actor-audit-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { enterTenantContext } from "../src/lib/db/tenant-context";
import { buildAppScopedActor } from "../src/lib/server/marketplace-inbound";
import { createLeadForTenant, updateLeadForTenant, createOpportunityForTenant, updateOpportunityForTenant } from "../src/lib/server/crm";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'App actor smoke', now())`, [tenantId]);
    for (const name of ["lead", "opportunity"]) {
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), tenantId, name]);
    }
    const typeId = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") select $1, $2, id, 'Smoke type', now() from "ObjectDefinition" where "tenantId" = $2 and name = 'opportunity'`, [typeId, tenantId]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [randomUUID(), tenantId, typeId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL"}', now())`, [roleId, tenantId]);
    const ownerId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Owner', 'x', $4, now())`, [ownerId, tenantId, `appactor.${ownerId.slice(0, 8)}@smoke.invalid`, roleId]);
    const appId = randomUUID();
    await q(`insert into "MarketplaceApp" (id, "tenantId", name, "ownerId", "updatedAt") values ($1, $2, 'Smoke app', $3, now())`, [appId, tenantId, ownerId]);

    enterTenantContext({ tenantId, userId: null, roleId: null });
    const actor: any = await buildAppScopedActor({ appId, tenantId, recordAccess: "ALL", ownerUserId: ownerId, fieldPermissions: null });
    const lead: any = await createLeadForTenant(actor, { name: "App lead", email: "app.lead@smoke.invalid" });
    check(lead?.id, "app creates a lead");
    await updateLeadForTenant(actor, lead.id, { name: "App lead renamed" });
    check(true, "app updates a lead");
    const opp: any = await createOpportunityForTenant(actor, { title: "App opportunity", leadId: lead.id, opportunityTypeId: typeId });
    check(opp?.id, "app creates an opportunity");
    await updateOpportunityForTenant(actor, opp.id, { title: "App opportunity renamed" });
    check(true, "app updates an opportunity");

    const rows = (await q(`select "userId", action, "entityType", metadata from "AuditLog" where "tenantId" = $1 and "entityType" in ('LEAD','OPPORTUNITY')`, [tenantId])).rows;
    check(rows.length >= 4, "audit rows written for all four writes");
    check(rows.every((r) => r.userId !== appId), "userId is never the app id");
    check(rows.every((r) => r.metadata?.source?.kind === "APP" && r.metadata.source.id === appId), "every row records the app as the source");
    console.log(`app-actor-audit-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]).catch(() => undefined);
    await pool.end();
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
