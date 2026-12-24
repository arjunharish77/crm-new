// Communications P2 WP-A: migration 0179 and the gate service on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55531/postgres PSQL_PATH=... npx tsx scripts/comm-gates-smoke.ts
//
// 1. The chain below 0179 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0179 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED; a rerun skips 0179.
// 2. Schema: catalogue rows, no entitlement rows written, the stop singleton (can't be deleted or
//    truncated), the trigger function's hardening, the SELECT-only policy.
// 3. Row security with a generated restricted runtime login: the stop is readable with and without a
//    workspace, and not writable.
// 4. The CRM service, once with ENFORCE_TENANT_RLS=false (owner pool) and once with
//    ENFORCE_TENANT_RLS=true (restricted runtime pool): default off, missing row = off, feature
//    switch through the module path (audited), dependency and unbuilt refusals, inline trial expiry,
//    the claim-path gate, the tenant read, the emergency stop (saved membership, version check,
//    audited start/lift) blocking enqueue (SUPPRESSED, reason) and the legacy worker (held, then
//    claimed after the lift).
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0179_communication_gates.sql";
const hex = randomBytes(4).toString("hex");
const P = `wpa_${hex}`;
const COMM_KEYS = ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API", "COMMUNICATIONS_EMAIL_CAMPAIGNS", "COMMUNICATIONS_WHATSAPP"];

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  url.pathname = "/postgres";
  return url;
}
const urlFor = (user: string | null, password: string | null, database: string) => {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};

const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, runtime: `${P}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
let tree: string | undefined;

function buildTree(upgrade: boolean) {
  const dir = mkdtempSync(join(tmpdir(), `comm-wpa-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // The upgrade tree carries every migration from 0179 to the latest (final gate 2026-12-15, as in
    // comm-domain-registry-smoke.ts): the service code under test reads later tables (e.g. 0195's
    // TenantEmailRouting), so a 0179-only world fails for reasons that are not 0179's.
    if (file.endsWith(".sql") && (upgrade ? true : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

/** The migration target is asserted before every run: loopback, the admin URL's port, the generated database. */
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "migration target must be loopback");
  assert.equal(parsed.port, admin.port, "migration target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "migration target must be the generated database");
}

function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  const databaseUrl = urlFor(names.app, appPassword, names.db);
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardened() {
  const result = psqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")) };
}
async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function rejectsWith(promise: Promise<unknown>, pattern: RegExp, label: string) {
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error)), label);
}

async function schemaChecks(db: Client) {
  const modules = (await db.query(`select key, category, "isCore" from "PlatformModule" where key like 'COMMUNICATIONS_%' order by key`)).rows;
  assert.deepEqual(modules.map(r => r.key), [...COMM_KEYS].sort());
  assert.ok(modules.every(r => r.category === "COMMUNICATIONS" && r.isCore === false));
  assert.equal((await db.query(`select count(*)::int as n from "TenantModuleEntitlement" where "moduleKey" like 'COMMUNICATIONS_%'`)).rows[0].n, 0, "no entitlement row is written: missing = off in code");
  const stop = (await db.query(`select id, active, version from "CommunicationEmergencyStop"`)).rows;
  assert.deepEqual(stop, [{ id: "singleton", active: false, version: 0 }]);
  await rejectsWith(db.query(`delete from "CommunicationEmergencyStop"`), /COMM_EMERGENCY_STOP_ROW_REQUIRED/, "the singleton can't be deleted");
  await rejectsWith(db.query(`truncate "CommunicationEmergencyStop"`), /COMM_EMERGENCY_STOP_ROW_REQUIRED/, "or truncated");
  await rejectsWith(db.query(`insert into "CommunicationEmergencyStop" (id) values ('second')`), /check constraint/, "only one row");
  await rejectsWith(db.query(`update "CommunicationEmergencyStop" set active = true`), /active_has_start/, "an active stop needs who, when and why");
  const fn = (await db.query(`select prosecdef, array_to_string(proconfig, ',') as config, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname = 'comm_emergency_stop_keep_row'`)).rows[0];
  assert.deepEqual({ definer: fn.prosecdef, pub: fn.public_exec }, { definer: false, pub: false });
  assert.match(fn.config ?? "", /search_path=/);
  const policies = (await db.query(`select polname, polcmd from pg_policy where polrelid = '"CommunicationEmergencyStop"'::regclass`)).rows;
  assert.deepEqual(policies, [{ polname: "comm_emergency_stop_read", polcmd: "r" }], "SELECT-only policy");
  assert.equal((await db.query(`select relrowsecurity from pg_class where relname = 'CommunicationEmergencyStop'`)).rows[0].relrowsecurity, true);
}

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  // As scripts/db-setup-tenant-role-local.js: DML on every table, RLS decides.
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

