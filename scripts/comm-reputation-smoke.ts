// Communications P3 WP-3K: migration 0191 and the reputation service on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55671/postgres PSQL_PATH=... npx tsx scripts/comm-reputation-smoke.ts
//
// 1. The chain below 0191 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0191 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED (check-db-roles.sql); a rerun skips 0191.
// 2. Database rules, as a generated restricted runtime login (NOBYPASSRLS) with app.tenant_id set: row
//    security across two workspaces, no writes from the runtime, the append-only history, "only a
//    platform admin restores" as a CHECK, the observed-rank CHECK, the app login's privileges.
// 3. The CRM service, once with ENFORCE_TENANT_RLS=false (owner pool) and once with =true (restricted
//    runtime pool): synthetic accepted messages and projected provider events drive
//    observe-only (nothing changes; recorded and alerted), WARN -> RESTRICT -> PAUSE in enforce mode,
//    the WP-A gate and checkSendingAllowance holding every entry point, replays changing nothing,
//    Super Admin restore audited (and refused for anybody else), two-workspace isolation, and warm-up.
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
const MIGRATION = "0191_communication_reputation.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3k_${hex}`;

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
  const dir = mkdtempSync(join(tmpdir(), `comm-p3k-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // Later files (other agents' 0192+) are not part of this world.
    if (file.endsWith(".sql") && (upgrade ? file <= MIGRATION : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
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

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  // As scripts/db-setup-tenant-role-local.js: DML on every table, RLS and triggers decide.
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

type Ids = { tag: string; a: string; b: string; c: string; adminA: string; adminB: string; roleA: string; roleB: string; platform: string; senderB: string };

async function seed(db: Client, tag: string): Promise<Ids> {
  const ids: Ids = { tag, a: `${P}_${tag}_a`, b: `${P}_${tag}_b`, c: `${P}_${tag}_c`, adminA: randomUUID(), adminB: randomUUID(), roleA: randomUUID(), roleB: randomUUID(), platform: randomUUID(), senderB: randomUUID() };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, 'Observe Co', 'ACTIVE', now()), ($2, 'Enforce Co', 'ACTIVE', now()), ($3, 'Warm-up Co', 'ACTIVE', now())`, [ids.a, ids.b, ids.c]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()), ($3, $4, 'Admin', '{"modules":{"admin":"full"}}', now())`, [ids.roleA, ids.a, ids.roleB, ids.b]);
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  for (const [id, tenant, role] of [[ids.adminA, ids.a, ids.roleA], [ids.adminB, ids.b, ids.roleB], [ids.platform, null, platformRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), ids.platform]);
  await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, "updatedAt") values ($1, $2, 'EMAIL', 'Enforce news', 'news@enforce.test', now())`, [ids.senderB, ids.b]);
  return ids;
}

let batch = 0;
/** n accepted COMM_SERVICE messages `minutesAgo` ago, ids `${prefix}_${from..to}`. */
async function acceptedMessages(db: Client, tenantId: string, prefix: string, from: number, to: number, options: { category?: string; domainId?: string | null; senderId?: string | null; minutesAgo?: number } = {}) {
  await db.query(
    `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "acceptedAt", "createdAt", "updatedAt", "sendingDomainId", "senderIdentityId")
     select $1 || '_' || g, $2, 'EMAIL', 'r' || g || '@example.test', 'x', 'COMM_SERVICE', $3, 'SENT',
            now() - make_interval(mins => $4), now() - make_interval(mins => $4), clock_timestamp(), $5, $6
       from generate_series($7::int, $8::int) g`,
    [prefix, tenantId, options.category ?? "MARKETING", options.minutesAgo ?? 60, options.domainId ?? null, options.senderId ?? null, from, to]);
}
/** Verified projected provider events (PROJECTED, matched to the tenant message) for messages from..to. */
async function projectedEvents(db: Client, prefix: string, from: number, to: number, eventType: "BOUNCE" | "COMPLAINT" | "REJECT" | "DELIVERY", bounceType: "PERMANENT" | "TRANSIENT" | null = null, simulator = false) {
  const ev = `${prefix}_e${batch++}`;
  await db.query(
    `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "providerMessageId", "eventType", "bounceType",
       "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", "redactedPayload")
     select $1 || '_' || g, 'SES_SQS', $1 || '_' || g, encode(sha256(convert_to($1 || '_' || g, 'UTF8')), 'hex'), '433464105528', 'ap-south-1', 'pm-' || $1 || '-' || g,
            $2, $3, now(), now(), encode(sha256(convert_to('r' || g, 'UTF8')), 'hex'), case when $4 then 'simulator.amazonses.com' else 'example.test' end, $4, '{}'::jsonb
       from generate_series($5::int, $6::int) g`,
    [ev, eventType, bounceType, simulator, from, to]);
  await db.query(
    `insert into "CommunicationEventProjection" ("inboxId", status, attempts, "matchedScope", "matchedId", "projectedAt", "updatedAt")
     select $1 || '_' || g, case when $4 then 'IGNORED_SIMULATOR' else 'PROJECTED' end, 1, 'TENANT', $2 || '_' || g, now(), clock_timestamp()
       from generate_series($3::int, $5::int) g`,
    [ev, prefix, from, simulator, to]);
}

