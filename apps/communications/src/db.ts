import { Pool } from "pg";
import type { Logger } from "./log";

// One small pg pool per container, logging in as comm_service (G2 §3). The role sees only schema
// `comm` (WP-2 migration); WP-1 only proves connectivity. Pool size is capped at
// COMM_DB_POOL_CEILING (5) until group 4 measures the budget.

export type CheckResult = Readonly<{ ok: true } | { ok: false; code: string }>;

export function createCommPool(options: { connectionString: string; max: number; applicationName: string; log: Logger }): Pool {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max,
    application_name: options.applicationName,
    statement_timeout: 10_000,
    query_timeout: 12_000,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // An idle client error must not crash the process; readiness reports the database state.
  pool.on("error", error => options.log.warn("db_idle_client_error", { code: (error as NodeJS.ErrnoException).code ?? "UNKNOWN" }));
  return pool;
}

/**
 * Readiness: the database answers, and (when `requiredRole` is set, i.e. in production) the
 * session runs as that role, so a misconfigured URL with the CRM's own login fails closed.
 */
export async function checkDatabase(pool: Pick<Pool, "query">, requiredRole: string | null): Promise<CheckResult> {
  try {
    const result = await pool.query<{ current_user: string }>("select current_user");
    if (requiredRole && result.rows[0]?.current_user !== requiredRole) return { ok: false, code: "DB_WRONG_ROLE" };
    return { ok: true };
  } catch {
    return { ok: false, code: "DB_UNREACHABLE" };
  }
}
