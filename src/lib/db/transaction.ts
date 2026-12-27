import type { PoolClient } from "pg";
import type { AppUserContext } from "@/lib/db/context";
import { getPool, getRuntimePool } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { assertRestrictedRuntimeRole } from "@/lib/db/runtime-role";

export type TransactionClient = Pick<PoolClient, "query">;

/** The restricted transaction's context: tenant, user, role (transaction-local; empty clears). */
export const RESTRICTED_CONTEXT_SQL = "select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.role_id', $3, true)";

async function setOptionalConfig(client: PoolClient, key: string, value: string | null | undefined) {
  if (value === undefined || value === null || value === "") return;
  await client.query("select set_config($1, $2, true)", [key, value]);
}

export async function withTransaction<T>(
  userContext: AppUserContext | null,
  fn: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return runTransaction(userContext, fn, process.env.ENFORCE_TENANT_RLS === "true");
}

/** Explicit restricted execution for tenant jobs, even before the global RLS rollout. */
export async function withRestrictedTenantTransaction<T>(
  userContext: AppUserContext & { tenantId: string },
  fn: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  if (!userContext.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  return runTransaction(userContext, fn, true);
}

async function runTransaction<T>(userContext: AppUserContext | null, fn: (tx: TransactionClient) => Promise<T>, restricted: boolean): Promise<T> {
  if (restricted && !process.env.TENANT_DATABASE_URL) throw new Error("TENANT_DATABASE_URL_REQUIRED");
  const client = await (restricted ? getRuntimePool() : getPool()).connect();
  let broken = false;
  try {
    await client.query("begin");
    if (restricted) {
      await assertRestrictedRuntimeRole(client);
      // Empty values override any stale session-level settings on a reused connection. All
      // values are transaction-local, so commit/rollback cannot lend one tenant to another.
      // One round trip for the three (WP-3P F6).
      await client.query(RESTRICTED_CONTEXT_SQL, [userContext?.tenantId ?? "", userContext?.id ?? "", userContext?.roleId ?? ""]);
    } else {
      await setOptionalConfig(client, "app.user_id", userContext?.id);
      await setOptionalConfig(client, "app.tenant_id", userContext?.tenantId);
      await setOptionalConfig(client, "app.role_id", userContext?.roleId);
    }
    const result = await fn(client);
    // COMMIT on an aborted transaction answers ROLLBACK without an error; throw so callers never
    // report success for work that was thrown away.
    assertCommitted(await client.query("commit"));
    return result;
  } catch (error) {
    // The caller gets the first error, also when the connection is gone and can't roll back; such a
    // connection isn't used again (closing it rolls back).
    try { await client.query("rollback"); } catch { broken = true; }
    throw error;
  } finally {
    client.release(broken);
  }
}

export async function withAdvisoryLock<T>(
  tx: TransactionClient,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  const [{ locked }] = (await tx.query<{ locked: boolean }>("select pg_try_advisory_xact_lock(hashtext($1)) as locked", [
    lockKey,
  ])).rows;
  if (!locked) return null;
  return fn();
}
