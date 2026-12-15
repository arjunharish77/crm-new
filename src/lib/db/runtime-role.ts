import type { PoolClient } from "pg";

// A configured URL is not proof that the role is restricted. Check the effective role on
// each scoped transaction, including inherited ownership and callable public-schema definers,
// before application work. Qualify catalogs/functions so temporary objects cannot spoof it.
//
// WP-3P F6 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): deliberately NOT cached (B06).
// PostgreSQL applies GRANT / REVOKE / ALTER ROLE / ALTER ... OWNER / CREATE FUNCTION to sessions that
// are already open, so a result cached on a pooled connection (or per process) would keep running
// tenant work after the login became privileged, until that connection happened to be replaced; a
// named prepared statement could be replaced by injected SQL on the same connection. Rewrites of this
// query (one membership set, owner dependencies from pg_shdepend) measured no faster per call with
// node-pg's unnamed statements (planning dominates), so the query is unchanged; the transaction sets
// its three settings in one round trip instead (transaction.ts).
export const RUNTIME_ROLE_CHECK_SQL = `select r.rolsuper as superuser, r.rolbypassrls as bypass,
            r.rolcreaterole as "createRole", r.rolcreatedb as "createDatabase",
            exists (
              select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'public' and c.relkind in ('r', 'p')
                and pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
            ) as "ownsTables",
            exists (
              select 1 from pg_catalog.pg_namespace n where n.nspname = 'public'
                and pg_catalog.pg_has_role(current_user, n.nspowner, 'MEMBER')
            ) as "ownsSchema",
            exists (
              select 1 from pg_catalog.pg_roles privileged
              where (privileged.rolsuper or privileged.rolbypassrls or privileged.rolcreaterole or privileged.rolcreatedb)
                and pg_catalog.pg_has_role(current_user, privileged.oid, 'MEMBER')
            ) as "privilegedMembership",
            exists (
              select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.prosecdef
                and pg_catalog.has_function_privilege(current_user, p.oid, 'EXECUTE')
            ) as "callableDefiner"
       from pg_catalog.pg_roles r where r.rolname = current_user`;

export async function assertRestrictedRuntimeRole(client: Pick<PoolClient, "query">) {
  const result = await client.query<{
    superuser: boolean; bypass: boolean; createRole: boolean; createDatabase: boolean;
    ownsTables: boolean; ownsSchema: boolean; privilegedMembership: boolean; callableDefiner: boolean;
  }>(RUNTIME_ROLE_CHECK_SQL);
  const role = result.rows[0];
  if (!role || [role.superuser, role.bypass, role.createRole, role.createDatabase, role.ownsTables, role.ownsSchema, role.privilegedMembership, role.callableDefiner].some(value => value !== false)) {
    throw new Error("TENANT_RUNTIME_ROLE_UNSAFE");
  }
}
