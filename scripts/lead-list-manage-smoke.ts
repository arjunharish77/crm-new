/**
 * Local-only real-database check of renaming and deleting lists (owner, 27 Dec 2026):
 *   - only the person who made the list or an admin may; another workspace finds nothing;
 *   - a list something still uses can't be deleted, and the answer says what uses it (names for admins only);
 *   - a finished campaign or an archived automation doesn't hold it;
 *   - deleting takes the list and who is in it, never a lead, and leaves other lists alone.
 * Temporary tenants, removed afterwards. Run: tsx scripts/lead-list-manage-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { describeLeadListUsage } from "../src/lib/lead-lists";
import * as crm from "../src/lib/server/crm";

const asRequest = <A extends unknown[], T>(run: (user: any, ...args: A) => Promise<T>) => (user: any, ...args: A) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, () => run(user, ...args));
const [create, rename, remove, usage] = [asRequest(crm.createLeadListForTenant), asRequest(crm.renameLeadListForTenant), asRequest(crm.deleteLeadListForTenant), asRequest(crm.getLeadListUsageForTenant)];
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, message: string | RegExp, label: string) => { await assert.rejects(work, (error: Error) => (typeof message === "string" ? error.message === message : message.test(error.message)), label); checks++; };
  const tenants = [randomUUID(), randomUUID()]; const [tenantId, otherId] = tenants;
  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'List smoke', now())`, [id]);
    const roles = new Map<string, string>(tenants.map((id) => [id, randomUUID()]));
    for (const [tenant, role] of roles) await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke', '{}', now())`, [role, tenant]);
    const person = async (tenant: string, isTenantAdmin: boolean, level = "full") => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [id, tenant, `list.${id.slice(0, 8)}@smoke.invalid`, roles.get(tenant)]);
      return { id, tenantId: tenant, isTenantAdmin, role: { permissions: { recordAccess: "ALL", modules: { leads: level } } } };
    };
    const admin = await person(tenantId, true); const maker = await person(tenantId, false); const colleague = await person(tenantId, false);
    const writer = await person(tenantId, false, "write"); const stranger = await person(otherId, true);
    const objectId = randomUUID(); const leadId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "updatedAt") values ($1, $2, $3, 'Demo Student 1', $4, now())`, [leadId, tenantId, objectId, maker.id]);
    const list = await create(maker, { name: "Walk-ins", type: "STATIC", leadIds: [leadId] });
    const other = await create(maker, { name: "Interview day", type: "STATIC", leadIds: [leadId] });
    const names = async () => (await q(`select name from "LeadList" where "tenantId" = $1 order by name`, [tenantId])).map((row) => row.name);

    await refused(rename(colleague, list.id, { name: "Mine now" }), "FORBIDDEN", "someone else can't rename it");
    await refused(remove(colleague, list.id), "FORBIDDEN", "or delete it");
    await refused(rename(stranger, list.id, { name: "x" }), "LEAD_LIST_NOT_FOUND", "another workspace finds no such list");
    await refused(remove(stranger, list.id), "LEAD_LIST_NOT_FOUND", "nor deletes it");
    await refused(remove(maker, "not-an-id"), "LEAD_LIST_NOT_FOUND", "an address that isn't one is no error of ours");
    await refused(rename(maker, list.id, { name: "  " }), "LEAD_LIST_NAME_REQUIRED", "a list keeps a name");
    equal((await rename(maker, list.id, { name: " Walk-ins 2027 ", description: "At the counter" })).name, "Walk-ins 2027", "its maker renames it");
    equal((await rename(admin, list.id, { name: "Walk-ins 2028" })).description, "At the counter", "an admin too; what isn't sent stays");
    const own = await create(writer, { name: "Writer's", type: "SMART", filters: [] });
    equal((await rename(writer, own.id, { name: "Writer's own" })).name, "Writer's own", "without the delete right one can still rename");
    await refused(remove(writer, own.id), "FORBIDDEN", "but not delete");

    const campaign = randomUUID(); const automation = randomUUID();
    await q(`insert into "MarketingCampaign" (id, "tenantId", name, channel, "audienceType", "audienceConfig") values ($1, $2, 'Open day', 'SMS', 'LEAD_LIST', $3)`, [campaign, tenantId, { leadListId: list.id }]);
    await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, steps, workflow, "updatedAt") values ($1, $2, 'Add walk-ins', '{}', '[]', $3, now())`, [automation, tenantId, { nodes: [{ data: { config: { listId: list.id } } }] }]);
    equal(describeLeadListUsage(await usage(admin, list.id)), "1 campaign (Open day) and 1 automation (Add walk-ins)", "an admin reads what uses it, by name");
    equal(describeLeadListUsage(await usage(maker, list.id)), "1 campaign and 1 automation", "its maker how many");
    await refused(remove(admin, list.id), /can't be deleted.*Open day/, "while in use it stays");
    equal(await names(), ["Interview day", "Walk-ins 2028", "Writer's own"], "all lists are still there");
    await q(`update "MarketingCampaign" set status = 'COMPLETED' where id = $1`, [campaign]);
    await q(`update "AutomationV2" set "deletedAt" = now() where id = $1`, [automation]);
    equal(await usage(admin, list.id), [], "a finished campaign and an archived automation don't hold it");
    await remove(maker, list.id);
    equal(await names(), ["Interview day", "Writer's own"], "it is gone, the others stay");
    equal([await q(`select "listId" from "LeadListMember" where "tenantId" = $1`, [tenantId]), (await q(`select name from "Lead" where id = $1`, [leadId]))[0]?.name], [[{ listId: other.id }], "Demo Student 1"], "the lead stays, in its other list too");
    equal((await q(`select action, before ->> 'name' as before, after ->> 'name' as after from "AuditLog" where "tenantId" = $1 and "entityType" = 'LEAD_LIST' and "entityId" = $2 and action <> 'CREATE' order by "createdAt"`, [tenantId, list.id])),
      [{ action: "UPDATE", before: "Walk-ins", after: "Walk-ins 2027" }, { action: "UPDATE", before: "Walk-ins 2027", after: "Walk-ins 2028" }, { action: "DELETE", before: "Walk-ins 2028", after: null }], "the audit log has each change");
    console.log(`lead-list-manage-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