async function rlsChecks() {
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    await rt.query("begin");
    assert.deepEqual((await rt.query(`select active from "CommunicationEmergencyStop"`)).rows, [{ active: false }], "readable with no workspace (worker discovery)");
    await rt.query(`select set_config('app.tenant_id', 'any-tenant', true)`);
    assert.deepEqual((await rt.query(`select active from "CommunicationEmergencyStop"`)).rows, [{ active: false }], "readable in a workspace transaction");
    assert.equal((await rt.query(`update "CommunicationEmergencyStop" set active = false, version = version + 1`)).rowCount, 0, "the restricted login can't change the stop");
    await rt.query("savepoint s");
    await rejectsWith(rt.query(`insert into "CommunicationEmergencyStop" (id) values ('singleton')`), /row-level security|duplicate key/, "or insert one");
    await rt.query("rollback to savepoint s");
    await rt.query("rollback");
  });
}

type Ids = { tenant: string; other: string; user: string; viewer: string; role: string; viewerRole: string; platform: string; notPlatform: string };

async function seed(db: Client, tag: string): Promise<Ids> {
  const ids: Ids = { tenant: `${P}_${tag}_t`, other: `${P}_${tag}_o`, user: randomUUID(), viewer: randomUUID(), role: randomUUID(), viewerRole: randomUUID(), platform: randomUUID(), notPlatform: randomUUID() };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $3, 'ACTIVE', now()), ($2, $4, 'ACTIVE', now())`, [ids.tenant, ids.other, `${tag} A`, `${tag} B`]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()), ($3, $2, 'Viewer', '{"modules":{"leads":"read","opportunities":"read"}}', now())`, [ids.role, ids.tenant, ids.viewerRole]);
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  for (const [id, tenant, role] of [[ids.user, ids.tenant, ids.role], [ids.viewer, ids.tenant, ids.viewerRole], [ids.platform, null, platformRole], [ids.notPlatform, null, platformRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), ids.platform]);
  return ids;
}

