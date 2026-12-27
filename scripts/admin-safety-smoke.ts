/**
 * Local-only real-database check of admin safety (ADM-3, ADM-4; src/lib/server/admin-guard.ts):
 *   - the last active admin can't be switched off, moved to another role, or lose the role's admin
 *     access, also when two admins remove each other at the same moment;
 *   - nobody deactivates their own account; a switched-off person can be switched on again;
 *   - a role in use can't be deleted, and the message says by whom or what.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/admin-safety-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { deletePermissionTemplateForTenant, deleteTenantRole, updateTenantRole, updateTenantScopedUser } from "../src/lib/server/admin";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => pattern.test(String(error?.message)), label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Admin safety smoke', now())`, [tenantId]);
    const adminPermissions = { recordAccess: "ALL", modules: { admin: "full", leads: "full" } };
    const role = async (name: string, permissions: object) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, name, permissions]); return id; };
    const [adminRole, repRole, spareRole, teamRole] = [await role("Admin", adminPermissions), await role("Rep", { recordAccess: "OWN", modules: { admin: "none" } }), await role("Spare", {}), await role("Team default", {})];
    const person = async (roleId: string) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [id, tenantId, `safety.${id.slice(0, 8)}@smoke.invalid`, roleId]); return { id, tenantId, roleId }; };
    const [one, two, rep] = [await person(adminRole), await person(adminRole), await person(repRole)];
    const as = <T>(actor: any, run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: actor.id, roleId: actor.roleId }, run);
    const change = (actor: any, id: string, input: object) => as(actor, () => updateTenantScopedUser(tenantId, id, input as any, actor));
    const status = async (id: string) => (await q(`select status, "roleId" from "User" where id = $1`, [id])).rows[0];

    await refused(change(one, one.id, { status: "INACTIVE" }), /your own account/, "nobody switches themselves off");
    await change(one, two.id, { status: "INACTIVE" });
    equal((await status(two.id)).status, "INACTIVE", "an admin can switch another one off while one is left");
    await refused(change(two, one.id, { status: "INACTIVE" }), /without an active admin/, "the last one stays on");
    await refused(change(one, one.id, { roleId: repRole }), /without an active admin/, "and can't take another role");
    equal(await status(one.id), { status: "ACTIVE", roleId: adminRole }, "a refused change leaves nothing behind");
    await refused(as(one, () => updateTenantRole(tenantId, adminRole, { name: "Admin", permissions: { modules: { admin: "view" } } } as any, one)), /without an active admin/, "nor can the role lose its admin access");
    await as(one, () => updateTenantRole(tenantId, adminRole, { name: "Administrators", permissions: adminPermissions } as any, one));
    equal((await q(`select name from "Role" where id = $1`, [adminRole])).rows[0].name, "Administrators", "other changes to it are fine");
    await change(one, two.id, { status: "ACTIVE" });
    equal((await status(two.id)).status, "ACTIVE", "a switched-off person can be switched on again");
    const race = await Promise.allSettled([change(one, two.id, { status: "INACTIVE" }), change(two, one.id, { status: "INACTIVE" })]);
    equal([race.filter((result) => result.status === "fulfilled").length, (await q(`select 1 from "User" where "tenantId" = $1 and "roleId" = $2 and status = 'ACTIVE'`, [tenantId, adminRole])).rowCount], [1, 1], "two admins switching each other off at once: one stays");

    const remove = (id: string) => as(one, () => deleteTenantRole(tenantId, id, one));
    await refused(remove(repRole), /^1 person has this role/, "a role someone has can't be deleted");
    await change(one, rep.id, { status: "INACTIVE" });
    await refused(remove(repRole), /switched-off accounts included/, "also when they are switched off");
    await q(`insert into "Team" (id, "tenantId", name, "defaultRoleId", "updatedAt") values ($1, $2, 'Admissions', $3, now())`, [randomUUID(), tenantId, teamRole]);
    await refused(remove(teamRole), /default role of the team Admissions/, "nor a team's default role");
    await remove(spareRole);
    equal((await q(`select 1 from "Role" where id = $1`, [spareRole])).rowCount, 0, "a role nobody uses can");

    // ---- a permission template (owner, 27 Dec 2026): what it hides would show again ----
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides phones', '{}', now())`, [template, tenantId]);
    const removeTemplate = (workspace = tenantId) => as(one, () => deletePermissionTemplateForTenant(workspace, template));
    const isThere = async () => (await q(`select 1 from "PermissionTemplate" where id = $1`, [template])).rowCount === 1;
    await q(`update "User" set "permissionTemplateId" = $1 where id = $2`, [template, rep.id]);
    equal((await status(rep.id)).status, "INACTIVE", "the person who has it is switched off");
    await refused(removeTemplate(), /^1 person has this template, switched-off accounts included/, "a template somebody has can't be deleted");
    await q(`update "User" set "permissionTemplateId" = null where id = $1`, [rep.id]);
    await q(`update "Role" set "permissionTemplateId" = $1 where id = $2`, [template, repRole]);
    await refused(removeTemplate(), /^The role Rep has this template/, "nor one a role has");
    await q(`update "Role" set "permissionTemplateId" = null where id = $1`, [repRole]);
    await q(`insert into "SalesGroup" (id, "tenantId", name, "permissionTemplateId", "updatedAt") values ($1, $2, 'North', $3, now())`, [randomUUID(), tenantId, template]);
    await refused(removeTemplate(), /^The sales group North has this template/, "nor one a sales group has");
    equal(await isThere(), true, "a refused delete leaves it");
    await q(`update "SalesGroup" set "permissionTemplateId" = null where "tenantId" = $1`, [tenantId]);
    await removeTemplate(randomUUID());
    equal(await isThere(), true, "another workspace can't delete it");
    await removeTemplate();
    equal(await isThere(), false, "one nobody has can be deleted");

    console.log(`admin-safety-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
