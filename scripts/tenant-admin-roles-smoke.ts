/**
 * Local-only real-database check for migration 0150 (migration 0150):
 *   - an "All records" role whose Admin module was never set becomes an explicit admin;
 *   - an "All records" role whose Admin module was set to anything but Full is left alone;
 *   - a workspace that would otherwise have no admin keeps one;
 *   - partner roles and Own/Team roles are never touched;
 *   - running it twice changes nothing more.
 * Everything (temporary tenants included) runs inside one transaction that is rolled back,
 * so the migration's whole-database scan leaves the developer's database exactly as it was.
 * Run: npx tsx scripts/tenant-admin-roles-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const migration = readFileSync(new URL("../migrations/0150_tenant_admin_from_admin_module.sql", import.meta.url), "utf8");
  const client = await getPool().connect();
  const q = (sql: string, args: unknown[] = []) => client.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  try {
    await q("begin");
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Admin roles smoke A', now()), ($2, 'Admin roles smoke B', now())`, [tenantA, tenantB]);
    const role = async (tenantId: string, name: string, permissions: object) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, name, permissions]);
      return id;
    };
    const person = async (tenantId: string, roleId: string, status = "ACTIVE") => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, $5, now())`, [id, tenantId, `admin-roles.${id.slice(0, 8)}@smoke.invalid`, roleId, status]);
      return id;
    };
    // Tenant A has a real admin; tenant B's only active user is on an All-records role explicitly set to "not admin".
    const aAdmin = await role(tenantA, "Tenant Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const aUnset = await role(tenantA, "Head of admissions", { recordAccess: "ALL", modules: { leads: "write" } });
    const aNoModules = await role(tenantA, "Old seeded admin", { recordAccess: "ALL" });
    const aExplicitNone = await role(tenantA, "Finance & Payout Admin", { recordAccess: "ALL", modules: { admin: "none" } });
    const aPartner = await role(tenantA, "Partner", { recordAccess: "ALL", isPartnerRole: true });
    const aOwn = await role(tenantA, "Counsellor", { recordAccess: "OWN" });
    await person(tenantA, aAdmin);
    await person(tenantA, aExplicitNone);
    const bManager = await role(tenantB, "Manager", { recordAccess: "ALL", modules: { admin: "write" } });
    const bUnused = await role(tenantB, "Unused all-records", { recordAccess: "ALL", modules: { admin: "none" } });
    await person(tenantB, bManager);

    const adminLevel = async (roleId: string) => (await q(`select permissions #>> '{modules,admin}' as level from "Role" where id = $1`, [roleId])).rows[0]?.level ?? null;
    const permissionsOf = async (roleId: string) => (await q(`select permissions from "Role" where id = $1`, [roleId])).rows[0]?.permissions;

    const leadsBefore = (await permissionsOf(aUnset)).modules.leads;
    await q(migration);

    check((await adminLevel(aUnset)) === "full", "an All-records role whose Admin module was never set becomes an explicit admin");
    check((await permissionsOf(aUnset)).modules.leads === leadsBefore, "its other module levels are kept");
    check((await adminLevel(aNoModules)) === "full", "an All-records role with no modules object at all becomes an explicit admin");
    check((await adminLevel(aExplicitNone)) === "none", "an All-records role explicitly set to no admin access is left alone");
    check((await adminLevel(aPartner)) === null, "a partner role is never promoted");
    check((await adminLevel(aOwn)) === null, "an Own-records role is never promoted");
    check((await adminLevel(bManager)) === "full", "a workspace that would have no admin keeps one: its active All-records role becomes admin");
    check((await adminLevel(bUnused)) === "none", "the lock-out guard only promotes roles somebody active is on");

    const snapshot = async () => JSON.stringify((await q(`select id, permissions from "Role" where "tenantId" in ($1, $2) order by id`, [tenantA, tenantB])).rows);
    const before = await snapshot();
    await q(migration);
    check((await snapshot()) === before, "running it again changes nothing");

    console.log(`tenant-admin-roles-smoke: ${checks} checks passed`);
  } finally {
    await q("rollback").catch(() => undefined);
    client.release();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
