/**
 * Local-only real-database check of delayed-step claiming:
 *   - two workers that pick up the same due step run it once;
 *   - a claim whose lease ran out is recovered and runs;
 *   - a step whose claims ran out too often is marked FAILED without running.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/automation-queue-lease-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createAutomationForTenant, processDueAutomationJobs } from "../src/lib/repositories/automations-postgres";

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
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Queue lease smoke', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'AUTOMATION', 'ENABLED', now()) on conflict do nothing`, [randomUUID(), tenantId]).catch(() => undefined);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, tenantId, { recordAccess: "ALL", modules: { admin: "full" } }]);
    const userId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [userId, tenantId, `lease.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin = { id: userId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    const automation: any = await createAutomationForTenant(admin, {
      name: "Lease smoke", trigger: { type: "MANUAL" },
      workflow: { nodes: [{ id: "step", data: { type: "notify_user", title: "Follow up" } }], edges: [] },
    });
    const leadId = randomUUID();
    const addJob = async (status: string, attempts: number, lease: string | null) => {
      const id = randomUUID();
      await q(
        `insert into "AutomationQueue" (id, "tenantId", "automationId", "userId", "entityType", "entityId", record, "resumeNodeIds", status, "runAt", attempts, "leaseExpiresAt", "updatedAt")
         values ($1, $2, $3, $4, 'LEAD', $5, $6, $7, $8, now() - interval '1 minute', $9, $10, now())`,
        [id, tenantId, automation.id, userId, leadId, { id: leadId, ownerId: userId }, JSON.stringify(["step"]), status, attempts, lease],
      );
      return id;
    };
    const runsOf = async (id: string) => Number((await q(`select count(*)::int as n from "AutomationExecution" where "tenantId" = $1 and context ->> 'queueId' = $2`, [tenantId, id])).rows[0].n);
    const row = async (id: string) => (await q(`select status, attempts, "leaseExpiresAt" from "AutomationQueue" where id = $1`, [id])).rows[0];

    const due = await addJob("PENDING", 0, null);
    await Promise.all([processDueAutomationJobs(50), processDueAutomationJobs(50)]);
    check((await runsOf(due)) === 1, "two workers on the same due step run it once");
    check((await row(due)).status === "COMPLETED" && (await row(due)).attempts === 1, "it is completed after one attempt");

    const abandoned = await addJob("RUNNING", 1, new Date(Date.now() - 60_000).toISOString());
    await processDueAutomationJobs(50);
    check((await runsOf(abandoned)) === 1 && (await row(abandoned)).status === "COMPLETED", "a claim whose lease ran out is recovered and runs");

    const held = await addJob("RUNNING", 1, new Date(Date.now() + 5 * 60_000).toISOString());
    await processDueAutomationJobs(50);
    check((await runsOf(held)) === 0 && (await row(held)).status === "RUNNING", "a claim that is still within its lease is left alone");

    const poison = await addJob("RUNNING", 3, new Date(Date.now() - 60_000).toISOString());
    await processDueAutomationJobs(50);
    check((await row(poison)).status === "FAILED", "a step whose claims ran out too often is FAILED");
    check((await runsOf(poison)) === 1 && (await q(`select status from "AutomationExecution" where context ->> 'queueId' = $1`, [poison])).rows[0].status === "FAILED", "and shows as FAILED in run history without running");
    console.log(`automation-queue-lease-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