// ---------------------------------------------------------------------------------------------
// 2. Database rules as the restricted runtime login.
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client) {
  const ids = await seed(db, "sql");
  await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", state, "observedState") values ($1, 'TENANT', 'TENANT', 'PAUSED', 'PAUSED'), ($2, 'TENANT', 'TENANT', 'NORMAL', 'NORMAL')`, [ids.a, ids.b]);
  await db.query(`insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "actorType") values ($1, $2, 'TENANT', 'TENANT', 'AUTO_ESCALATED', 'NORMAL', 'PAUSED', true, 'ENFORCE', 'SYSTEM')`, [randomBytes(16).toString("hex"), ids.a]);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    assert.equal((await rt.query("select current_user as u")).rows[0].u, names.runtime);
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [ids.b]);
    let sp = 0;
    const refuse = async (sql: string, params: unknown[], pattern: RegExp, label: string) => {
      const name = `s${sp++}`;
      await rt.query(`savepoint ${name}`);
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query(`rollback to savepoint ${name}`);
    };
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationSendingState"`)).rows[0].n, 1, "runtime sees only its own workspace's state");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationSendingState" where "tenantId" = $1`, [ids.a])).rows[0].n, 0, "RLS hides another workspace's state");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationSendingStateEvent" where "tenantId" = $1`, [ids.a])).rows[0].n, 0, "RLS hides another workspace's history");
    assert.equal((await rt.query(`update "CommunicationSendingState" set state = 'NORMAL' where "tenantId" = $1`, [ids.b])).rowCount, 0, "runtime can't lift its own state");
    assert.equal((await rt.query(`update "CommunicationSendingState" set state = 'NORMAL' where "tenantId" = $1`, [ids.a])).rowCount, 0, "nor another workspace's");
    await refuse(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey") values ($1, 'DOMAIN', 'd1')`, [ids.b], /row-level security/, "runtime can't create state");
    await refuse(`insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "actorType") values ($1, $2, 'TENANT', 'TENANT', 'AUTO_CLEARED', 'WARNED', 'NORMAL', true, 'ENFORCE', 'SYSTEM')`, [randomBytes(16).toString("hex"), ids.b], /row-level security/, "runtime can't write history");
    await refuse(`insert into "CommunicationReputationMessage" ("tenantId", "outboxId", "acceptedAt") values ($1, 'x', now())`, [ids.b], /row-level security/, "runtime can't write the cohort");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationReputationSettings"`)).rows[0].n, 1, "settings readable by every login");
    assert.equal((await rt.query(`update "CommunicationReputationSettings" set "warmupBaseCap" = 1`)).rowCount, 0, "settings not writable by the runtime");
    await db.query(`insert into "CommunicationReputationCursor" (name, position) values ('smoke_probe', now()) on conflict do nothing`);
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationReputationCursor"`)).rows[0].n, 0, "cursor: row security with no policy, the runtime reads nothing");
    await rt.query("rollback");
  });
  // Owner path (superuser here): append-only history, restore-by-platform-admin and observed-rank CHECKs.
  const event = (await db.query(`select id from "CommunicationSendingStateEvent" where "tenantId" = $1`, [ids.a])).rows[0].id;
  await rejectsWith(db.query(`update "CommunicationSendingStateEvent" set note = 'changed note' where id = $1`, [event]), /COMM_SENDING_STATE_EVENT_APPEND_ONLY/, "history can't change");
  await rejectsWith(db.query(`delete from "CommunicationSendingStateEvent" where id = $1`, [event]), /COMM_SENDING_STATE_EVENT_APPEND_ONLY/, "history can't be deleted");
  await rejectsWith(db.query(`insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "actorType") values ($1, $2, 'TENANT', 'TENANT', 'RESTORED', 'PAUSED', 'NORMAL', true, 'ENFORCE', 'SYSTEM')`,
    [randomBytes(16).toString("hex"), ids.a]), /CommunicationSendingStateEvent_actor/, "the job (SYSTEM) can never record a restore");
  await rejectsWith(db.query(`insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "actorType", "actorUserId") values ($1, $2, 'TENANT', 'TENANT', 'RESTORED', 'PAUSED', 'NORMAL', true, 'MANUAL', 'PLATFORM_ADMIN', $3)`,
    [randomBytes(16).toString("hex"), ids.a, ids.platform]), /CommunicationSendingStateEvent_actor/, "a restore needs a reason");
  await rejectsWith(db.query(`insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "actorType") values ($1, $2, 'TENANT', 'TENANT', 'OBSERVED_WOULD_ESCALATE', 'NORMAL', 'PAUSED', true, 'OBSERVE', 'SYSTEM')`,
    [randomBytes(16).toString("hex"), ids.a]), /CommunicationSendingStateEvent_enforced/, "observe-only is never enforced");
  await rejectsWith(db.query(`update "CommunicationSendingState" set "observedState" = 'NORMAL' where "tenantId" = $1`, [ids.a]), /observed_rank/, "observed state never milder than enforced");
  await rejectsWith(db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey") values ($1, 'TENANT', 'dom')`, [ids.a]), /scope_key/, "TENANT scope uses key TENANT");
  await db.query(`delete from "CommunicationReputationCursor" where name = 'smoke_probe'`);
  // Privileges: the app login is append-only on the history, full DML on the rest.
  const priv = (table: string, p: string) => db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, p]).then(r => r.rows[0].ok as boolean);
  assert.deepEqual([await priv("CommunicationSendingStateEvent", "SELECT"), await priv("CommunicationSendingStateEvent", "INSERT"), await priv("CommunicationSendingStateEvent", "UPDATE"), await priv("CommunicationSendingStateEvent", "DELETE")], [true, true, false, false], "history: SELECT/INSERT only");
  for (const table of ["CommunicationSendingState", "CommunicationReputationMessage", "CommunicationReputationWindow", "CommunicationReputationSettings", "CommunicationReputationCursor"]) {
    assert.deepEqual([await priv(table, "UPDATE"), await priv(table, "DELETE")], [true, true], `${table}: app DML`);
  }
  for (const table of ["CommunicationSendingState", "CommunicationSendingStateEvent", "CommunicationReputationMessage", "CommunicationReputationWindow", "CommunicationReputationSettings", "CommunicationReputationCursor"]) {
    const rls = (await db.query(`select relrowsecurity, relforcerowsecurity from pg_class where relname = $1`, [table])).rows[0];
    assert.equal(rls.relrowsecurity, true, `${table} has row security`);
    assert.equal(await db.query(`select has_table_privilege('public', $1, 'SELECT') as ok`, [`public."${table}"`]).then(r => r.rows[0].ok), false, `${table}: nothing for PUBLIC`);
  }
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub from pg_proc where proname like 'comm_sending_state_event_%' order by 1`)).rows;
  assert.deepEqual(fns.map(f => [f.proname, f.prosecdef, f.pub]), [["comm_sending_state_event_append_only", false, false], ["comm_sending_state_event_stamp", false, false]]);
  console.log("database rules passed (restricted runtime login, RLS forced, append-only history, restore-by-platform-admin CHECK)");
}

// ---------------------------------------------------------------------------------------------
// 3. The service in one ENFORCE_TENANT_RLS mode.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const ids = await seed(db, mode === "owner" ? "own" : "rls");
  const rep = await import("../src/lib/server/comm-reputation");
  const gates = await import("../src/lib/server/comm-gates");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { COMMUNICATION_ENTRY_POINTS } = await import("../src/lib/communication-gates/registry");
  const platform = { id: ids.platform, tenantId: null, isPlatformAdmin: true };
  const label = mode === "owner" ? "ENFORCE_TENANT_RLS=false" : "ENFORCE_TENANT_RLS=true";
  const who = await withTransaction({ id: ids.adminB, tenantId: ids.b, roleId: ids.roleB }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);

  for (const tenant of [ids.a, ids.b, ids.c]) {
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await gates.setCommunicationFeatureForPlatform(platform, tenant, { featureKey: key, status: "ENABLED", reason: "P3K smoke" });
    }
  }
  const entryPoints = Object.keys(COMMUNICATION_ENTRY_POINTS) as Array<keyof typeof COMMUNICATION_ENTRY_POINTS>;
  const gate = (tenantId: string, entry: keyof typeof COMMUNICATION_ENTRY_POINTS, message: { category?: string; domainId?: string } = {}) =>
    withTransaction({ id: "", tenantId, roleId: null }, tx => gates.checkTenantCommunicationGate(tx, tenantId, entry, new Date(), message));
  const allowance = (tenantId: string, category: string, count: number, domainId?: string) =>
    withTransaction({ id: "", tenantId, roleId: null }, tx => rep.checkSendingAllowance(tx, { tenantId, category, count, domainId, lock: true }));
  const stateOf = async (tenantId: string, scopeKey = "TENANT") => (await db.query(`select state, "observedState", version from "CommunicationSendingState" where "tenantId" = $1 and "scopeKey" = $2`, [tenantId, scopeKey])).rows[0];
  const events = async (tenantId: string) => (await db.query(`select scope, kind, "fromState", "toState", enforced, mode, "actorType", "actorUserId", note from "CommunicationSendingStateEvent" where "tenantId" = $1 order by "createdAt", id`, [tenantId])).rows;
  const tenantAdmin = (tenantId: string, userId: string, roleId: string) => ({ id: userId, tenantId, roleId, isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } } });
  const asUser = <T>(user: { id: string; tenantId: string; roleId: string }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId, requestId: null }, work);

  // --- Observe-only (default mode): workspace A, 300 accepted, 1 complaint (0.33 % >= 0.1 % pause).
  delete process.env.COMM_REPUTATION_ENFORCE;
  assert.equal(rep.reputationMode(), "OBSERVE", "observe is the default");
  const pa = `${ids.a}_m`;
  await acceptedMessages(db, ids.a, pa, 1, 300, { domainId: "dom-a1" });
  await projectedEvents(db, pa, 1, 1, "COMPLAINT");
  await projectedEvents(db, pa, 2, 40, "BOUNCE", "PERMANENT", true); // simulator: never counted
  await projectedEvents(db, pa, 41, 60, "BOUNCE", "TRANSIENT"); // soft bounces: never counted
  const observed = await rep.evaluateCommunicationReputation({ tenantId: ids.a });
  assert.equal(observed.mode, "OBSERVE");
  assert.ok(observed.eventsRead !== null, "provider events readable");
  assert.deepEqual(await stateOf(ids.a), { state: "NORMAL", observedState: "PAUSED", version: 2 }, `${label}: observe changes nothing enforced; records the would-be PAUSED`);
  assert.deepEqual((await events(ids.a)).map(e => [e.kind, e.toState, e.enforced, e.mode]), [["OBSERVED_WOULD_ESCALATE", "PAUSED", false, "OBSERVE"], ["OBSERVED_WOULD_ESCALATE", "PAUSED", false, "OBSERVE"]], "workspace and domain would-be changes recorded");
  const win = (await db.query(`select accepted, "hardBounces", complaints from "CommunicationReputationWindow" where "tenantId" = $1 and scope = 'TENANT' and "window" = '7D'`, [ids.a])).rows[0];
  assert.deepEqual(win, { accepted: 300, hardBounces: 0, complaints: 1 }, "simulator and soft bounces excluded from rates");
  for (const entry of entryPoints) assert.deepEqual(await gate(ids.a, entry, { category: "MARKETING" }), { ok: true }, `${label}: observe holds nothing (${entry})`);
  assert.equal((await allowance(ids.a, "MARKETING", 10)).ok, true, "observe: allowance unaffected");
  assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title = 'Email bounce or complaint rate is high'`, [ids.a])).rows[0].n, 2, "tenant admin warned (workspace + domain), never told it was paused");
  assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title like '%paused%'`, [ids.a])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int as n from "DomainEventOutbox" where "tenantId" = $1 and payload->>'kind' = 'COMMUNICATION_REPUTATION' and (payload->'data'->>'enforced')::boolean = false`, [ids.a])).rows[0].n, 2, "Super Admin alerted (observe-only)");
  // Replay: nothing new.
  await rep.evaluateCommunicationReputation({ tenantId: ids.a });
  assert.equal((await events(ids.a)).length, 2, "replay records nothing new");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationReputationMessage" where "tenantId" = $1`, [ids.a])).rows[0].n, 300, "cohort written once per message");

  // --- Enforce: workspace B, WARN -> RESTRICT -> PAUSE on bounces (1000 accepted, both windows sufficient).
  process.env.COMM_REPUTATION_ENFORCE = "enforce";
  const pb = `${ids.b}_m`;
  await acceptedMessages(db, ids.b, pb, 1, 1000, { domainId: "dom-b1", senderId: ids.senderB });
  await projectedEvents(db, pb, 1, 25, "BOUNCE", "PERMANENT"); // 2.5 %
  const diag = async (expected: string, run: unknown) => {
    if ((await stateOf(ids.b))?.state === expected) return;
    console.log(JSON.stringify({ expected, run, jsNow: new Date().toISOString(), state: await stateOf(ids.b),
      messages: (await db.query(`select count(*)::int as n, count("hardBounceAt")::int as b from "CommunicationReputationMessage" where "tenantId" = $1`, [ids.b])).rows[0],
      cursors: (await db.query(`select name, position from "CommunicationReputationCursor"`)).rows,
      projection: (await db.query(`select status, count(*)::int as n, min("updatedAt") as lo, max("updatedAt") as hi from "CommunicationEventProjection" where "matchedId" like $1 group by 1`, [`${pb}%`])).rows }));
  };
  await diag("WARNED", await rep.evaluateCommunicationReputation({ tenantId: ids.b }));
  assert.equal((await stateOf(ids.b)).state, "WARNED", `${label}: 2.5 % bounce -> WARNED`);
  assert.deepEqual(await gate(ids.b, "CAMPAIGN", { category: "MARKETING" }), { ok: true }, "WARNED holds nothing");
  await projectedEvents(db, pb, 26, 35, "BOUNCE", "PERMANENT"); // 3.5 %
  await projectedEvents(db, pb, 1, 5, "BOUNCE", "PERMANENT"); // a duplicate event for an already-bounced message: counted once
  await diag("RESTRICTED", await rep.evaluateCommunicationReputation({ tenantId: ids.b }));
  assert.equal((await stateOf(ids.b)).state, "RESTRICTED", `${label}: 3.5 % bounce -> RESTRICTED`);
  for (const entry of entryPoints) {
    assert.equal((await gate(ids.b, entry, { category: "MARKETING" }) as { code?: string }).code, "REPUTATION_RESTRICTED", `RESTRICTED holds marketing (${entry})`);
    assert.equal((await gate(ids.b, entry) as { code?: string }).code, "REPUTATION_RESTRICTED", `unknown category fails closed (${entry})`);
  }
  assert.equal((await gate(ids.b, "INDIVIDUAL", { category: "TRANSACTIONAL", domainId: "dom-other" })).ok, true, "transactional continues while restricted");
  assert.equal((await allowance(ids.b, "MARKETING", 1)).ok === false && (await allowance(ids.b, "MARKETING", 1) as { code: string }).code, "REPUTATION_RESTRICTED");
  await projectedEvents(db, pb, 36, 55, "BOUNCE", "PERMANENT"); // 5.5 %
  await diag("PAUSED", await rep.evaluateCommunicationReputation({ tenantId: ids.b }));
  assert.equal((await stateOf(ids.b)).state, "PAUSED", `${label}: 5.5 % bounce -> PAUSED`);
  assert.equal((await stateOf(ids.b, "dom-b1")).state, "PAUSED", "the sending domain paused too");
  const ladder = (await events(ids.b)).filter(e => e.kind === "AUTO_ESCALATED" && e.scope === "TENANT").map(e => `${e.fromState}->${e.toState}`);
  assert.deepEqual(ladder, ["NORMAL->WARNED", "WARNED->RESTRICTED", "RESTRICTED->PAUSED"], "the workspace ladder");
  // No bypass: every entry point, every category, at claim (gate) and at intent (action check), plus the allowance.
  for (const entry of entryPoints) {
    for (const category of [undefined, "MARKETING", "TRANSACTIONAL", "BUSINESS_COMMUNICATION"]) {
      const decision = await gate(ids.b, entry, { category, domainId: "dom-other" }) as { ok: boolean; code?: string; action?: string };
      assert.deepEqual([decision.ok, decision.code, decision.action], [false, "REPUTATION_PAUSED", "HOLD"], `${label}: paused workspace held via ${entry}/${category ?? "unknown"}`);
    }
  }
  const adminB = tenantAdmin(ids.b, ids.adminB, ids.roleB);
  for (const action of ["communication.send", "communication.bulk_send", "communication.workflow_send"] as const) {
    await rejectsWith(asUser(adminB, () => gates.assertCommunicationAction(adminB, action)), /REPUTATION_PAUSED/, `${label}: intent refused (${action})`);
  }
  await asUser(adminB, () => gates.assertCommunicationAction(adminB, "communication.sender.manage")); // setup still possible
  for (const category of ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"]) {
    assert.equal(((await allowance(ids.b, category, 1)) as { code?: string }).code, "REPUTATION_PAUSED", `allowance refuses ${category}`);
  }
  // Isolation: workspace A (observe, NORMAL) is unaffected by B's pause; B's rows invisible from A.
  assert.deepEqual(await gate(ids.a, "BULK", { category: "MARKETING" }), { ok: true }, `${label}: another workspace keeps sending`);
  const crossRead = await withTransaction({ id: "", tenantId: ids.a, roleId: null }, async tx => (await tx.query<{ n: number }>(`select count(*)::int as n from "CommunicationSendingState" where "tenantId" = $1 and scope = 'TENANT'`, [ids.b])).rows[0].n);
  assert.equal(crossRead, mode === "restricted" ? 0 : 1, `${label}: ${mode === "restricted" ? "RLS hides B from A's scoped transaction" : "owner pool (BYPASSRLS) reads all; the gate filters by tenant"}`);
  assert.ok((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title = 'All email is paused'`, [ids.b])).rows[0].n >= 1, "tenant admin told about the pause");
  // Replay of the whole run changes nothing.
  const before = (await events(ids.b)).length;
  await rep.evaluateCommunicationReputation({ tenantId: ids.b });
  assert.equal((await events(ids.b)).length, before, "replay adds nothing");
  assert.equal((await db.query(`select "hardBounces" from "CommunicationReputationWindow" where "tenantId" = $1 and scope = 'TENANT' and "window" = '7D'`, [ids.b])).rows[0].hardBounces, 55, "duplicate events counted once");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationReputationWindow" where "tenantId" = $1 and scope = 'SENDER'`, [ids.b])).rows[0].n, 2, "sender windows computed");

  // --- Only a Super Admin restores, with a reason; audited.
  const restoreBody = (version: number, over: Record<string, unknown> = {}) => ({ action: "RESTORE", scope: "TENANT", reason: "Bounced addresses removed; consent re-checked", confirmation: "RESTORE", expectedVersion: version, ...over });
  const version = (await stateOf(ids.b)).version;
  await rejectsWith(rep.applyReputationActionForPlatform({ id: ids.adminB, isPlatformAdmin: false }, ids.b, restoreBody(version)), /FORBIDDEN/, "a tenant admin can't restore");
  await rejectsWith(rep.applyReputationActionForPlatform({ id: ids.adminB, isPlatformAdmin: true }, ids.b, restoreBody(version)), /FORBIDDEN/, "a forged platform flag can't restore (saved membership)");
  await rejectsWith(rep.applyReputationActionForPlatform(platform, ids.b, restoreBody(version, { reason: "no" })), /INVALID_INPUT/, "a reason is required");
  await rejectsWith(rep.applyReputationActionForPlatform(platform, ids.b, restoreBody(version - 1)), /STATE_CHANGED/, "stale version");
  await rep.applyReputationActionForPlatform(platform, ids.b, restoreBody(version), { requestId: "req-p3k" });
  assert.equal((await stateOf(ids.b)).state, "NORMAL", `${label}: restored`);
  const audit = (await db.query(`select action, "actorType", "actorUserId", "targetTenantId", reason, before->>'state' as before, after->>'state' as after, "requestId" from "PlatformAuditLog" where "targetTenantId" = $1 and action like 'COMMUNICATION_REPUTATION_%'`, [ids.b])).rows;
  assert.deepEqual(audit, [{ action: "COMMUNICATION_REPUTATION_RESTORED", actorType: "PLATFORM_ADMIN", actorUserId: ids.platform, targetTenantId: ids.b, reason: "Bounced addresses removed; consent re-checked", before: "PAUSED", after: "NORMAL", requestId: "req-p3k" }], "restore audited in PlatformAuditLog");
  const restoredEvent = (await events(ids.b)).find(e => e.kind === "RESTORED");
  assert.deepEqual([restoredEvent?.actorType, restoredEvent?.actorUserId, restoredEvent?.mode], ["PLATFORM_ADMIN", ids.platform, "MANUAL"], "history names the Super Admin");
  // The domain is still paused: its mail is held, other domains' transactional mail goes.
  assert.equal((await gate(ids.b, "INDIVIDUAL", { category: "TRANSACTIONAL", domainId: "dom-b1" }) as { code?: string }).code, "DOMAIN_REPUTATION_PAUSED", "paused domain still held");
  assert.equal((await gate(ids.b, "INDIVIDUAL", { category: "TRANSACTIONAL", domainId: "dom-b2" })).ok, true, "other domain sends");
  assert.equal((await gate(ids.b, "INDIVIDUAL", { category: "TRANSACTIONAL" }) as { code?: string }).code, "DOMAIN_REPUTATION_PAUSED", "domain unknown: strictest applies");
  await rep.applyReputationActionForPlatform(platform, ids.b, restoreBody((await stateOf(ids.b, "dom-b1")).version, { scope: "DOMAIN", domainId: "dom-b1" }));
  // The same bad cohort does not re-pause after a restore (rates restart from the restore).
  await rep.evaluateCommunicationReputation({ tenantId: ids.b });
  assert.deepEqual([(await stateOf(ids.b)).state, (await stateOf(ids.b, "dom-b1")).state], ["NORMAL", "NORMAL"], `${label}: no immediate re-pause after restore`);
  for (const entry of entryPoints) assert.deepEqual(await gate(ids.b, entry, { category: "MARKETING", domainId: "dom-b1" }), { ok: true }, `restored: ${entry} sends`);

  // --- Warm-up (Q13): workspace C, two healthy days of marketing -> 1000/day; never above 30 % of the account quota.
  const pc = `${ids.c}_m`;
  await acceptedMessages(db, ids.c, `${pc}d2`, 1, 20, { minutesAgo: 2 * 24 * 60 + 60 });
  await acceptedMessages(db, ids.c, `${pc}d1`, 1, 20, { minutesAgo: 24 * 60 + 60 });
  await rep.evaluateCommunicationReputation({ tenantId: ids.c });
  await db.query(`update "CommunicationSendingState" set "createdAt" = now() - interval '3 days', "warmupLastDay" = null where "tenantId" = $1`, [ids.c]);
  await rep.evaluateCommunicationReputation({ tenantId: ids.c });
  const warm = (await db.query(`select "warmupStage", "warmupStreak", "warmupLastDay" is not null as dated from "CommunicationSendingState" where "tenantId" = $1 and scope = 'TENANT'`, [ids.c])).rows[0];
  assert.deepEqual(warm, { warmupStage: 1, warmupStreak: 0, dated: true }, `${label}: two healthy days double the cap`);
  assert.ok((await events(ids.c)).some(e => e.kind === "WARMUP_ADVANCED"), "warm-up recorded");
  const capRefusal = await allowance(ids.c, "MARKETING", 1001) as { ok: boolean; code?: string; dailyCap?: number; remaining?: number };
  assert.deepEqual([capRefusal.ok, capRefusal.code, capRefusal.dailyCap, capRefusal.remaining], [false, "DAILY_CAP_EXCEEDED", 1000, 1000], "cap 1000 after one doubling");
  assert.equal((await allowance(ids.c, "MARKETING", 1000)).ok, true);
  assert.equal((await allowance(ids.c, "TRANSACTIONAL", 5000)).ok, true, "transactional not capped by warm-up");
  await rep.evaluateCommunicationReputation({ tenantId: ids.c });
  assert.equal((await db.query(`select "warmupStage" from "CommunicationSendingState" where "tenantId" = $1 and scope = 'TENANT'`, [ids.c])).rows[0].warmupStage, 1, "warm-up idempotent per day");
  const current = await rep.loadReputationSettings(db);
  const settingsBody = {
    bounceWarnPpm: 20000, bounceRestrictPpm: 30000, bouncePausePpm: 50000, complaintWarnPpm: 300, complaintRestrictPpm: 500, complaintPausePpm: 1000,
    window7dMinAccepted: 200, window24hMinAccepted: 100, warmupBaseCap: 500, warmupHealthyDays: 2, warmupAccountSharePpm: 300000, warmupMinAcceptedPerDay: 1, warmupMaxStage: 20,
    accountDailyQuota: 2000, reason: "Smoke: small account quota", expectedVersion: current.version,
  };
  await rep.updateReputationSettingsForPlatform(platform, settingsBody);
  const shared = await allowance(ids.c, "MARKETING", 601) as { code?: string; dailyCap?: number };
  assert.deepEqual([shared.code, shared.dailyCap], ["DAILY_CAP_EXCEEDED", 600], `${label}: never above 30 % of the account's 24-hour quota`);
  await rep.updateReputationSettingsForPlatform(platform, { ...settingsBody, accountDailyQuota: 50000, reason: "Smoke: restore quota", expectedVersion: current.version + 1 });
  assert.equal((await db.query(`select count(*)::int as n from "PlatformAuditLog" where action = 'COMMUNICATION_REPUTATION_SETTINGS_CHANGED'`)).rows[0].n >= 2, true, "settings audited");

  // Super Admin read.
  const overview = await rep.getReputationOverviewForPlatform();
  assert.equal(overview.mode, "ENFORCE");
  assert.ok(overview.tenants.some(t => t.tenantId === ids.b), "overview lists the workspace");
  const detail = await rep.getReputationDetailForPlatform(ids.b);
  assert.ok(detail.history.some(h => h.kind === "RESTORED" && h.actorEmail), "detail shows the audited restore");
  assert.ok(detail.windows.some(w => w.scope === "SENDER" && w.label === "Enforce news"), "sender labelled");
  delete process.env.COMM_REPUTATION_ENFORCE;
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
    assert.equal(upgrade.status, 0, `0191 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0191 keeps the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migration 0191: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. checks 14/15), rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      for (const table of ["CommunicationSendingState", "CommunicationSendingStateEvent", "CommunicationReputationMessage", "CommunicationReputationWindow", "CommunicationReputationSettings", "CommunicationReputationCursor"]) {
        assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
      }
      // Idempotent body: running the file's statements again changes nothing and fails nothing.
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("rollback");
      // The CRM login reads the service's intake schema (as on the VPS) for provider events.
      await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
      await createRuntimeLogin(db);
      await databaseChecks(db);
    });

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
    console.log("PASS: 0191 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped, body re-runnable); database rules as a restricted login (RLS forced across workspaces, no runtime writes, append-only history, restore only by a platform admin with a reason as a CHECK, observed-rank CHECK, privileges); service in both ENFORCE_TENANT_RLS modes (observe-only changes nothing and alerts; WARN -> RESTRICT -> PAUSE from synthetic projected events; simulator and soft bounces excluded; duplicates counted once; every entry point and category held at claim, at intent and by the allowance; isolation; replays add nothing; Super Admin restore audited and refused for anybody else; no re-pause from the old cohort; warm-up doubling and the 30 % account cap). No secret printed.");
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
