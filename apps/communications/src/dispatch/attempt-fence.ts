import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { CheckResult } from "../db";
import type { Logger } from "../log";

// Review M-3 (migration 0183): the database claim fence on comm.attempt. The service relies on it as
// the last guard before a provider call, so the sender proves it is present and works before it
// dispatches anything, keeps re-checking it, and stops claiming when it is gone (fail closed).
//
// The check runs as comm_service and reads only the system catalogs (readable by every role; no right
// in schema public is needed or used):
//   - trigger comm_claim_fence on comm.attempt, BEFORE INSERT FOR EACH ROW, ENABLE ALWAYS, not internal;
//   - its function is comm.attempt_claim_fence(), SECURITY DEFINER, search_path pg_catalog, pg_temp,
//     EXECUTE not granted to PUBLIC;
//   - the function's owner can read both message tables past row security (superuser, BYPASSRLS, or
//     the table owner with row security not forced) and holds SELECT/UPDATE (FOR SHARE) on them,
//     so the fence cannot silently refuse every attempt;
// and, every `probeIntervalMs` (and at start), a functional probe: inside a transaction that is always
// rolled back, an attempt for a message id that cannot exist must be refused with COMM_ATTEMPT_FENCE.

/** SQLSTATE and message prefix raised by comm.attempt_claim_fence() (0183). */
export const ATTEMPT_FENCE_SQLSTATE = "P0001";
export const ATTEMPT_FENCE_MESSAGE_PREFIX = "COMM_ATTEMPT_FENCE";

/** True when a pg error is the 0183 claim fence refusing an attempt insert. */
export function isAttemptFenceError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === ATTEMPT_FENCE_SQLSTATE && typeof e.message === "string" && e.message.startsWith(ATTEMPT_FENCE_MESSAGE_PREFIX);
}

export const ATTEMPT_FENCE_CATALOG_SQL = `
select g.tgenabled = 'A' as "enabledAlways",
       (g.tgtype::int & 7) = 7 as "beforeInsertRow",
       fn.nspname = 'comm' and p.proname = 'attempt_claim_fence' as "expectedFunction",
       p.prosecdef as definer,
       coalesce(p.proconfig, '{}'::text[]) = array['search_path=pg_catalog, pg_temp']::text[] as "fixedSearchPath",
       not pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') as "publicRevoked",
       (select count(*) = 2
               and coalesce(bool_and((o.rolsuper or o.rolbypassrls
                                      or (pg_catalog.pg_has_role(p.proowner, t.relowner, 'USAGE') and not t.relforcerowsecurity))
                                     and pg_catalog.has_schema_privilege(p.proowner, tn.oid, 'USAGE')
                                     and pg_catalog.has_table_privilege(p.proowner, t.oid, 'SELECT')
                                     and pg_catalog.has_table_privilege(p.proowner, t.oid, 'UPDATE')), false)
          from pg_catalog.pg_class t join pg_catalog.pg_namespace tn on tn.oid = t.relnamespace
         where tn.nspname = 'public' and t.relname in ('PlatformMessageIntent', 'CommunicationOutbox') and t.relkind in ('r', 'p')) as "ownerReads"
  from pg_catalog.pg_trigger g
  join pg_catalog.pg_class c on c.oid = g.tgrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  join pg_catalog.pg_proc p on p.oid = g.tgfoid
  join pg_catalog.pg_namespace fn on fn.oid = p.pronamespace
  join pg_catalog.pg_roles o on o.oid = p.proowner
 where n.nspname = 'comm' and c.relname = 'attempt' and g.tgname = 'comm_claim_fence' and not g.tgisinternal`;

type CatalogRow = {
  enabledAlways: boolean;
  beforeInsertRow: boolean;
  expectedFunction: boolean;
  definer: boolean;
  fixedSearchPath: boolean;
  publicRevoked: boolean;
  ownerReads: boolean;
};

const CATALOG_CODES: Array<[keyof CatalogRow, string]> = [
  ["expectedFunction", "ATTEMPT_FENCE_WRONG_FUNCTION"],
  ["beforeInsertRow", "ATTEMPT_FENCE_WRONG_TIMING"],
  ["enabledAlways", "ATTEMPT_FENCE_NOT_ENABLED_ALWAYS"],
  ["definer", "ATTEMPT_FENCE_NOT_DEFINER"],
  ["fixedSearchPath", "ATTEMPT_FENCE_SEARCH_PATH"],
  ["publicRevoked", "ATTEMPT_FENCE_PUBLIC_EXECUTE"],
  ["ownerReads", "ATTEMPT_FENCE_OWNER_CANNOT_READ"],
];

