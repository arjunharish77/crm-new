/**
 * Local-only real-database check for migration 0161 (module defaults): unbuilt modules
 * off everywhere, Voice bots off where no bot was ever built and untouched where one was, audit
 * rows written, and safe to run twice. Run: npx tsx scripts/module-defaults-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const withoutBot = randomUUID();
  const withBot = randomUUID();
  const ids = [withoutBot, withBot];
  const sql = readFileSync(path.join(process.cwd(), "migrations/0161_module_defaults_phase_a.sql"), "utf8");
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const status = async (tenantId: string, key: string) => (await q(`select status from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, key])).rows[0]?.status ?? null;
  try {
    for (const id of ids) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, `Module defaults smoke ${id}`]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COUNSELING', 'ENABLED')`, [randomUUID(), withoutBot]);
    await q(`insert into "VoiceBot" (id, "tenantId", name) values ($1, $2, 'Smoke bot')`, [randomUUID(), withBot]);

    await q(sql);
    for (const key of ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"]) {
      check((await status(withoutBot, key)) === "DISABLED", `${key} off for workspace without bot`);
      check((await status(withBot, key)) === "DISABLED", `${key} off for workspace with bot`);
    }
    check((await status(withoutBot, "VOICE_BOT")) === "DISABLED", "Voice bots off where no bot was built");
    check((await status(withBot, "VOICE_BOT")) === null, "Voice bots untouched where a bot exists (no row = enabled)");
    const auditCount = async () => Number((await q(`select count(*) from "TenantModuleAuditLog" where "tenantId" = any($1::text[])`, [ids])).rows[0].count);
    const firstRun = await auditCount();
    check(firstRun === 7, `7 audit rows (3 + 3 unbuilt, 1 voice bot), got ${firstRun}`);

    await q(sql); // second run changes nothing
    check((await auditCount()) === firstRun, "second run writes no audit rows");
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    await q(`delete from "TenantModuleAuditLog" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "VoiceBot" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).catch(() => undefined);
    await pool.end();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
