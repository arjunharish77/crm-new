import { Pool, type PoolClient, type QueryResultRow } from "pg";

type GlobalWithPgPool = typeof globalThis & {
  __crmPgPool?: Pool;
  __crmRealtimePgPool?: Pool;
  __crmTenantPgPool?: Pool;
  __crmCountingPgPool?: Pool;
};

function getDatabaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Missing env var: DATABASE_URL");
  return url;
}

// WP07 (F04): the restricted, non-owner, non-bypassrls runtime role's connection string. Falls
// back to DATABASE_URL (today's "crm_app", which owns the schema and has bypassrls) when unset,
// so an environment that hasn't provisioned the new role (see scripts/db-setup-tenant-role-local.js)
// gets byte-identical behavior to before this change -- this is what keeps the whole mechanism
// opt-in/staging-only with no production credential change bundled in.
function getTenantDatabaseUrl() {
  return process.env.TENANT_DATABASE_URL || getDatabaseUrl();
}

function shouldUseSsl() {
  return process.env.DATABASE_SSL === "true";
}

// DB-11 (January 2027 audit): when PostgreSQL closes a connection (a restart, an administrator), `pg` reports it as
// an `error` event. With nobody listening Node ends the process: the worker stopped and its running jobs were cut.
// The pool has already removed the dead connection, so the event is only logged and reported. A restart closes every
// connection at once: the first one in a minute is reported, the others are counted and logged in one line.
// Only the error's code is written, never its text or the connection string.
const CLOSED_CONNECTION_REPORT_MS = 60_000;

function withErrorListeners(pool: Pool, name: string) {
  let more: number | null = null;
  const log = (fields: Record<string, unknown>) =>
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "db.connection_closed", pool: name, ...fields }));
  pool.on("error", (error) => {
    if (more !== null) {
      more += 1;
      return;
    }
    more = 0;
    setTimeout(() => {
      if (more) log({ more });
      more = null;
    }, CLOSED_CONNECTION_REPORT_MS).unref();
    const code = (error as { code?: string })?.code ?? "unknown";
    log({ code });
    // Loaded only when needed: this file is part of every script, and the error reporter is large.
    import("@/lib/server/error-reporting")
      .then(({ reportWarning }) => reportWarning("The database closed a connection", "db-connection-closed", { pool: name, code }))
      .catch(() => undefined);
  });
  // The pool listens to a connection only while it is idle. One that a job or request holds between two queries
  // needs its own listener; whoever holds it gets the error from the next query.
  pool.on("connect", (client) => void client.on("error", () => undefined));
  return pool;
}

function createPool() {
  return withErrorListeners(new Pool({
    connectionString: getDatabaseUrl(),
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS || 10000),
    statement_timeout: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS || 30000),
    ssl: shouldUseSsl() ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
  }), "main");
}

function createTenantPool() {
  return withErrorListeners(new Pool({
    connectionString: getTenantDatabaseUrl(),
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS || 10000),
    statement_timeout: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS || 30000),
    ssl: shouldUseSsl() ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
  }), "restricted login");
}

function createRealtimePool() {
  return withErrorListeners(new Pool({
    connectionString: getDatabaseUrl(),
    max: Number(process.env.DATABASE_REALTIME_POOL_MAX || 3),
    idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS || 10000),
    statement_timeout: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS || 30000),
    ssl: shouldUseSsl() ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
  }), "live notifications");
}

// One connection, made when it is first needed, for a count that has to be committed while the caller's own transaction
// stays open (lib/server/entry-hold.ts). Out of the main pool it could wait for a connection that only the callers
// waiting beside it could give back.
function createCountingPool() {
  return withErrorListeners(new Pool({
    connectionString: getDatabaseUrl(),
    max: 1,
    idleTimeoutMillis: Number(process.env.DATABASE_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DATABASE_CONNECTION_TIMEOUT_MS || 10000),
    statement_timeout: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS || 30000),
    ssl: shouldUseSsl() ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined,
  }), "counting");
}

export function getCountingPool() {
  const globalForPool = globalThis as GlobalWithPgPool;
  return (globalForPool.__crmCountingPgPool ??= createCountingPool());
}

export function getPool() {
  const globalForPool = globalThis as GlobalWithPgPool;
  if (process.env.NODE_ENV === "production") return globalForPool.__crmPgPool ?? (globalForPool.__crmPgPool = createPool());
  if (!globalForPool.__crmPgPool) globalForPool.__crmPgPool = createPool();
  return globalForPool.__crmPgPool;
}

export function getRealtimePool() {
  const globalForPool = globalThis as GlobalWithPgPool;
  if (!globalForPool.__crmRealtimePgPool) globalForPool.__crmRealtimePgPool = createRealtimePool();
  return globalForPool.__crmRealtimePgPool;
}

// WP07 (F04): the pool query()/queryOne()/execute() use when ENFORCE_TENANT_RLS is on. Separate
// pool object (even though it may share the same connection string as getPool() today) so its
// lifecycle/sizing can be tuned independently once a genuinely separate role is provisioned.
export function getRuntimePool() {
  const globalForPool = globalThis as GlobalWithPgPool;
  if (process.env.NODE_ENV === "production") {
    return globalForPool.__crmTenantPgPool ?? (globalForPool.__crmTenantPgPool = createTenantPool());
  }
  if (!globalForPool.__crmTenantPgPool) globalForPool.__crmTenantPgPool = createTenantPool();
  return globalForPool.__crmTenantPgPool;
}

export type DbClient = Pick<PoolClient, "query" | "release">;

export async function withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

export async function closePool() {
  const globalForPool = globalThis as GlobalWithPgPool;
  if (globalForPool.__crmPgPool) {
    await globalForPool.__crmPgPool.end();
    globalForPool.__crmPgPool = undefined;
  }
  if (globalForPool.__crmRealtimePgPool) {
    await globalForPool.__crmRealtimePgPool.end();
    globalForPool.__crmRealtimePgPool = undefined;
  }
  if (globalForPool.__crmTenantPgPool) {
    await globalForPool.__crmTenantPgPool.end();
    globalForPool.__crmTenantPgPool = undefined;
  }
  if (globalForPool.__crmCountingPgPool) {
    await globalForPool.__crmCountingPgPool.end();
    globalForPool.__crmCountingPgPool = undefined;
  }
}

export type { QueryResultRow };