/** The catalog half of the check (exported for tests). */
export async function checkAttemptFenceCatalog(pool: Pick<Pool, "query">): Promise<CheckResult> {
  const result = await pool.query<CatalogRow>(ATTEMPT_FENCE_CATALOG_SQL);
  if (result.rows.length !== 1) return { ok: false, code: "ATTEMPT_FENCE_MISSING" };
  const row = result.rows[0];
  for (const [key, code] of CATALOG_CODES) if (row[key] !== true) return { ok: false, code };
  return { ok: true };
}

/**
 * The functional half: an attempt for a message id that cannot exist must be refused by the fence.
 * Always rolled back, so no row is ever written (with the fence missing, the FK refuses it instead,
 * which is reported as ATTEMPT_FENCE_NOT_ENFORCED).
 */
export async function probeAttemptFence(pool: Pick<Pool, "connect">): Promise<CheckResult> {
  const client = await pool.connect();
  let outcome: CheckResult = { ok: false, code: "ATTEMPT_FENCE_NOT_ENFORCED" };
  try {
    await client.query("begin");
    await client.query("set local statement_timeout = '2s'");
    const id = randomBytes(18).toString("base64url");
    try {
      await client.query(
        `insert into comm.attempt (id, scope, "platformIntentId", "claimId", "claimGeneration", "attemptNumber", provider, "providerAccount", "providerRegion", "correlationId", "startedAt")
         values ($1, 'PLATFORM', $2, $3, 1, 1, 'SES', 'fence-probe', 'fence-probe', $4, clock_timestamp())`,
        [id, `fence-probe:${id}`, randomBytes(18).toString("base64url"), `fence.probe.${id}`],
      );
    } catch (error) {
      if (isAttemptFenceError(error)) outcome = { ok: true };
    }
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }
  return outcome;
}

export type AttemptFenceMonitor = Readonly<{
  /** Runs the catalog check (and the functional probe when due); updates healthy(). */
  check(): Promise<CheckResult>;
  /** Result of the last check: false until a check passed, and after any failed one. */
  healthy(): boolean;
}>;

export function createAttemptFenceMonitor(options: {
  pool: Pick<Pool, "query" | "connect">;
  log: Logger;
  /** Functional probe at most this often while healthy (default 5 min; the catalog check runs every time). */
  probeIntervalMs?: number;
  now?: () => number;
}): AttemptFenceMonitor {
  const now = options.now ?? (() => Date.now());
  const probeEvery = options.probeIntervalMs ?? 5 * 60_000;
  let isHealthy = false;
  let lastCode: string | null = null;
  let lastProbeAt = Number.NEGATIVE_INFINITY;
  let lastErrorLogAt = Number.NEGATIVE_INFINITY;
  let running: Promise<CheckResult> | null = null;

  const evaluate = async (): Promise<CheckResult> => {
    let result: CheckResult;
    try {
      result = await checkAttemptFenceCatalog(options.pool);
      if (result.ok && (!isHealthy || now() - lastProbeAt >= probeEvery)) {
        result = await probeAttemptFence(options.pool);
        if (result.ok) lastProbeAt = now();
      }
    } catch {
      result = { ok: false, code: "ATTEMPT_FENCE_CHECK_FAILED" };
    }
    if (result.ok) {
      if (!isHealthy && lastCode) options.log.info("attempt_fence_restored", { previous: lastCode });
      isHealthy = true;
      lastCode = null;
    } else {
      // Loud: on every change, and at least once a minute while it stays broken (readiness may poll
      // more often than that).
      if (isHealthy || result.code !== lastCode || now() - lastErrorLogAt >= 60_000) {
        options.log.error("attempt_fence_unavailable", { code: result.code, note: "no claim is taken and nothing is sent until the comm.attempt claim fence (migration 0183) is present and working" });
        lastErrorLogAt = now();
      }
      isHealthy = false;
      lastCode = result.code;
    }
    return result;
  };

  return Object.freeze({
    check() {
      running ??= evaluate().finally(() => {
        running = null;
      });
      return running;
    },
    healthy: () => isHealthy,
  });
}
