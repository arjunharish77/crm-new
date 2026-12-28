/**
 * Local-only real-database check of the audit log page (UI review S5): an entry of every record
 * type the page can name, paging, filters, and that staff see only their own entries.
 * Temporary tenants, removed afterwards. Run: tsx scripts/audit-log-list-smoke.ts
 */
import { createRequire } from "module";
import { readFileSync } from "node:fs";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { listTenants } from "../src/lib/repositories/auth-admin-postgres";
import { listAuditLogOptions, listAuditLogPage } from "../src/lib/server/audit-log-list";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const [tenantId, otherTenantId] = [randomUUID(), randomUUID()];
  const [admin, staff, foreign] = [randomUUID(), randomUUID(), randomUUID()];
  try {
    for (const id of [tenantId, otherTenantId]) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Audit smoke', now())`, [id]);
    const roles = new Map<string, string>();
    for (const id of [tenantId, otherTenantId]) {
      roles.set(id, randomUUID());
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke role', '{}', now())`, [roles.get(id), id]);
    }
    for (const [id, tenant, name] of [[admin, tenantId, "Asha Admin"], [staff, tenantId, "Sam Staff"], [foreign, otherTenantId, "Other"]]) {
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `${id}@smoke.invalid`, name, roles.get(tenant)]);
    }
    const lead = randomUUID();
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Ravi Lead', now())`, [lead, tenantId, objectId]);
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions) values ($1, $2, 'No phone numbers', '{}')`, [template, tenantId]);
    let minute = 0;
    const log = async (tenant: string, userId: string, entityType: string, entityId: string, after: unknown = null, action = "UPDATE") => {
      minute += 1;
      await q(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", after, "createdAt") values ($1, $2, $3, $4, $5, $6, $7, now() - $8 * interval '1 minute')`, [randomUUID(), tenant, userId, action, entityType, entityId, after === null ? null : JSON.stringify(after), minute]);
    };
    const types = [...readFileSync("src/lib/server/audit-log-list.ts", "utf8").matchAll(/when '([A-Z_]+)' then/g)].map((match) => match[1]);
    assert.ok(types.length >= 20, "found the record types");
    const as = <T>(userId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null }, work);
    const page = (userId: string, isTenantAdmin: boolean, filters = {}) => as(userId, () => listAuditLogPage({ id: userId, tenantId, isTenantAdmin }, filters));

    for (const type of types) {
      await log(tenantId, admin, type, type === "LEAD" ? lead : ["USER", "USER_PERMISSIONS", "AGENT_AVAILABILITY"].includes(type) ? staff : type === "ROLE" ? roles.get(tenantId)! : type === "PERMISSION_TEMPLATE" ? template : randomUUID());
      const only = await page(admin, true, { entityTypes: [type] }); // one type at a time, so a bad join names itself
      equal(only.data.length, 1, `${type} loads`);
      if (type === "LEAD") equal(only.data[0].recordName, "Ravi Lead", "the lead's name");
      if (type === "USER") equal(only.data[0].recordName, "Sam Staff", "the person's name");
      if (type === "ROLE") equal(only.data[0].recordName, "Smoke role", "the role's name");
      if (type === "PERMISSION_TEMPLATE") equal(only.data[0].recordName, "No phone numbers", "the template's name");
    }
    await log(tenantId, staff, "TASK", "not-a-uuid", { title: "Call Ravi", leadId: lead }, "CREATE");
    await log(tenantId, staff, "NOTE", randomUUID(), { leadId: "gone" }, "CREATE");
    await log(otherTenantId, foreign, "LEAD", randomUUID());
    const total = types.length + 2;
    const all = await page(admin, true, { pageSize: 10 });
    equal([all.total, all.data.length, all.totalIsCapped], [total, 10, false], "admin sees the whole workspace, a page at a time");
    const seen = new Set<string>();
    for (let n = 1; n <= Math.ceil(total / 10); n += 1) for (const row of (await page(admin, true, { pageSize: 10, page: n })).data) seen.add(row.id);
    equal(seen.size, total, "every entry once across the pages");
    const mine = await page(staff, false, { userId: admin });
    equal([mine.total, mine.data.every((row) => row.user.id === staff)], [2, true], "staff see only their own, whoever they ask for");
    equal([mine.data[0].recordName, mine.data[0].leadName, mine.data[0].user.name], ["Call Ravi", "Ravi Lead", "Sam Staff"], "names, not ids");
    equal((await page(admin, true, { userId: staff, actions: ["CREATE"], entityTypes: ["TASK"] })).total, 1, "filters combine");
    equal((await page(admin, true, { dateBefore: "2000-01-01" })).total, 0, "date filter");
    const options = await as(admin, () => listAuditLogOptions({ id: admin, tenantId, isTenantAdmin: true }));
    equal([options.people.length, options.actions.sort()], [2, ["CREATE", "UPDATE"]], "admin pick lists");
    const own = await as(staff, () => listAuditLogOptions({ id: staff, tenantId }));
    equal([own.people.length, own.entityTypes.sort()], [0, ["NOTE", "TASK"]], "staff pick lists name nobody else");
    const listed = (await listTenants()).find((tenant: any) => tenant.id === tenantId);
    equal([listed?._count, typeof listed?.environment], [{ users: 2, leads: 1 }, "string"], "workspace list counts and environment");
    console.log(`audit-log-list-smoke: ${checks} checks passed`);
  } finally {
    for (const table of ["AuditLog", "PermissionTemplate", "Lead", "ObjectDefinition", "User", "Role"]) await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [[tenantId, otherTenantId]]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [[tenantId, otherTenantId]]);
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
