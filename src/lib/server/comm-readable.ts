// Review P2-P3 I-4: "can this CRM login read these `comm` tables?" without ever raising.
//
// `to_regclass('comm.x')` raises "permission denied for schema comm" when the login has no USAGE on an
// existing schema (LookupExplicitNamespace checks the ACL even with missing_ok), and
// `has_table_privilege` raises the same way. SQL does not promise short-circuit AND either, so the
// probe is a CASE that checks, in this order: the schema exists (pg_namespace), the login has USAGE
// on it, only then each table exists (to_regclass), and only then SELECT on each. A missing grant
// answers false (the caller degrades: reputation rates on accepted volume only, reconciliation skips
// the attempt comparison) instead of taking the whole job down.
import type { Queryable } from "@/lib/db/query";

const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

/** The probe's SQL for `comm.<table>` names (validated identifiers only; never caller text). */
export function commReadableProbeSql(tables: readonly string[]): string {
  if (!tables.length) throw new Error("COMM_PROBE_TABLES_REQUIRED");
  for (const table of tables) if (!TABLE.test(table)) throw new Error("COMM_PROBE_TABLE_INVALID");
  const exists = tables.map(table => `to_regclass('comm.${table}') is null`).join(" or ");
  const select = tables.map(table => `has_table_privilege(current_user, 'comm.${table}', 'SELECT')`).join(" and ");
  return `select case
            when not exists (select 1 from pg_namespace where nspname = 'comm') then false
            when not has_schema_privilege(current_user, 'comm', 'USAGE') then false
            when ${exists} then false
            else ${select}
          end as ok`;
}

export async function commTablesReadable(client: Queryable, tables: readonly string[]): Promise<boolean> {
  return (await client.query<{ ok: boolean }>(commReadableProbeSql(tables))).rows[0]?.ok === true;
}
