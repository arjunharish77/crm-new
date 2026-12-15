// Communications P2 WP-N: migration 0195 and the per-workspace email route on a DISPOSABLE PostgreSQL 16
// cluster (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser, port 55710-55719; never the dev database, never
// production). Nothing is sent: no provider is configured for the legacy path, the intent path only writes
// outbox rows (dispatcher COMM_SERVICE) and sealed snapshots to a scratch folder; no communications service.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55711/postgres PSQL_PATH=.../psql \
//   WPN_STORAGE_ROOT=<scratch>/wpn-files npx tsx scripts/comm-wpn-email-routing-native-check.ts
//
// 1. The chain below 0195 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, URLs explicit and asserted), hardened with deploy/vps/sql/harden-db-roles.sql,
//    then 0195 is applied by db-migrate-local.js --upgrade as the NON-superuser migration owner. HARDENED
//    is kept (including check 20); a rerun skips 0195.
// 2. Schema: forced RLS with a SELECT-only tenant policy, no PUBLIC grant, the transition trigger (every
//    illegal transition refused, version bump, BLOCKED final), the state-shape check.
// 3. A generated restricted runtime login (NOBYPASSRLS) reads only its own workspace's route and can't
//    write any.
// 4. The CRM in BOTH ENFORCE_TENANT_RLS modes (false: owner pool; true: the restricted runtime pool):
//    Super Admin transitions with readiness and canary health (audited); a workspace moved to SES gets
//    COMM_SERVICE outbox rows from the legacy entry points (composer, automation step, case
//    acknowledgement, report schedule, report delivery queue); a LEGACY workspace still gets LEGACY rows;
//    WhatsApp stays LEGACY; the daily job blocks the legacy email connector after the window (audit +
//    notifications); BLOCKED refuses the email connector and fails leftover LEGACY email rows at claim;
//    the B10 claim-time WP-H check; the P3 WP-3K hold (PAUSED, RESTRICTED) at enqueue and claim.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { seedSendableTenant, fixtureAdmin, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0195_communication_email_routing.sql";
const DNC_MIGRATION = "0197_lead_do_not_contact_flags.sql";
const SKIP = new Set((process.env.WPN_SKIP_MIGRATIONS ?? "").split(",").map(s => s.trim()).filter(Boolean));
const hex = randomBytes(4).toString("hex");
const P = `wpn_${hex}`;
const APP_URL = "https://crm.example.test";
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55710 && port <= 55719)) throw new Error("Only the disposable WP-N cluster ports 55710-55719.");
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
const trees: string[] = [];

