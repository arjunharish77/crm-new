/**
 * Local-only real-database check of the rules of migration 0243 and of the nightly look at links between workspaces
 * (lib/server/workspace-links.ts): statuses outside the lists, links to records that go, times with their zone, and the two
 * look-ups that name the workspace. Temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/database-rules-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool } from "../src/lib/db/pool";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { checkWorkspaceLinks } from "../src/lib/server/workspace-links";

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
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(d.directDatabaseUrl()).hostname), "Local database required");
  const { Client } = require("pg");
  const direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (sql: string, args: unknown[], code: string, label: string) => { await assert.rejects(q(sql, args), (error: any) => error.code === code, label); checks++; };
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `dr.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const a = await workspace("Rules"), b = await workspace("Rules other");
  try {
    // ---- Statuses
    await refused(`update "User" set status = 'Active' where id = $1`, [a.userId], "23514", "a person's status outside the list");
    await refused(`update "Tenant" set status = 'CLOSED' where id = $1`, [a.tenantId], "23514", "a workspace's");
    equal(await q(`select conrelid::regclass::text as t from pg_constraint where conname like '%\\_status\\_check' and not convalidated and conrelid::regclass::text in ('"User"','"Tenant"','"ImportJob"','"WebhookOutbox"','"AutomationQueue"','"AutomationExecution"')`), [], "the lists hold for the old rows too");

    // ---- Links
    const lead = async (t: { tenantId: string; userId: string }, owner = t.userId) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", name, status, source, "createdBy", "ownerId", "objectId", "updatedAt") select $1, $2, 'Demo Lead', 'NEW', 'Web', $3, $4, o.id, now() from "ObjectDefinition" o where o."tenantId" = $2 limit 1`, [id, t.tenantId, t.userId, owner]); return id; };
    const person = async (t: { tenantId: string; userId: string }) => { const id = randomUUID(); await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, status, "updatedAt") select $1, "tenantId", "roleId", $2, 'Asha Agent', 'x', 'ACTIVE', now() from "User" where id = $3`, [id, `${id}@smoke.invalid`, t.userId]); return id; };
    const agent = await person(a), call = randomUUID();
    await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "startedAt", "createdAt") values ($1, $2, 'manual', $3, 'OUTBOUND', 'a word of the phone company', $4, now(), now())`, [call, a.tenantId, randomUUID(), agent]);
    await q(`insert into "Notification" (id, "tenantId", "userId", title, message, "createdAt") values ($1, $2, $3, 'T', 'M', now())`, [randomUUID(), a.tenantId, agent]);
    await refused(`insert into "Notification" (id, "tenantId", "userId", title, message, "createdAt") values ($1, $2, $3, 'T', 'M', now())`, [randomUUID(), a.tenantId, randomUUID()], "23503", "a notification for nobody");
    await q(`delete from "User" where id = $1`, [agent]);
    equal(await q(`select "agentId", status from "TelephonyCallLog" where id = $1`, [call]), [{ agentId: null, status: "a word of the phone company" }], "the agent is gone: the call stays, without them, and any provider status is kept");
    equal(await q(`select id from "Notification" where "userId" = $1`, [agent]), [], "and their notifications went with them");

    // ---- Across workspaces
    const before = (await checkWorkspaceLinks()).across;
    await lead(a, b.userId);
    const theirs = await lead(b);
    await q(`update "TelephonyCallLog" set "leadId" = $2::uuid where id = $1`, [call, theirs]);
    const found = (await checkWorkspaceLinks()).across.filter((entry) => !before.some((old) => old.from === entry.from && old.column === entry.column && old.rows === entry.rows)).map((entry) => `${entry.from}.${entry.column}`);
    equal(found.sort(), ["Lead.ownerId", "TelephonyCallLog.leadId"], "a lead with an owner of another workspace and a call with such a lead are found");
    const role = (await q(`select "roleId" from "User" where id = $1`, [b.userId]))[0].roleId;
    const own: any = await getCurrentUserById(a.userId);
    await q(`update "User" set "roleId" = $2 where id = $1`, [a.userId, role]);
    const wrong: any = await getCurrentUserById(a.userId);
    equal([own.isTenantAdmin, !!wrong.isTenantAdmin], [true, false], "a role of another workspace gives nobody its rights");

    // ---- Times
    equal(await q(`select count(*)::int as n from information_schema.columns where table_schema = 'public' and data_type = 'timestamp without time zone' and table_name <> 'SchemaMigration'`), [{ n: 0 }], "every time has its zone");
    console.log(`Database rules smoke: ${checks} checks passed.`);
  } finally {
    await removeWorkspaces(q, [a.tenantId, b.tenantId]);
    await direct.end();
    await closePool();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
