/**
 * Local-only real-database check of the automation event backlog:
 *   - an event queued behind waiting events stays queued, with a QUEUED run per matching automation;
 *   - two workers draining the same workspace run every event exactly once, in the order queued;
 *   - the queue ends empty (all DONE) and every run row ends COMPLETED.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/automation-event-backlog-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createAutomationForTenant, processAutomationEventBacklog, queueAutomationEvent, runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++ };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Event backlog smoke', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'AUTOMATION', 'ENABLED', now()) on conflict do nothing`, [randomUUID(), tenantId]).catch(() => undefined);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', $3, now())`, [roleId, tenantId, { recordAccess: "ALL", modules: { admin: "full" } }]);
    const userId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [userId, tenantId, `backlog.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const admin = { id: userId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } } as any;
    await createAutomationForTenant(admin, {
      name: "Backlog smoke", trigger: { type: "LEAD_CREATED" },
      workflow: { nodes: [{ id: "step", data: { type: "notify_user", title: "Welcome" } }], edges: [] },
    });

    const leads = Array.from({ length: 6 }, () => randomUUID());
    for (const leadId of leads.slice(0, 4)) {
      const queued = await queueAutomationEvent(admin, "LEAD_CREATED", "LEAD", leadId, { id: leadId, ownerId: userId });
      check(queued.length === 1 && queued[0].status === "QUEUED", "queued event shows QUEUED");
    }
    const live = await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leads[4], { id: leads[4], ownerId: userId });
    check(live.length === 1 && live[0].status === "QUEUED", "a live event under the limit still queues behind waiting events");
    check(Number((await q(`select count(*)::int as n from "AutomationExecution" where "tenantId" = $1 and status = 'QUEUED'`, [tenantId])).rows[0].n) === 5, "five QUEUED runs, nothing ran yet");
    check(Number((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1`, [tenantId])).rows[0].n) === 0, "no step ran while queued");

    const [a, b] = await Promise.all([processAutomationEventBacklog({ tenantId }), processAutomationEventBacklog({ tenantId })]);
    check(a.processed + b.processed === 5 && a.failed + b.failed === 0, "two workers together processed the five events");
    const runs = (await q(`select "entityId", status, "startedAt" from "AutomationExecution" where "tenantId" = $1 order by "startedAt" asc, id`, [tenantId])).rows;
    check(runs.length === 5 && runs.every((row) => row.status === "COMPLETED"), "five runs, each COMPLETED, none duplicated");
    check(JSON.stringify(runs.map((row) => row.entityId)) === JSON.stringify(leads.slice(0, 5)), "runs happened in the order the events were queued");
    check(Number((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1`, [tenantId])).rows[0].n) === 5, "each event's step ran exactly once");
    check(Number((await q(`select count(*)::int as n from "AutomationEventBacklog" where "tenantId" = $1 and status <> 'DONE'`, [tenantId])).rows[0].n) === 0, "the queue is empty");

    const after = await runAutomationsForEvent(admin, "LEAD_CREATED", "LEAD", leads[5], { id: leads[5], ownerId: userId });
    check(after.length === 1 && after[0].status === "COMPLETED", "with the queue empty, a live event runs straight away again");
    console.log(`automation-event-backlog-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await pool.end();
  }
}

// The rate limiter keeps a Redis connection open, so exit explicitly.
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