function storageRoot() {
  const root = process.env.WPN_STORAGE_ROOT;
  if (!root) throw new Error("Set WPN_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}
function buildTree(upgrade: boolean) {
  const dir = mkdtempSync(join(storageRoot(), "..", `wpn-tree-${upgrade ? "up" : "pre"}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || SKIP.has(file)) continue;
    // Owner decision 14 Dec 2026: the do-not-contact flags (0197) are read on every send path. Final gate
    // 2026-12-15: the upgrade tree carries every migration from 0195 to the latest (as in
    // comm-domain-registry-smoke.ts); the send path now also writes 0201's "routingRuleId".
    // WPN_SKIP_MIGRATIONS still leaves files out for a focused run.
    if (upgrade ? file >= MIGRATION || file === DNC_MIGRATION : file < MIGRATION) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "target must be loopback");
  assert.equal(parsed.port, admin.port, "target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "target must be the generated database");
}
function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  const databaseUrl = urlFor(names.app, appPassword, names.db);
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), check20: lines.find(line => line.includes("owner keeps SELECT and UPDATE")) ?? null };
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
async function sp<T>(db: Client, work: () => Promise<T>) {
  await db.query("savepoint s");
  try {
    return await work();
  } finally {
    await db.query("rollback to savepoint s");
  }
}

// ---------------------------------------------------------------------------------------------
// 2. Schema and trigger
// ---------------------------------------------------------------------------------------------
async function schemaChecks(db: Client) {
  const table = (await db.query(`select pg_get_userbyid(relowner) as owner, relrowsecurity, relforcerowsecurity from pg_class where relname = 'TenantEmailRouting'`)).rows[0];
  assert.deepEqual(table, { owner: names.owner, relrowsecurity: true, relforcerowsecurity: true }, "owned by the non-superuser owner, RLS enabled and forced");
  const policies = (await db.query(`select polname, polcmd from pg_policy where polrelid = '"TenantEmailRouting"'::regclass`)).rows;
  assert.deepEqual(policies, [{ polname: "tenant_select", polcmd: "r" }], "SELECT-only tenant policy");
  assert.equal((await db.query(`select count(*)::int as n from information_schema.role_table_grants where table_name = 'TenantEmailRouting' and grantee = 'PUBLIC'`)).rows[0].n, 0, "PUBLIC has nothing");
  const svc = (await db.query(`select count(*)::int as n from information_schema.role_table_grants where table_name = 'TenantEmailRouting' and grantee = 'comm_service'`)).rows[0].n;
  assert.equal(svc, 0, "comm_service has nothing");
  assert.equal((await db.query(`select has_table_privilege($1, 'public."TenantEmailRouting"', 'SELECT,INSERT,UPDATE') as ok`, [names.app])).rows[0].ok, true, "the app login can read and write (owner path)");
  const fn = (await db.query(`select prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub from pg_proc where proname = 'comm_email_routing_transition'`)).rows[0];
  assert.deepEqual(fn, { prosecdef: false, pub: false }, "invoker trigger function, no PUBLIC EXECUTE");
  assert.equal((await db.query(`select tgenabled from pg_trigger where tgname = 'comm_email_routing_transition'`)).rows[0].tgenabled, "A", "trigger ENABLE ALWAYS");

  const t = `${P}_schema`;
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Schema', now())`, [t]);
  await db.query("begin");
  try {
    await sp(db, () => rejectsWith(db.query(`insert into "TenantEmailRouting" ("tenantId", state, "sesSince", "legacyRollbackUntil") values ($1, 'SES', now(), now() + interval '14 days')`, [t]), /EMAIL_ROUTING_TRANSITION_INVALID/, "a new route can't start at SES"));
    await sp(db, () => rejectsWith(db.query(`insert into "TenantEmailRouting" ("tenantId", state) values ($1, 'SES_CANARY')`, [t]), /state_shape/, "a canary needs its start time"));
    await sp(db, () => rejectsWith(db.query(`insert into "TenantEmailRouting" ("tenantId", "canarySources") values ($1, '{BOGUS}')`, [t]), /check constraint/, "unknown canary source"));
    await db.query(`insert into "TenantEmailRouting" ("tenantId") values ($1)`, [t]);
    await sp(db, () => rejectsWith(db.query(`update "TenantEmailRouting" set state = 'SES', "sesSince" = now(), "legacyRollbackUntil" = now() + interval '14 days', version = 1 where "tenantId" = $1`, [t]), /EMAIL_ROUTING_TRANSITION_INVALID/, "LEGACY -> SES directly is refused"));
    await sp(db, () => rejectsWith(db.query(`update "TenantEmailRouting" set state = 'SES_CANARY', "canaryStartedAt" = now(), version = 5 where "tenantId" = $1`, [t]), /EMAIL_ROUTING_VERSION_INVALID/, "a state change bumps the version by exactly one"));
    await db.query(`update "TenantEmailRouting" set state = 'SES_CANARY', "canaryStartedAt" = now(), "canaryPercent" = 5, version = 1 where "tenantId" = $1`, [t]);
    await db.query(`update "TenantEmailRouting" set state = 'SES', "sesSince" = now(), "legacyRollbackUntil" = now() + interval '14 days', version = 2 where "tenantId" = $1`, [t]);
    await sp(db, () => rejectsWith(db.query(`update "TenantEmailRouting" set state = 'BLOCKED', "blockedAt" = now() + interval '15 days', version = 3 where "tenantId" = $1`, [t]), /EMAIL_ROUTING_TRANSITION_INVALID/, "BLOCKED before the window ends is refused"));
    await sp(db, async () => {
      await db.query(`update "TenantEmailRouting" set "sesSince" = now() - interval '20 days', "legacyRollbackUntil" = now() - interval '6 days' where "tenantId" = $1`, [t]);
      await rejectsWith(db.query(`update "TenantEmailRouting" set state = 'LEGACY', "sesSince" = null, "legacyRollbackUntil" = null, version = 3 where "tenantId" = $1`, [t]), /EMAIL_ROUTING_TRANSITION_INVALID/, "rollback after the window is refused");
    });
    await db.query(`update "TenantEmailRouting" set "sesSince" = now() - interval '20 days', "legacyRollbackUntil" = now() - interval '6 days' where "tenantId" = $1`, [t]);
    await db.query(`update "TenantEmailRouting" set state = 'BLOCKED', "blockedAt" = now(), version = 3 where "tenantId" = $1`, [t]);
    for (const target of ["LEGACY", "SES", "SES_CANARY"]) {
      await sp(db, () => rejectsWith(db.query(`update "TenantEmailRouting" set state = $2, "sesSince" = null, "legacyRollbackUntil" = null, "blockedAt" = null, version = 4 where "tenantId" = $1`, [t, target]), /EMAIL_ROUTING_TRANSITION_INVALID|state_shape/, `BLOCKED -> ${target} refused`));
    }
    await sp(db, () => rejectsWith(db.query(`update "TenantEmailRouting" set "legacyRollbackUntil" = now() + interval '30 days' where "tenantId" = $1`, [t]), /EMAIL_ROUTING_TRANSITION_INVALID/, "a blocked route's window can't be reopened"));
  } finally {
    await db.query("rollback");
  }
  await db.query(`delete from "Tenant" where id = $1`, [t]);
}

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

async function rlsChecks(db: Client) {
  const a = `${P}_rls_a`, b = `${P}_rls_b`;
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'A', now()), ($2, 'B', now())`, [a, b]);
  await db.query(`insert into "TenantEmailRouting" ("tenantId", state, "canaryStartedAt", "canaryPercent") values ($1, 'SES_CANARY', now(), 10), ($2, 'SES_CANARY', now(), 20)`, [a, b]);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    for (const [tenant, other] of [[a, b], [b, a]]) {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      assert.deepEqual((await rt.query(`select "tenantId" from "TenantEmailRouting" where "tenantId" in ($1, $2)`, [a, b])).rows.map(r => r.tenantId), [tenant], "only its own route");
      assert.equal((await rt.query(`update "TenantEmailRouting" set "canaryPercent" = 99 where "tenantId" = $1`, [tenant])).rowCount, 0, "can't change its own route");
      assert.equal((await rt.query(`update "TenantEmailRouting" set "canaryPercent" = 99 where "tenantId" = $1`, [other])).rowCount, 0, "can't change another's route");
      await rejectsWith(rt.query(`insert into "TenantEmailRouting" ("tenantId") values ($1)`, [`${tenant}x`]), /row-level security|foreign key/, "can't insert a route");
      await rt.query("rollback");
    }
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "TenantEmailRouting"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  await db.query(`delete from "Tenant" where id in ($1, $2)`, [a, b]);
}

// ---------------------------------------------------------------------------------------------
// 4. The CRM in one ENFORCE_TENANT_RLS mode
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const suffix = `${mode === "true" ? "t" : "f"}${hex}`;
  const comms = await import("../src/lib/server/communications");
  const routing = await import("../src/lib/server/comm-email-routing");
  const prefs = await import("../src/lib/server/comm-preferences");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { systemActor } = await import("../src/lib/server/system-actor");

  const A = await seedSendableTenant(db, { tenantId: `wpna_${suffix}`, domain: `acme-${suffix}.example` });
  const B = `wpnb_${suffix}`; // LEGACY workspace (no Communications setup)
  const C = `wpnc_${suffix}`; // reputation workspace
  for (const t of [B, C]) {
    await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, $1, now())`, [t]);
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now())`, [`role_${t}`, t]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Admin', 'x', $4, now())`, [`admin_${t}`, t, `admin@${t}.invalid`, `role_${t}`]);
  }
  const platformRole = randomUUID();
  const platformUser = `platform_${suffix}`;
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'Platform', 'x', $3, now())`, [platformUser, `${platformUser}@test.invalid`, platformRole]);
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), platformUser]);
  const leadObject = `obj_${suffix}`;
  const leadId = `lead_${suffix}`;
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [leadObject, A.tenantId]);
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha Rao', 'asha@pupil.example', $4, now())`, [leadId, A.tenantId, leadObject, A.adminUserId]);

  const who = await withTransaction({ id: A.adminUserId, tenantId: A.tenantId, roleId: A.adminRoleId }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "true" ? names.runtime : names.app, tag("tenant transactions use the expected login"));
  ok(tag(`tenant work runs on ${mode === "true" ? "the restricted runtime login" : "the app login (owner pool)"}`));

  const admin = { id: platformUser, isPlatformAdmin: true };
  const userA = fixtureAdmin(A);
  const asTenant = <T>(tenantId: string, userId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId: null, requestId: null }, work);
  const queue = (tenantId: string, user: Record<string, unknown>, input: Record<string, unknown>) => asTenant(tenantId, String(user.id), () => comms.queueCommunicationForTenant(user as never, input as never));
  const rows = async (tenantId: string) => (await db.query(`select dispatcher, channel, status, "sourceType", "entryPoint", category, "consentPurposeKey", error from "CommunicationOutbox" where "tenantId" = $1 order by "createdAt", id`, [tenantId])).rows;
  const count = async (tenantId: string, dispatcher: string) => (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = $2`, [tenantId, dispatcher])).rows[0].n as number;
  const change = (input: Record<string, unknown>) => routing.changeEmailRoutingForPlatform(admin, { tenantId: A.tenantId, reason: "WP-N native check", confirmation: input.action, ...input }, { requestId: `wpn-${suffix}` });
  const codeOf = (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error as { code?: string })?.code ?? (error instanceof Error ? error.message : String(error)));
  const composer = (extra: Record<string, unknown> = {}) => ({ channel: "EMAIL", recipient: "asha@pupil.example", subject: "Your enquiry", body: "Thanks for your enquiry.", sourceType: "MANUAL", sourceId: leadId, entityType: "LEAD", entityId: leadId, expandSnippets: true, ...extra });

  // ---- LEGACY by default: no row, every email goes to B10 ----
  await queue(A.tenantId, userA, composer());
  assert.deepEqual((await rows(A.tenantId)).map(r => r.dispatcher), ["LEGACY"], tag("missing route row = LEGACY"));
  ok(tag("a workspace with no route row still gets LEGACY rows"));

  // ---- readiness refusals: B has no domain, sender, configuration sets, credits ----
  const detailB = await routing.getEmailRoutingDetailForPlatform(admin, B);
  assert.equal(detailB.readiness.ready, false);
  for (const code of ["FEATURE_DISABLED_EMAIL", "DOMAIN_UNVERIFIED", "CONFIGURATION_SET_NOT_READY", "SENDER_NOT_READY", "CREDIT_ACCOUNT_MISSING"]) assert.ok(detailB.readiness.blockers.includes(code as never), tag(`B blocker ${code}`));
  assert.equal(await codeOf(routing.changeEmailRoutingForPlatform(admin, { tenantId: B, action: "START_CANARY", reason: "should fail", confirmation: "START_CANARY", expectedVersion: 0, canary: { percent: 10, userIds: [], sources: [] } })), "NOT_READY");
  assert.equal(await codeOf(routing.changeEmailRoutingForPlatform({ id: A.adminUserId, isPlatformAdmin: true }, { tenantId: A.tenantId, action: "START_CANARY", reason: "forged admin", confirmation: "START_CANARY", expectedVersion: 0, canary: { percent: 10, userIds: [], sources: [] } })), "FORBIDDEN");
  ok(tag("not ready (domain, sets, sender, credits, features) refuses START_CANARY; a forged platform flag is refused by the saved-membership check"));

  // ---- START_CANARY on A: the composer (source MANUAL) is in the canary, case acknowledgements are not ----
  const started = await change({ action: "START_CANARY", expectedVersion: 0, canary: { percent: 0, userIds: [], sources: ["MANUAL"] } });
  assert.equal(started.routing.state, "SES_CANARY");
  assert.equal(await codeOf(change({ action: "MOVE_TO_SES", expectedVersion: 1 })), "CANARY_UNHEALTHY", tag("no accepted canary message yet"));
  const canaryRow = await queue(A.tenantId, userA, composer());
  assert.equal((canaryRow as { dispatcher?: string }).dispatcher, "COMM_SERVICE");
  await queue(A.tenantId, systemActor(A.tenantId), { channel: "EMAIL", recipient: "asha@pupil.example", subject: "We received your case", body: "Case received.", sourceType: "CASE_AUTO_ACK", entityType: "CASE", entityId: "case-1" });
  assert.deepEqual([await count(A.tenantId, "COMM_SERVICE"), await count(A.tenantId, "LEGACY")], [1, 2], tag("canary: MANUAL routed, CASE_AUTO_ACK stayed LEGACY"));
  ok(tag("Super Admin START_CANARY (audited); canary by source routes the composer to COMM_SERVICE and leaves the rest LEGACY; MOVE_TO_SES refused until the canary is healthy"));

  // The canary message is accepted (as the communications service would record it).
  await db.query(`update "CommunicationOutbox" set status = 'SENT', "acceptedAt" = now(), "sentAt" = now() where "tenantId" = $1 and dispatcher = 'COMM_SERVICE'`, [A.tenantId]);
  assert.equal(await codeOf(change({ action: "MOVE_TO_SES", expectedVersion: 0 })), "ROUTE_CHANGED", tag("stale version refused"));
  const moved = await change({ action: "MOVE_TO_SES", expectedVersion: 1 });
  assert.equal(moved.routing.state, "SES");
  const window = new Date(moved.routing.legacyRollbackUntil!).getTime() - new Date(moved.routing.sesSince!).getTime();
  assert.equal(window, 14 * 86_400_000, tag("rollback window is 14 days"));
  ok(tag("MOVE_TO_SES with a healthy canary; legacyRollbackUntil = sesSince + 14 days"));

  // ---- On SES: every legacy entry point writes COMM_SERVICE rows; WhatsApp stays LEGACY ----
  const legacyBefore = await count(A.tenantId, "LEGACY");
  const commBefore = await count(A.tenantId, "COMM_SERVICE");
  await queue(A.tenantId, userA, composer()); // legacy composer
  await queue(A.tenantId, { id: A.adminUserId, tenantId: A.tenantId }, { channel: "EMAIL", recipient: "asha@pupil.example", subject: "Next steps", body: "Your next steps.", sourceType: "AUTOMATION", sourceId: leadId, entityType: "LEAD", entityId: leadId, emailIntent: { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates" } });
  // Owner decision 14 Dec 2026 (supersedes Q8 for sending): marketing no longer needs recorded consent; the
  // lead's Do not Email flag refuses instead (this replaces the old CONSENT_REQUIRED expectation).
  await db.query(`update "Lead" set "doNotEmail" = true where "tenantId" = $1 and id = $2`, [A.tenantId, leadId]);
  const marketingStep = await queue(A.tenantId, { id: A.adminUserId, tenantId: A.tenantId }, { channel: "EMAIL", recipient: "asha@pupil.example", subject: "Open day", body: "Join our open day.", sourceType: "AUTOMATION", sourceId: leadId, entityType: "LEAD", entityId: leadId });
  assert.equal((marketingStep as { status: string; refusal: string }).refusal, "DO_NOT_EMAIL", tag("a journey marketing step to a Do not Email lead is refused at intent (SUPPRESSED result, no row)"));
  await db.query(`update "Lead" set "doNotEmail" = false where "tenantId" = $1 and id = $2`, [A.tenantId, leadId]);
  await queue(A.tenantId, systemActor(A.tenantId), { channel: "EMAIL", recipient: "asha@pupil.example", subject: "We received your case", body: "Case received.", sourceType: "CASE_AUTO_ACK", entityType: "CASE", entityId: "case-2" });
  await queue(A.tenantId, { id: A.adminUserId, tenantId: A.tenantId }, { channel: "EMAIL", recipient: "staff@acme-team.example", subject: "Scheduled CRM report: leads", body: "Report attached as a link.", sourceType: "REPORT_SCHEDULE", sourceId: "schedule-1" });
  const deliveryId = `rep_${suffix}`;
  await db.query(`insert into "ReportEmailDelivery" (id, "tenantId", "reportKey", recipients, subject, body, format, status) values ($1, $2, 'leads', $3, 'Weekly report', '"Report body"'::jsonb, 'LINK', 'PENDING')`, [deliveryId, A.tenantId, ["one@acme-team.example", "two@acme-team.example"]]);
  await comms.processCommunicationOutbox(25, new Date());
  await comms.processCommunicationOutbox(25, new Date()); // a second tick queues nothing twice
  await queue(A.tenantId, userA, { channel: "WHATSAPP", recipient: "+919876543210", body: "Hello", sourceType: "MANUAL", entityType: "LEAD", entityId: leadId });
  const after = (await rows(A.tenantId)).slice(-0);
  const comm = after.filter(r => r.dispatcher === "COMM_SERVICE");
  assert.equal(comm.length - commBefore, 6, tag("composer + automation + case ack + report schedule + 2 report delivery recipients"));
  assert.deepEqual(comm.slice(commBefore).map(r => [r.sourceType, r.entryPoint, r.category, r.consentPurposeKey]), [
    ["COMM_INDIVIDUAL", "INDIVIDUAL", "BUSINESS_COMMUNICATION", "business_updates"],
    ["COMM_WORKFLOW", "WORKFLOW", "BUSINESS_COMMUNICATION", "business_updates"],
    ["COMM_WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["COMM_WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["COMM_WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
    ["COMM_WORKFLOW", "WORKFLOW", "TRANSACTIONAL", "transactional"],
  ], tag("entry points, categories and purposes"));
  const legacyNew = after.filter(r => r.dispatcher === "LEGACY").slice(legacyBefore);
  assert.deepEqual(legacyNew.map(r => r.channel), ["WHATSAPP"], tag("no new LEGACY email row on SES; WhatsApp still LEGACY"));
  assert.equal((await db.query(`select status from "ReportEmailDelivery" where id = $1`, [deliveryId])).rows[0].status, "SENT");
  ok(tag("on SES: composer, automation step, case acknowledgement, report schedule and the report delivery queue all wrote dispatcher=COMM_SERVICE rows (idempotent across ticks); WhatsApp stays LEGACY"));

  // ---- LEGACY workspace B still gets LEGACY rows; the B10 claim-time WP-H check ----
  const bUser = { id: `admin_${B}`, tenantId: B };
  await queue(B, bUser, { channel: "EMAIL", recipient: "parent@family.example", subject: "Hello", body: "Hello from B", sourceType: "MANUAL" });
  assert.deepEqual((await rows(B)).map(r => [r.dispatcher, r.status]), [["LEGACY", "QUEUED"]], tag("LEGACY workspace: LEGACY row"));
  await prefs.mirrorLegacySuppression({ tenantId: B, address: "parent@family.example", legacyReason: "UNSUBSCRIBE", source: "LEGACY_ADMIN", createdBy: bUser.id });
  await comms.processCommunicationOutbox(25, new Date());
  const bRow = (await rows(B))[0];
  assert.deepEqual([bRow.status, bRow.error], ["SUPPRESSED", "SUPPRESSED"], tag("a suppression added after enqueue stops the LEGACY row at claim"));
  ok(tag("LEGACY workspace keeps LEGACY rows; the B10 worker rechecks WP-H at claim and suppresses (no provider contact)"));

  // ---- P3 WP-3K hold on the legacy path (workspace C) ----
  const cUser = { id: `admin_${C}`, tenantId: C };
  await queue(C, cUser, { channel: "SMS", recipient: "+919812345678", body: "Queued before the pause", sourceType: "MANUAL" });
  await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", state, "observedState") values ($1, 'TENANT', 'TENANT', 'PAUSED', 'PAUSED')`, [C]);
  await queue(C, cUser, { channel: "EMAIL", recipient: "x@family.example", subject: "S", body: "B", sourceType: "MANUAL" });
  await queue(C, cUser, { channel: "SMS", recipient: "+919812345679", body: "Queued during the pause", sourceType: "MANUAL" });
  const cRows = await rows(C);
  // Coordinator ruling (P2 LEDGER, WP-N entry; implemented with the do-not-contact flags): PAUSED is an EMAIL
  // reputation state, so it holds email only; SMS/WhatsApp are queued and claimed as usual.
  assert.deepEqual(cRows.map(r => `${r.channel}:${r.status}`), ["SMS:QUEUED", "EMAIL:SUPPRESSED", "SMS:QUEUED"], tag("PAUSED: a new email is recorded SUPPRESSED; SMS is not held"));
  const reason = (await db.query(`select "providerPayload" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "eventType" = 'SUPPRESSED'`, [C])).rows[0].providerPayload;
  assert.deepEqual(reason, { reason: "REPUTATION_PAUSED" });
  await comms.processCommunicationOutbox(25, new Date());
  const smsAttempts = (await db.query(`select attempts from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' order by "createdAt"`, [C])).rows.map(r => Number(r.attempts));
  assert.ok(smsAttempts.length === 2 && smsAttempts.every(value => value >= 1), tag("PAUSED: queued SMS rows are claimed (email only is held)"));
  await db.query(`update "CommunicationSendingState" set state = 'RESTRICTED', "observedState" = 'RESTRICTED' where "tenantId" = $1`, [C]);
  const held = await queue(C, cUser, { channel: "EMAIL", recipient: "y@family.example", subject: "Offer", body: "Offer", sourceType: "AUTOMATION" });
  const sent = await queue(C, cUser, { channel: "EMAIL", recipient: "y@family.example", subject: "Reply", body: "Reply", sourceType: "MANUAL" });
  assert.deepEqual([(held as { status: string }).status, (sent as { status: string }).status], ["SUPPRESSED", "QUEUED"], tag("RESTRICTED: marketing held, business queued"));
  // A marketing row queued before the restriction is held at claim (pushed back), not sent.
  await db.query(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, payload, status, "nextAttemptAt", "sourceType", "createdAt", "updatedAt", dispatcher) values ($1, $2, 'EMAIL', 'z@family.example', 'S', 'B', '{}', 'QUEUED', now() - interval '1 minute', 'MARKETING_CAMPAIGN', now(), now(), 'LEGACY')`, [`held_${suffix}`, C]);
  const tick = await comms.processCommunicationOutbox(25, new Date());
  assert.deepEqual(tick.processed.find(p => p.id === `held_${suffix}`), { id: `held_${suffix}`, status: "HELD", reason: "REPUTATION_RESTRICTED" });
  const heldRow = (await db.query(`select status, attempts, "nextAttemptAt" > now() + interval '4 minutes' as later from "CommunicationOutbox" where id = $1`, [`held_${suffix}`])).rows[0];
  assert.deepEqual(heldRow, { status: "QUEUED", attempts: 0, later: true });
  ok(tag("WP-3K: PAUSED holds every legacy EMAIL at enqueue (SUPPRESSED REPUTATION_PAUSED) and claim, never SMS/WhatsApp; RESTRICTED holds marketing email only (enqueue and claim)"));

  // ---- The daily job: the window ends -> BLOCKED ----
  await db.query(`update "TenantEmailRouting" set "sesSince" = now() - interval '15 days', "legacyRollbackUntil" = now() - interval '1 day' where "tenantId" = $1`, [A.tenantId]);
  await db.query(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, payload, status, "nextAttemptAt", "sourceType", "createdAt", "updatedAt", dispatcher) values ($1, $2, 'EMAIL', 'late@pupil.example', 'S', 'B', '{}', 'QUEUED', now() + interval '1 hour', 'MANUAL', now(), now(), 'LEGACY')`, [`leftover_${suffix}`, A.tenantId]);
  const job = await routing.processEmailRoutingRollbackExpiry();
  assert.ok(job.blocked >= 1 && job.failed === 0, tag(`job blocked ${job.blocked}`));
  const blocked = (await db.query(`select state, version, "blockedAt" is not null as at from "TenantEmailRouting" where "tenantId" = $1`, [A.tenantId])).rows[0];
  assert.deepEqual(blocked, { state: "BLOCKED", version: 3, at: true });
  assert.deepEqual((await routing.processEmailRoutingRollbackExpiry()).blocked, 0, tag("idempotent"));
  const audits = (await db.query(`select action, "actorType", "actorLabel", channel from "PlatformAuditLog" where "targetTenantId" = $1 and action like 'COMMUNICATION_EMAIL_ROUTING_%' order by "occurredAt", id`, [A.tenantId])).rows;
  assert.deepEqual(audits.map(r => r.action), ["COMMUNICATION_EMAIL_ROUTING_CHANGED", "COMMUNICATION_EMAIL_ROUTING_CHANGED", "COMMUNICATION_EMAIL_ROUTING_BLOCKED"]);
  assert.deepEqual([audits[2].actorType, audits[2].actorLabel, audits[2].channel], ["SYSTEM", "communications-email-routing", "JOB"]);
  const notices = (await db.query(`select "tenantId", "userId" from "Notification" where data->>'kind' = 'COMMUNICATION_EMAIL_ROUTING_BLOCKED' and (data->>'tenantId') = $1 order by "tenantId" nulls last`, [A.tenantId])).rows;
  assert.deepEqual(notices.map(n => n.userId).sort(), [A.adminUserId, platformUser].sort(), tag("tenant admin and platform admin notified"));
  ok(tag("daily job: expired window -> BLOCKED (version +1), audited as SYSTEM job, tenant and platform admins notified, rerun no-op"));

  // ---- BLOCKED refuses the legacy email connector; WhatsApp/SMS untouched ----
  const tenantAdmin = { id: A.adminUserId, tenantId: A.tenantId, isTenantAdmin: true };
  assert.equal(await codeOf(asTenant(A.tenantId, A.adminUserId, () => comms.upsertCommunicationProviderForTenant(tenantAdmin, { channel: "EMAIL", providerType: "GENERIC_HTTP", name: "Old mail", config: { endpointUrl: "https://mail.example.test/send" } }))), "LEGACY_EMAIL_CONNECTOR_BLOCKED");
  assert.equal(await codeOf(asTenant(A.tenantId, A.adminUserId, () => comms.upsertCommunicationProviderForTenant(tenantAdmin, { channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "WA", config: { endpointUrl: "https://wa.example.test/send" } }))), "OK");
  await db.query(`update "CommunicationOutbox" set "nextAttemptAt" = now() - interval '1 minute' where id = $1`, [`leftover_${suffix}`]);
  await comms.processCommunicationOutbox(25, new Date());
  const leftover = (await db.query(`select status, error, attempts from "CommunicationOutbox" where id = $1`, [`leftover_${suffix}`])).rows[0];
  assert.deepEqual(leftover, { status: "FAILED", error: "LEGACY_EMAIL_CONNECTOR_BLOCKED", attempts: 0 }, tag("a leftover LEGACY email row is refused at claim"));
  const newRow = await queue(A.tenantId, userA, composer());
  assert.equal((newRow as { dispatcher: string; status: string }).dispatcher, "COMM_SERVICE", tag("new email still goes through the intent path"));
  assert.equal(await codeOf(change({ action: "ROLLBACK", expectedVersion: 3 })), "ROLLBACK_WINDOW_CLOSED");
  const campaignsEngine = await withTransaction({ id: "", tenantId: A.tenantId }, tx => routing.campaignEmailEngineForTenant(tx, A.tenantId));
  assert.equal(campaignsEngine, "COMM_V1", tag("P3 hook: campaigns follow the route"));
  ok(tag("BLOCKED: email connector refused (stable code), WhatsApp connector saved, leftover LEGACY email row FAILED at claim without provider contact, new email COMM_SERVICE, rollback refused, campaign engine COMM_V1"));

  // ---- Emergency rollback within the window (fresh workspace D) ----
  const D = await seedSendableTenant(db, { tenantId: `wpnd_${suffix}`, domain: `delta-${suffix}.example` });
  const changeD = (input: Record<string, unknown>) => routing.changeEmailRoutingForPlatform(admin, { tenantId: D.tenantId, reason: "WP-N rollback drill", confirmation: input.action, ...input });
  await changeD({ action: "START_CANARY", expectedVersion: 0, canary: { percent: 100, userIds: [], sources: [] } });
  const dCanary = await queue(D.tenantId, systemActor(D.tenantId), { channel: "EMAIL", recipient: "ops@delta-team.example", subject: "Case", body: "Case", sourceType: "CASE_AUTO_ACK" });
  assert.equal((dCanary as { dispatcher: string }).dispatcher, "COMM_SERVICE");
  await db.query(`update "CommunicationOutbox" set status = 'SENT', "acceptedAt" = now(), "sentAt" = now() where "tenantId" = $1 and dispatcher = 'COMM_SERVICE'`, [D.tenantId]);
  await changeD({ action: "MOVE_TO_SES", expectedVersion: 1 });
  const rolled = await changeD({ action: "ROLLBACK", expectedVersion: 2 });
  assert.equal(rolled.routing.state, "LEGACY");
  await queue(D.tenantId, systemActor(D.tenantId), { channel: "EMAIL", recipient: "ops@delta-team.example", subject: "Case", body: "Case", sourceType: "CASE_AUTO_ACK" });
  assert.equal((await rows(D.tenantId)).at(-1)!.dispatcher, "LEGACY", tag("after rollback new email is LEGACY again"));
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE'`, [D.tenantId])).rows[0].n, 1, tag("the routed message stays COMM_SERVICE (never re-sent by B10)"));
  ok(tag("emergency rollback within the window: new email LEGACY, earlier routed rows stay COMM_SERVICE"));

  await cleanup(db, [A.tenantId, B, C, D.tenantId], platformUser, platformRole);
}

