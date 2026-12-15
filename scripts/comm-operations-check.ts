// Communications P1 WP-5: opt-in native check of the CRM operations (claim, eligibility, payload,
// outcome, expiry, reconcile) on a generated database, in both runtime modes. Same isolation rules
// as scripts/communications-p0-isolation-check.ts: loopback PostgreSQL only, a superuser admin URL,
// a generated database and generated roles that are dropped afterwards, never the configured CRM
// database, never production, never a provider.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgres://...@127.0.0.1:<port>/postgres npx tsx scripts/comm-operations-check.ts --run
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Client } from "pg";

async function main() {
  if (!process.argv.includes("--run")) throw new Error("Use --run for the isolated local/CI database check.");
  if (process.env.NODE_ENV === "production") throw new Error("Run this check only in local development or CI.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("LOCAL_POSTGRES_ADMIN_URL (a loopback superuser URL of a disposable cluster) is required.");
  const adminUrl = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(adminUrl.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  adminUrl.pathname = "/postgres";
  const suffix = randomBytes(6).toString("hex");
  const database = `comm_p0_check_${suffix}`;
  const owner = `comm_p0_owner_${suffix}`;
  const runtime = `comm_p0_runtime_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const admin = new Client({ connectionString: adminUrl.toString() });
  let target: Client | undefined;
  const created = { database: false, owner: false, runtime: false };
  let closePools: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("A superuser admin URL is required.");
    // Generated hexadecimal identifiers and password only.
    await admin.query(`create role "${owner}" nologin nosuperuser nocreatedb nocreaterole nobypassrls`);
    created.owner = true;
    await admin.query(`create role "${runtime}" login nosuperuser nocreatedb nocreaterole nobypassrls password '${password}'`);
    created.runtime = true;
    await admin.query(`create database "${database}"`);
    created.database = true;
    const targetUrl = new URL(adminUrl);
    targetUrl.pathname = `/${database}`;
    const ownerUrl = new URL(targetUrl);
    ownerUrl.username = owner;
    const runtimeUrl = new URL(targetUrl);
    runtimeUrl.username = runtime;
    runtimeUrl.password = password;
    const migration = spawnSync(process.execPath, ["scripts/db-migrate-local.js"], {
      env: { ...process.env, DIRECT_DATABASE_URL: targetUrl.toString(), DATABASE_URL: ownerUrl.toString(), BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql" },
      encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    if (migration.status !== 0) throw new Error(`Isolated bootstrap failed: ${migration.error?.message ?? migration.stderr.slice(-2000)}`);
    process.env.DATABASE_URL = targetUrl.toString();
    process.env.DIRECT_DATABASE_URL = targetUrl.toString();
    process.env.TENANT_DATABASE_URL = runtimeUrl.toString();
    process.env.DATABASE_POOL_MAX = "6";
    process.env.REDIS_URL = "";
    if (!process.env.JWT_SECRET && !process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY) process.env.JWT_SECRET = randomBytes(32).toString("hex");
    target = new Client({ connectionString: targetUrl.toString() });
    await target.connect();
    // What the restricted tenant role needs for the (dark) tenant path; the platform path never uses it.
    await target.query(`grant connect on database "${database}" to "${runtime}"`);
    await target.query(`grant usage on schema public to "${runtime}"`);
    // P2 WP-J: the tenant path now reads the gate, sender, domain, configuration-set, consent and
    // credit tables and writes the ledger, so the runtime login gets the restricted-login model's
    // blanket DML (scripts/db-setup-tenant-role-local.js); row security narrows it to the workspace.
    // (`select ... for share` on Tenant needs UPDATE, as in the B10 worker check.)
    await target.query(`grant select, insert, update, delete on all tables in schema public to "${runtime}"`);
    await target.query(`grant usage, select, update on all sequences in schema public to "${runtime}"`);
    // Review P2-P3 I-1 / G-W1: NO comm reader grant for the restricted runtime login (the tenant path reads
    // comm.* on the CRM owner pool; here DATABASE_URL is the superuser admin).
    if ((await target.query(`select has_schema_privilege($1, 'comm', 'USAGE') as u`, [runtime])).rows[0].u) throw new Error("the runtime login must not have USAGE on schema comm");
    const { closePool } = await import("../src/lib/db/pool");
    closePools = closePool;
    const a = { id: randomUUID(), tenantId: randomUUID() };
    const b = { id: randomUUID(), tenantId: randomUUID() };
    for (const user of [a, b]) {
      await target.query('insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())', [user.tenantId, "WP-5 operations check"]);
      const roleId = randomUUID();
      await target.query('insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1,$2,\'Test admin\',\'{}\',now())', [roleId, user.tenantId]);
      await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1,$2,$3,$4,$5,$6,now())',
        [user.id, user.tenantId, `${user.id}@test.invalid`, "Test admin", "not-a-login-password", roleId]);
    }
    const { checkCommOperations } = await import("./lib/comm-operations-check");
    let total = 0;
    for (const mode of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      process.env.SECRET_WRITE_FORMAT = mode === "true" ? "v2" : "v1";
      total += await checkCommOperations({ target, runtimeRole: runtime, a, b, label: `ENFORCE_TENANT_RLS=${mode}` });
    }
    console.log(`PASS: comm operations check, ${total} scenarios across both runtime modes.`);
  } finally {
    await closePools?.();
    await target?.end();
    if (created.database) await admin.query(`drop database "${database}" with (force)`);
    if (created.runtime) await admin.query(`drop role "${runtime}"`);
    if (created.owner) await admin.query(`drop role "${owner}"`);
    await admin.end();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "COMM_OPERATIONS_CHECK_FAILED"); process.exitCode = 1; });
