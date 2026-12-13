/**
 * Local-only check that migrations 0162/0163 are applied.
 * Run: npx tsx scripts/activity-history-schema-smoke.ts
 */
import { createRequire } from "module";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const columns = await pool.query(
    `select table_name, column_name, data_type from information_schema.columns
      where table_schema = 'public' and ((table_name = 'Activity' and column_name in ('createdSource', 'updatedBy', 'updatedSource'))
         or (table_name = 'Note' and column_name in ('updatedBy', 'updatedSource')))`,
  );
  const found = new Map(columns.rows.map((row: any) => [`${row.table_name}.${row.column_name}`, row.data_type]));
  for (const [key, type] of [["Activity.createdSource", "jsonb"], ["Activity.updatedBy", "text"], ["Activity.updatedSource", "jsonb"], ["Note.updatedBy", "text"], ["Note.updatedSource", "jsonb"]]) {
    assert.equal(found.get(key), type, `${key} should be ${type}`);
  }
  const indexes = await pool.query(`select indexname from pg_indexes where schemaname = 'public' and tablename = 'AuditLog'`);
  const names = new Set(indexes.rows.map((row: any) => row.indexname));
  for (const name of ["AuditLog_entity_history_idx", "AuditLog_activity_tombstone_lead_idx", "AuditLog_activity_tombstone_opportunity_idx", "AuditLog_note_tombstone_idx"]) {
    assert.ok(names.has(name), `missing index ${name}`);
  }
  const fk = await pool.query(
    `select conname from pg_constraint where conrelid = '"Activity"'::regclass and contype = 'f' and pg_get_constraintdef(oid) like '%("updatedBy")%REFERENCES "User"(id) ON DELETE SET NULL%'`,
  );
  assert.equal(fk.rowCount, 1, "Activity.updatedBy must reference User with on delete set null");
  console.log("activity-history schema smoke: 10 checks passed");
  await pool.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