async function cleanup(db: Client, tenants: string[], platformUser: string, platformRole: string) {
  await db.query(`delete from "Notification" where "tenantId" = any($1) or "userId" = $2`, [tenants, platformUser]);
  for (const t of tenants) await db.query(`delete from "Tenant" where id = $1`, [t]).catch(() => undefined);
  await db.query(`delete from "PlatformAdmin" where "userId" = $1`, [platformUser]).catch(() => undefined);
  await db.query(`delete from "User" where id = $1`, [platformUser]).catch(() => undefined);
  await db.query(`delete from "Role" where id = $1`, [platformRole]).catch(() => undefined);
}

async function main() {
  const root = storageRoot();
  mkdirSync(root, { recursive: true });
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

    const pre = buildTree(false);
    const boot = migrate(pre, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const before = hardened();
    assert.deepEqual(before.failures, []);
    assert.equal(before.last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    ok(`chain below 0195 bootstrapped (asserted URLs${SKIP.size ? `; skipped ${[...SKIP].join(", ")}` : ""}) and hardened: HARDENED`);

    const up = buildTree(true);
    const upgrade = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0195 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0195 keeps the database HARDENED");
    assert.match(after.check20 ?? "", /^ok\s+owner keeps SELECT and UPDATE/, "check 20 passes");
    const again = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    ok("0195 applied by the non-superuser owner; still HARDENED (check 20 ok); rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      await schemaChecks(db);
      ok("schema: forced RLS, SELECT-only policy, no PUBLIC/comm_service grant, invoker trigger ENABLE ALWAYS; every illegal transition, version bump, shape and BLOCKED finality enforced in the database");
      await createRuntimeLogin(db);
      await rlsChecks(db);
      ok("restricted runtime login: reads only its own workspace's route, can't write any, nothing without a workspace");
    });

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL;
    assertTarget(process.env.DATABASE_URL);
    Object.assign(process.env, {
      DATABASE_POOL_MAX: "8", REDIS_URL: "", FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), ENFORCE_TENANT_RLS: "false",
    });
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "wpna", keys: { wpna: randomBytes(32) }, legacyV1: randomBytes(32).toString("hex") }));
    const { getPool, getRuntimePool, closePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "false"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "true"));
    } finally {
      await closePool().catch(() => undefined);
    }
    const files = existsSync(join(root, "tenants")) ? readdirSync(join(root, "tenants")).filter(dir => dir.startsWith("wpn")) : [];
    for (const dir of files) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
    console.log(`PASS: WP-N email routing native check, ${step} checks, both ENFORCE_TENANT_RLS modes. Nothing sent; no AWS; no secret printed.`);
  } finally {
    for (const database of [...createdDatabases].reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
