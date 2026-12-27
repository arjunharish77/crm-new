/**
 * Local-only real-database check that a new case in a queue follows Settings > Calling > Agent capacity
 * (owner, 27 Dec 2026): members take turns, somebody outside their hours or over a limit is passed over,
 * nobody free means the turn as before, and the limits don't count with Telephony off or for an owner chosen by hand.
 * Temporary workspace, removed afterwards. Run: npx tsx scripts/case-queue-capacity-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createCaseForTenant } from "../src/lib/repositories/cases-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  // The workspace is set up by the platform; the checks themselves run as its people, also with row security on.
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const { tenantId, userId } = await createTenantWithAdmin({ name: `Case queue smoke ${randomUUID().slice(0, 8)}`, adminName: "Smoke Admin", adminEmail: `cqc.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    const admin: any = await runWithTenantContext({ tenantId, userId, roleId: null }, () => getCurrentUserById(userId));
    await runWithTenantContext({ tenantId, userId, roleId: admin.roleId ?? null }, async () => {
      const telephony = (status: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', $3) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId, status]);
      await telephony("ENABLED");
      const queueId = randomUUID();
      await q(`insert into "CaseQueue" (id, "tenantId", name) values ($1, $2, 'Student support')`, [queueId, tenantId]);
      const names = new Map<string, string>();
      // Put in last first: the turn follows when each joined, not how the rows happen to lie in the table.
      for (const [name, joined] of [["C", 3], ["B", 2], ["A", 1]] as const) {
        const id = randomUUID();
        names.set(id, name);
        await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "updatedAt") values ($1, $2, $3, $4, $5, 'x', now())`, [id, tenantId, admin.roleId, `${name}.${id.slice(0, 8)}@smoke.invalid`, `Demo Agent ${name}`]);
        await q(`insert into "CaseQueueMembership" (id, "tenantId", "queueId", "userId", "createdAt") values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, queueId, id, new Date(Date.UTC(2026, 0, joined)).toISOString()]);
      }
      const idOf = (name: string) => [...names].find(([, value]) => value === name)![0];
      const newCase = async (ownerId?: string) => names.get(((await createCaseForTenant(admin, { subject: "Fee receipt", queueId, ownerId } as any)) as any).ownerId);
      const next = async (count: number) => { let owners = ""; for (let i = 0; i < count; i++) owners += await newCase(); return owners; };
      const cursor = async () => (await q(`select "roundRobinCursor" from "CaseQueue" where id = $1`, [queueId])).rows[0].roundRobinCursor;
      // Hours of one minute, twelve hours from now, so the check gives the same result at any time of day.
      const away = (() => { const at = new Date(Date.now() + 12 * 3_600_000 + 5.5 * 3_600_000); const clock = (date: Date) => date.toISOString().slice(11, 16); return { enabled: true, start: clock(at), end: clock(new Date(at.getTime() + 60_000)) }; })();
      const limit = (name: string, values: { workingHours?: unknown; tasks?: number | null }) => q(
        `insert into "AgentAvailability" (id, "tenantId", "userId", status, "workingHours", "maxSimultaneousAssignments") values ($1, $2, $3, 'ONLINE', $4, $5)
         on conflict ("tenantId", "userId") do update set "workingHours" = excluded."workingHours", "maxSimultaneousAssignments" = excluded."maxSimultaneousAssignments"`,
        [randomUUID(), tenantId, idOf(name), JSON.stringify(values.workingHours ?? {}), values.tasks ?? null]);

      equal(await next(4), "ABCA", "without limits the members take turns");
      await limit("B", { workingHours: away });
      equal(await next(3), "CAC", "somebody outside their hours is passed over");
      equal(await cursor(), 2, "the turn remembers who got the last case");
      await limit("B", {});
      equal(await next(2), "AB", "back in their hours, they get cases again");
      await limit("C", { tasks: 0 });
      equal(await next(2), "AB", "somebody who reached most open tasks is passed over");
      equal(await newCase(idOf("C")), "C", "an owner chosen by hand is never passed over");
      equal(await cursor(), 1, "and doesn't use up a turn");
      await limit("A", { workingHours: away });
      await limit("B", { workingHours: away });
      equal(await next(3), "CAB", "with nobody free the turn goes on as before");
      await limit("C", {});
      equal(await next(2), "CC", "the only one who is free gets them all");
      await telephony("DISABLED");
      equal(await next(3), "ABC", "with Telephony off there are no limits");
    });
    console.log(`case-queue-capacity-smoke: ${checks} checks passed`);
  } finally {
    const { Client } = require("pg");
    const direct = new Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    const tables = (await direct.query(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (const table of ["UserSession", "PasswordHistory"]) await direct.query(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await direct.query(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await direct.query(`delete from "Tenant" where id = $1`, [tenantId]);
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
