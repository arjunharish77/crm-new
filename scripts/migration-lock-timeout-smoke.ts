// Phase B B2-3 (OPS-5, BE-21): the migration runner's lock timeout and retry, against a real
// PostgreSQL. Creates and drops its own generated database from LOCAL_POSTGRES_ADMIN_URL (loopback
// only, never production); it never touches the database in DATABASE_URL.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:5432/postgres npx tsx scripts/migration-lock-timeout-smoke.ts
//
// 1. One connection holds `lock table "Tenant" in access exclusive mode`.
// 2. applyMigration (the exported runner function) runs a temporary file that alters "Tenant": it
//    must time out, retry 3 times and fail with 55P03, leaving one FAILED ledger row and no column.
// 3. With the lock released, the same file applies and the ledger says APPLIED.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const require = createRequire(import.meta.url);
type QueryClient = { query: (sql: string, args?: unknown[]) => Promise<unknown> };
const runner = require("./db-migrate-local.js") as {
  applyMigration: (client: QueryClient, file: string, options?: { lockTimeoutMs?: number; retries?: number; sleep?: (ms: number) => Promise<void> }) => Promise<void>;
};
const { ensureMigrationTable } = require("./db-utils.js") as { ensureMigrationTable: (client: QueryClient) => Promise<void> };

function adminUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  url.pathname = "/postgres";
  return url;
}

async function main() {
  const admin = new Client({ connectionString: adminUrl().toString() });
  const database = `phaseb_lock_${randomBytes(6).toString("hex")}`;
  const folder = mkdtempSync(join(tmpdir(), "phaseb-lock-"));
  let created = false;
  let holder: Client | undefined;
  let runnerClient: Client | undefined;
  try {
    await admin.connect();
    const role = await admin.query("select rolsuper from pg_roles where rolname = current_user");
    if (!role.rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser that can create and drop the test database.");
    await admin.query(`create database "${database}"`); // generated hex name, never input
    created = true;
    const url = adminUrl();
    url.pathname = `/${database}`;
    holder = new Client({ connectionString: url.toString() });
    runnerClient = new Client({ connectionString: url.toString() });
    await holder.connect();
    await runnerClient.connect();
    await holder.query('create table "Tenant" (id text primary key)');
    await ensureMigrationTable(runnerClient);

    const file = join(folder, "9999_phase_b_lock_probe.sql"); // OS temp folder, never migrations/
    writeFileSync(file, 'alter table "Tenant" add column if not exists "phaseBProbe" text;\n');

    await holder.query("begin");
    await holder.query('lock table "Tenant" in access exclusive mode');
    const waits: number[] = [];
    const started = Date.now();
    await assert.rejects(
      runner.applyMigration(runnerClient, file, { lockTimeoutMs: 300, sleep: async (ms) => { waits.push(ms); } }),
      (error: unknown) => (error as { code?: string }).code === "55P03",
    );
    assert.deepEqual(waits, [2000, 4000, 8000], "three retries with 2/4/8 s back-off");
    assert.ok(Date.now() - started >= 4 * 300, "each of the 4 attempts waited for the lock timeout");
    const failed = await runnerClient.query('select status, error from "SchemaMigration" where id = $1', ["9999_phase_b_lock_probe.sql"]);
    assert.equal(failed.rows[0]?.status, "FAILED");
    assert.match(String(failed.rows[0]?.error), /lock timeout/);
    // The runner's own transaction was rolled back; nothing is left half-open on its connection.
    assert.equal((await runnerClient.query("select count(*)::int as n from pg_locks where pid = pg_backend_pid() and locktype = 'relation' and relation = '\"Tenant\"'::regclass")).rows[0].n, 0);
    await holder.query("rollback");

    const column = `select count(*)::int as n from information_schema.columns where table_name = 'Tenant' and column_name = 'phaseBProbe'`;
    assert.equal((await runnerClient.query(column)).rows[0].n, 0, "the probe column must not exist after the failed attempts");
    await runner.applyMigration(runnerClient, file, { lockTimeoutMs: 300, sleep: async () => { throw new Error("must not retry without a lock"); } });
    assert.equal((await runnerClient.query(column)).rows[0].n, 1);
    const applied = await runnerClient.query('select status, error from "SchemaMigration" where id = $1', ["9999_phase_b_lock_probe.sql"]);
    assert.equal(applied.rows[0]?.status, "APPLIED");
    assert.equal(applied.rows[0]?.error, null);
    // The default is 5 s and is local to the migration's transaction: the session keeps its own setting.
    assert.equal((await runnerClient.query("show lock_timeout")).rows[0].lock_timeout, "0");
    await runnerClient.query('alter table "Tenant" drop column "phaseBProbe"');
    console.log("PASS: migration lock timeout: 4 attempts (2/4/8 s back-off) then 55P03 with one FAILED row; applies once the lock is free; lock_timeout stays transaction-local.");
  } finally {
    await holder?.end().catch(() => undefined);
    await runnerClient?.end().catch(() => undefined);
    if (created) await admin.query(`drop database "${database}" with (force)`);
    await admin.end();
    rmSync(folder, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