async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const ids = await seed(db, mode === "owner" ? "own" : "rls");
  const gates = await import("../src/lib/server/comm-gates");
  const entitlements = await import("../src/lib/server/module-entitlements");
  const comms = await import("../src/lib/server/communications");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const asTenant = <T>(userId: string, roleId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId: ids.tenant, userId, roleId, requestId: null }, work);
  const claimGate = (entry: "INDIVIDUAL" | "BULK") => withTransaction({ id: "", tenantId: ids.tenant, roleId: null }, tx => gates.checkTenantCommunicationGate(tx, ids.tenant, entry));
  const admin = { id: ids.platform, tenantId: null, isPlatformAdmin: true };
  const tenantAdmin = { id: ids.user, tenantId: ids.tenant, isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } } };
  const viewer = { id: ids.viewer, tenantId: ids.tenant, isTenantAdmin: false, role: { permissions: { modules: { leads: "read", opportunities: "read" } } } };

  // The mode is real: scoped transactions run as the runtime login only when RLS is enforced.
  const who = await withTransaction({ id: ids.user, tenantId: ids.tenant, roleId: ids.role }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);

  // Default off: no row anywhere.
  assert.equal(await asTenant(ids.user, ids.role, () => entitlements.isModuleEnabledForTenant(ids.tenant, "COMMUNICATIONS_EMAIL")), false, `${mode}: missing row = off`);
  assert.equal(await asTenant(ids.user, ids.role, () => entitlements.isModuleEnabledForTenant(ids.tenant, "MARKETING")), true, `${mode}: other modules keep missing = on`);
  assert.deepEqual(await claimGate("INDIVIDUAL"), { ok: false, code: "FEATURE_DISABLED", feature: "COMMUNICATIONS_EMAIL", contractCode: "FEATURE_DISABLED", action: "CANCELLED" });
  const read = await asTenant(ids.user, ids.role, () => gates.getCommunicationEntitlementsForTenant(tenantAdmin));
  assert.equal(read.paused, false);
  assert.ok(read.features.every(f => f.state === "OFF" || f.state === "UNAVAILABLE"), `${mode}: every feature off by default`);

  // Switch on through the module path: audited with the reason.
  await rejectsWith(gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL_BULK", status: "ENABLED", reason: "pilot customer" }), /MODULE_DEPENDENCY/, "bulk needs the parent");
  await gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL", status: "ENABLED", reason: "pilot customer" });
  assert.deepEqual(await claimGate("INDIVIDUAL"), { ok: true });
  assert.deepEqual(await claimGate("BULK"), { ok: false, code: "FEATURE_DISABLED", feature: "COMMUNICATIONS_EMAIL_BULK", contractCode: "FEATURE_DISABLED", action: "CANCELLED" });
  await gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL_BULK", status: "ENABLED", reason: "pilot customer" });
  assert.deepEqual(await claimGate("BULK"), { ok: true });
  await rejectsWith(gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL", status: "DISABLED", reason: "pilot ended" }), /MODULE_DEPENDENCY/, "can't switch the parent off under an enabled child");
  // COMMUNICATIONS_EMAIL_CAMPAIGNS is built since P3 WP-3A (switchable, default off): scripts/comm-campaigns-smoke.ts covers it.
  await rejectsWith(gates.setCommunicationFeatureForPlatform({ id: ids.notPlatform, isPlatformAdmin: true }, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL", status: "DISABLED", reason: "not a platform admin" }), /FORBIDDEN/, "a forged platform flag is not authority");
  const moduleAudit = (await db.query(`select "moduleKey", action, reason from "TenantModuleAuditLog" where "tenantId" = $1 order by "performedAt"`, [ids.tenant])).rows;
  assert.deepEqual(moduleAudit.map(r => `${r.moduleKey}:${r.action}:${r.reason}`), ["COMMUNICATIONS_EMAIL:ENABLED:pilot customer", "COMMUNICATIONS_EMAIL_BULK:ENABLED:pilot customer"]);
  const platformAudit = (await db.query(`select reason, after->>'moduleKey' as key from "PlatformAuditLog" where action = 'TENANT_MODULE_CHANGED' and "targetTenantId" = $1 order by "occurredAt"`, [ids.tenant])).rows;
  assert.deepEqual(platformAudit.map(r => `${r.key}:${r.reason}`), ["COMMUNICATIONS_EMAIL:pilot customer", "COMMUNICATIONS_EMAIL_BULK:pilot customer"], `${mode}: each change in PlatformAuditLog with its reason`);
  // The other workspace is untouched.
  assert.equal((await db.query(`select count(*)::int as n from "TenantModuleEntitlement" where "tenantId" = $1`, [ids.other])).rows[0].n, 0);

  // Inline trial expiry: no trial job runs here.
  await gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL_BULK", status: "DISABLED", reason: "bulk later" });
  await gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL", status: "TRIAL", reason: "two-week trial", trialEndsAt: new Date(Date.now() + 14 * 86_400_000).toISOString() });
  assert.deepEqual(await claimGate("INDIVIDUAL"), { ok: true });
  await db.query(`update "TenantModuleEntitlement" set "trialEndsAt" = now() - interval '1 second' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [ids.tenant]);
  assert.deepEqual(await claimGate("INDIVIDUAL"), { ok: false, code: "TRIAL_EXPIRED", feature: "COMMUNICATIONS_EMAIL", contractCode: "FEATURE_DISABLED", action: "CANCELLED" }, `${mode}: trial ends inline`);
  assert.equal(await asTenant(ids.user, ids.role, () => entitlements.isModuleEnabledForTenant(ids.tenant, "COMMUNICATIONS_EMAIL")), false);
  assert.equal((await db.query(`select status from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [ids.tenant])).rows[0].status, "TRIAL", "still TRIAL in storage: the job has not run");
  await gates.setCommunicationFeatureForPlatform(admin, ids.tenant, { featureKey: "COMMUNICATIONS_EMAIL", status: "ENABLED", reason: "converted to paid" });

  // Tenant read and the action half.
  const adminRead = await asTenant(ids.user, ids.role, () => gates.getCommunicationEntitlementsForTenant(tenantAdmin));
  assert.equal(adminRead.features.find(f => f.key === "COMMUNICATIONS_EMAIL")!.state, "ON");
  assert.deepEqual(adminRead.actions["communication.send"], { allowed: true });
  const viewerRead = await asTenant(ids.viewer, ids.viewerRole, () => gates.getCommunicationEntitlementsForTenant(viewer));
  assert.deepEqual(viewerRead.actions["communication.send"], { allowed: false, code: "FORBIDDEN" }, "read-only role can't send");
  await asTenant(ids.user, ids.role, () => gates.assertCommunicationAction(tenantAdmin, "communication.send"));

  // A legacy QUEUED row before the stop.
  const heldId = randomUUID();
  await db.query(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, status, "nextAttemptAt", "createdAt", "updatedAt") values ($1, $2, 'EMAIL', 'held@example.com', 'held', 'QUEUED', now() - interval '1 minute', now(), now())`, [heldId, ids.tenant]);

  // Emergency stop: saved membership, typed confirmation, version, audit.
  const before = await gates.getEmergencyStopForPlatform();
  await rejectsWith(gates.setCommunicationEmergencyStop({ id: ids.notPlatform, isPlatformAdmin: true }, { active: true, reason: "forged platform flag", confirmation: "STOP", expectedVersion: before.version }), /FORBIDDEN/, "saved membership is rechecked");
  await rejectsWith(gates.setCommunicationEmergencyStop(admin, { active: true, reason: "stale version", confirmation: "STOP", expectedVersion: before.version + 7 }), /SETTINGS_CHANGED/, "version check");
  const started = await gates.setCommunicationEmergencyStop(admin, { active: true, reason: `${mode}: SES incident drill`, confirmation: "STOP", expectedVersion: before.version }, { requestId: `req-${mode}` });
  assert.equal(started.active, true);
  assert.equal(started.version, before.version + 1);
  assert.equal(started.startedByEmail, `${ids.platform}@test.invalid`);
  await rejectsWith(gates.setCommunicationEmergencyStop(admin, { active: true, reason: "again please", confirmation: "STOP", expectedVersion: started.version }), /STOP_UNCHANGED/, "no-op refused");
  const stopAudit = (await db.query(`select action, reason, before, after, "actorUserId", "requestId" from "PlatformAuditLog" where action like 'COMMUNICATION_EMERGENCY_STOP_%' and "requestId" = $1`, [`req-${mode}`])).rows;
  assert.equal(stopAudit.length, 1);
  assert.deepEqual({ action: stopAudit[0].action, actor: stopAudit[0].actorUserId, before: stopAudit[0].before, after: stopAudit[0].after }, {
    action: "COMMUNICATION_EMERGENCY_STOP_STARTED", actor: ids.platform, before: { active: false, version: before.version }, after: { active: true, version: before.version + 1 },
  });

  // While stopped: the claim gate holds, the tenant sees "paused", sends are refused at the API.
  assert.deepEqual(await claimGate("INDIVIDUAL"), { ok: false, code: "COMMUNICATIONS_PAUSED", contractCode: "FEATURE_DISABLED", action: "HOLD" });
  assert.equal((await asTenant(ids.user, ids.role, () => gates.getCommunicationEntitlementsForTenant(tenantAdmin))).paused, true);
  await rejectsWith(asTenant(ids.user, ids.role, () => gates.assertCommunicationAction(tenantAdmin, "communication.send")), /COMMUNICATIONS_PAUSED/, "API half refuses sends");
  await asTenant(ids.user, ids.role, () => gates.assertCommunicationAction(tenantAdmin, "communication.sender.manage"));
  // Legacy enqueue: recorded as SUPPRESSED with the reason.
  const blocked = await asTenant(ids.user, ids.role, () => comms.queueCommunicationForTenant({ id: ids.user, tenantId: ids.tenant } as never, { channel: "EMAIL", recipient: "new@example.com", subject: "S", body: "asked during the stop" } as never));
  assert.equal(blocked.status, "SUPPRESSED", `${mode}: enqueue blocked`);
  const event = (await db.query(`select "eventType", "providerPayload" from "CommunicationDeliveryEvent" where "outboxId" = $1`, [blocked.id])).rows[0];
  assert.deepEqual({ type: event.eventType, payload: event.providerPayload }, { type: "SUPPRESSED", payload: { reason: "COMMUNICATIONS_PAUSED" } });
  // Legacy worker: nothing claimed.
  const pausedRun = await comms.processCommunicationOutbox(50, new Date());
  assert.ok(!pausedRun.processed.some(row => row.id === heldId), `${mode}: worker claims nothing while stopped`);
  assert.deepEqual((await db.query(`select status, attempts from "CommunicationOutbox" where id = $1`, [heldId])).rows[0], { status: "QUEUED", attempts: 0 }, "held, untouched");

  // Lift: audited; the held row is processed again; the suppressed one never is.
  const lifted = await gates.setCommunicationEmergencyStop(admin, { active: false, reason: `${mode}: drill over`, confirmation: "RESUME", expectedVersion: started.version });
  assert.equal(lifted.active, false);
  assert.equal(lifted.liftReason, `${mode}: drill over`);
  assert.equal((await db.query(`select count(*)::int as n from "PlatformAuditLog" where action = 'COMMUNICATION_EMERGENCY_STOP_LIFTED' and reason = $1`, [`${mode}: drill over`])).rows[0].n, 1);
  await comms.processCommunicationOutbox(50, new Date());
  const after = (await db.query(`select attempts from "CommunicationOutbox" where id = $1`, [heldId])).rows[0];
  assert.equal(after.attempts, 1, `${mode}: after the lift the worker picks the held row up (no provider here, so it is retried later)`);
  assert.equal((await db.query(`select status from "CommunicationOutbox" where id = $1`, [blocked.id])).rows[0].status, "SUPPRESSED", "a message refused during the stop is never sent later");

  // Super Admin list: the other workspace shows everything off.
  const list = await gates.getCommunicationGatesForPlatform();
  const other = list.tenants.find(t => t.tenantId === ids.other)!;
  assert.ok(Object.values(other.features).every(f => f.state === "OFF" || f.state === "UNAVAILABLE"));
  assert.equal(list.tenants.find(t => t.tenantId === ids.tenant)!.features.COMMUNICATIONS_EMAIL.state, "ON");
  console.log(`service checks passed (${mode === "owner" ? "ENFORCE_TENANT_RLS=false, owner pool" : "ENFORCE_TENANT_RLS=true, restricted runtime pool"})`);
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    assert.match((await admin.query("show server_version")).rows[0].server_version, /^16\./, "PostgreSQL 16");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    tree = buildTree(false);
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    rmSync(tree, { recursive: true, force: true });
    tree = buildTree(true);
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0179 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0179 keeps the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    console.log("migration 0179: applied by the non-superuser owner, HARDENED kept, rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      const owner = (await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = 'CommunicationEmergencyStop'`)).rows[0].o;
      assert.equal(owner, names.owner, "the owner's migration owns the new table");
      await schemaChecks(db);
      await createRuntimeLogin(db);
      await rlsChecks();
    });
    console.log("schema + RLS checks passed");

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    assertTarget(process.env.DATABASE_URL);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.REDIS_URL;
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "owner"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "restricted"));
    } finally {
      await getRuntimePool().end().catch(() => undefined);
      await getPool().end().catch(() => undefined);
    }
    console.log("PASS: 0179 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped); catalogue rows, no entitlement rows, stop singleton protected, SELECT-only policy; restricted login reads but can't write the stop; service in both ENFORCE_TENANT_RLS modes: default off, missing row = off, module-path switch audited with reason, dependency/unbuilt/forged-admin refusals, inline trial expiry, claim gate, tenant read, action half, emergency stop (membership, version, audited start/lift) blocking enqueue (SUPPRESSED, reason) and the legacy worker (held, then picked up after the lift). No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    if (tree) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
