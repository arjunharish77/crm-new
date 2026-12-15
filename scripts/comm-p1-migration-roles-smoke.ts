// Communications P1 WP-2/WP-4: migrations 0171/0172 and the comm_service ops SQL in BOTH database
// worlds, on generated databases and roles (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser; never
// production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:5432/postgres PSQL_PATH=... npx tsx scripts/comm-p1-migration-roles-smoke.ts
//
// World A, migrated BEFORE the restricted-login release: the app login is a superuser and runs the
//   whole chain. The ops SQL makes the service READY. Then deploy/vps/sql/harden-db-roles.sql (the
//   production file): the CRM login loses its comm read access until the ops SQL runs again, which
//   it detects (NOT READY) and repairs (READY). A `comm` left with another owner (what the
//   production bootstrap shape leaves with crm_bootstrap) is realigned to the migration owner. The
//   G2 §7 probe passes; a later migration's typical `comm` DDL works as the owner.
// World B, migrated AFTER the release: the chain up to 0170 (a copy of the pre-P1 tree), hardened,
//   then 0171/0172 applied by `db-migrate-local.js --upgrade` as the non-superuser owner (no
//   CREATEROLE), in both orders:
//     B2 migration first, ops SQL afterwards (generated role name);
//     B1 role first: the ops SQL creates the real-named `comm_service` before the migration, and the
//        migration itself applies the grants (READY without running the ops SQL again).
//   The database stays HARDENED (check-db-roles.sql) after the owner's migration.
// Review M-3 (migration 0183): in every world the comm.attempt claim fence is owned by the migration
// owner and works when that owner has no BYPASSRLS (it owns the public message tables, whose row
// security is not forced): the G2 probe (scripts/lib/comm-service-db-probe.ts) proves, as the service
// role, that the current claim is accepted and a stale generation, another claim, an expired lease and
// a non-SENDING row are refused, that the service still can't read public tables, and that the
// service's own readiness check passes; check 19 of comm-service-role-check.sql (READY) pins it.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { checkVerdict, probeCommServiceDatabase, runOpsSql } from "./lib/comm-service-db-probe";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const P1_MIGRATIONS = ["0171_communication_lifecycle_platform_intents.sql", "0172_comm_service_schema.sql"];
// The pre-P1 tree stops before 0171: later P1 migrations (e.g. 0176's policies on the 0171 table,
// 0177's indexes on schema comm) depend on 0171/0172 and are applied by the owner's --upgrade too.
const isP1OrLater = (file: string) => /^\d{4}_/.test(file) && Number(file.slice(0, 4)) >= 171;
// WP-12A: also asserted applied by the non-superuser owner in world B.
const OWNER_APPLIED = [...P1_MIGRATIONS, "0176_platform_intent_tenant_invite_policies.sql", "0178_comm_projection_discovery_indexes.sql", "0183_comm_attempt_claim_fence.sql"];

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  url.pathname = "/postgres";
  return url;
}
const hex = randomBytes(4).toString("hex");
const urlFor = (user: string | null, password: string | null, database: string) => {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};

type World = { tag: string; db: string; other: string; app: string; owner: string; boot: string; pw: { old: string; app: string; owner: string } };
const world = (tag: string): World => ({
  tag, db: `commp1_${tag}_${hex}`, other: `commp1_other_${tag}_${hex}`, app: `commp1_app_${tag}_${hex}`, owner: `commp1_owner_${tag}_${hex}`, boot: `commp1_boot_${tag}_${hex}`,
  pw: { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex") },
});
const adminRole = `commp1_admin_${hex}`; // stands in for crm_admin in check-db-roles.sql check 19
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
let preP1Tree: string | undefined;

// A copy of the pre-P1 tree: the runner, its helpers and every migration up to 0170.
function buildPreP1Tree() {
  const tree = mkdtempSync(join(tmpdir(), "comm-p1-pre-"));
  mkdirSync(join(tree, "scripts"));
  mkdirSync(join(tree, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(tree, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (file.endsWith(".sql") && !isP1OrLater(file)) copyFileSync(join(ROOT, "migrations", file), join(tree, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(tree, link));
  return tree;
}

function migrate(w: World, direct: string, opts: { upgrade: boolean; preP1?: boolean }) {
  const cwd = opts.preP1 ? preP1Tree! : ROOT;
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(opts.upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: urlFor(w.app, opts.upgrade ? w.pw.app : w.pw.old, w.db), DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}
function psqlFile(w: World, file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, w.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(join(ROOT, "deploy/vps/sql", file), "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function harden(w: World) {
  const result = psqlFile(w, "harden-db-roles.sql", { app_role: w.app, owner_role: w.owner, bootstrap_role: w.boot, cluster_dbs: w.other, website_db: "", website_role: "" },
    `\\set app_password '${w.pw.app}'\n\\set owner_password '${w.pw.owner}'\n`);
  assert.equal(result.status, 0, `harden-db-roles.sql (${w.tag}) failed: ${result.stderr}`);
  for (const secret of [w.pw.app, w.pw.owner]) assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
}
function hardened(w: World) {
  const result = psqlFile(w, "check-db-roles.sql", { app_role: w.app, owner_role: w.owner, admin_role: adminRole, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter((line) => line.startsWith("FAIL")) };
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
async function setup(admin: Client, w: World, preP1: boolean) {
  await admin.query(`create role "${w.app}" login superuser bypassrls password '${w.pw.old}'`);
  createdRoles.push(w.app, w.owner, w.boot);
  await admin.query(`create database "${w.other}"`);
  createdDatabases.push(w.other);
  await admin.query(`create database "${w.db}" owner "${w.app}"`);
  createdDatabases.push(w.db);
  const result = migrate(w, urlFor(w.app, w.pw.old, w.db), { upgrade: false, preP1 });
  assert.equal(result.status, 0, `bootstrap migration (${w.tag}) failed: ${result.stderr.slice(-2000)}`);
  for (const id of P1_MIGRATIONS) assert.equal(new RegExp(`^Applied ${id}$`, "m").test(result.stdout), !preP1, `${id} ${preP1 ? "must not" : "must"} be applied in the ${w.tag} bootstrap`);
}
const commOwner = (client: Client) => client.query("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname='comm'").then((r) => r.rows[0]?.owner as string | undefined);
// Review M-3: who the claim fence runs as, and whether that role could read the message tables
// past row security (it must not need BYPASSRLS: it owns them and row security is not forced).
async function fenceOwner(client: Client) {
  const row = (await client.query(`select pg_get_userbyid(p.proowner) as owner, o.rolsuper as super, o.rolbypassrls as bypass,
      (select bool_and(t.relowner = p.proowner and not t.relforcerowsecurity) from pg_class t
        where t.oid in ('public."PlatformMessageIntent"'::regclass, 'public."CommunicationOutbox"'::regclass)) as "ownsTables"
    from pg_proc p join pg_roles o on o.oid = p.proowner where p.oid = 'comm.attempt_claim_fence()'::regprocedure`)).rows[0];
  return row as { owner: string; super: boolean; bypass: boolean; ownsTables: boolean };
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  let createdRealServiceRole = false;
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    if ((await admin.query("select 1 from pg_roles where rolname = 'comm_service'")).rowCount) {
      throw new Error("A role named comm_service already exists in this cluster; this smoke creates and drops it (order B1), so run it on a disposable cluster.");
    }
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map((row) => String(row.datname));
    await admin.query(`create role "${adminRole}" superuser`);
    createdRoles.push(adminRole);
    preP1Tree = buildPreP1Tree();

    // ---------------------------------------------------------------- World A
    const A = world("a");
    const svcA = `commp1_svc_a_${hex}`;
    createdRoles.push(svcA);
    await setup(admin, A, false);
    const adminA = urlFor(null, null, A.db);
    let applied = runOpsSql(adminA, "comm-service-role.sql", { service_role: svcA, app_role: A.app });
    assert.equal(applied.status, 0, `ops SQL (A, before hardening) failed: ${applied.stderr}`);
    assert.equal(checkVerdict(adminA, svcA, A.app).last, "READY", "world A before hardening");
    harden(A);
    assert.equal(hardened(A).last, "HARDENED");
    const afterHarden = checkVerdict(adminA, svcA, A.app);
    assert.equal(afterHarden.last, "NOT READY", "after hardening the CRM login has no comm read grant until the ops SQL runs again");
    assert.ok(afterHarden.failures.some((line) => line.includes("CRM login")), afterHarden.failures.join(" | "));
    await withClient(adminA, async (target) => {
      // The production bootstrap shape leaves comm with crm_bootstrap (harden-db-roles.sql moves only
      // public/auth): reproduce that by giving comm to the bootstrap-named role, then realign.
      await target.query(`create role "${A.boot}" nologin superuser`);
      await target.query(`alter schema comm owner to "${A.boot}"`);
      for (const table of ["attempt", "attempt_result", "provider_event_inbox", "service_heartbeat"]) await target.query(`alter table comm.${table} owner to "${A.boot}"`);
      for (const fn of ["stamp_recorded()", "stamp_heartbeat()", "append_only()", "attempt_claim_fence()"]) await target.query(`alter function comm.${fn} owner to "${A.boot}"`);
      assert.equal(await commOwner(target), A.boot);
      applied = runOpsSql(adminA, "comm-service-role.sql", { service_role: svcA, app_role: A.app });
      assert.equal(applied.status, 0, `ops SQL (A, after hardening) failed: ${applied.stderr}`);
      assert.match(applied.stderr, /now owned by .* \(the migration owner\)/);
      assert.equal(await commOwner(target), A.owner, "comm follows the migration owner");
      // M-3: the fence now runs as the non-superuser, NOBYPASSRLS owner, which owns the message tables.
      assert.deepEqual(await fenceOwner(target), { owner: A.owner, super: false, bypass: false, ownsTables: true }, "world A: the claim fence follows the migration owner");
      assert.equal(checkVerdict(adminA, svcA, A.app).last, "READY", "world A after hardening and the ops SQL");
      await withClient(urlFor(A.app, A.pw.app, A.db), async (app) => {
        for (const table of ["attempt", "attempt_result", "provider_event_inbox", "service_heartbeat"]) await app.query(`select count(*) from comm.${table}`);
      });
      // What a later migration does to comm, as the non-superuser owner: new table + the grant function.
      await withClient(urlFor(A.owner, A.pw.owner, A.db), async (owner) => {
        await owner.query("begin");
        await owner.query("create table comm.p1_future_probe (id text primary key)");
        await owner.query("alter table comm.p1_future_probe enable row level security");
        await owner.query("alter table comm.p1_future_probe force row level security");
        await owner.query("alter table comm.attempt add column p1_future_probe text");
        await owner.query("select public.comm_admin_grant_service_role($1)", [svcA]);
        await owner.query("select public.comm_admin_grant_crm_reader($1)", [A.app]);
        await owner.query("rollback");
        // The owner can't create roles (no CREATEROLE): why comm_service lives in the ops SQL.
        await assert.rejects(owner.query("create role commp1_never"), (error: unknown) => (error as { code?: string }).code === "42501");
      });
      await probeCommServiceDatabase({ admin: target, adminUrl: adminA, serviceRole: svcA, readerRole: A.app, applyOpsSql: false, label: "world A: migrated as a superuser, then hardened" });
    });
    const upgradeA = migrate(A, urlFor(A.owner, A.pw.owner, A.db), { upgrade: true });
    assert.equal(upgradeA.status, 0, `--upgrade as the owner (A) failed: ${upgradeA.stderr.slice(-2000)}`);
    assert.equal(hardened(A).last, "HARDENED");

    // ---------------------------------------------------------------- World B2: migration first
    const B2 = world("b2");
    const svcB2 = `commp1_svc_b2_${hex}`;
    createdRoles.push(svcB2);
    await setup(admin, B2, true);
    harden(B2);
    assert.equal(hardened(B2).last, "HARDENED");
    const upgradeB2 = migrate(B2, urlFor(B2.owner, B2.pw.owner, B2.db), { upgrade: true });
    assert.equal(upgradeB2.status, 0, `0171/0172 as the non-superuser owner (B2) failed: ${upgradeB2.stderr.slice(-3000)}`);
    for (const id of OWNER_APPLIED) assert.match(upgradeB2.stdout, new RegExp(`^Applied ${id}$`, "m"));
    const hardenedB2 = hardened(B2);
    assert.deepEqual(hardenedB2.failures, []);
    assert.equal(hardenedB2.last, "HARDENED", "the owner's migration keeps the database HARDENED");
    const adminB2 = urlFor(null, null, B2.db);
    await withClient(adminB2, async (target) => {
      assert.equal(await commOwner(target), B2.owner, "the owner's migration owns comm");
      const fnOwner = (await target.query("select pg_get_userbyid(proowner) as o from pg_proc where oid = 'public.comm_admin_grant_service_role(text)'::regprocedure")).rows[0].o;
      assert.equal(fnOwner, B2.owner);
      assert.deepEqual(await fenceOwner(target), { owner: B2.owner, super: false, bypass: false, ownsTables: true }, "world B2: the owner's migration owns the claim fence");
      // The CRM login got its read grant from the migration only if it is named crm_app; here it isn't,
      // so the ops SQL applies it (app_role) together with the service grants.
      await probeCommServiceDatabase({ admin: target, adminUrl: adminB2, serviceRole: svcB2, readerRole: B2.app, label: "world B2: hardened, 0171/0172 as the owner, then the ops SQL" });
    });
    const again = migrate(B2, urlFor(B2.owner, B2.pw.owner, B2.db), { upgrade: true });
    assert.equal(again.status, 0);
    for (const id of OWNER_APPLIED) assert.match(again.stdout, new RegExp(`^Skipped ${id}$`, "m"));

    // ---------------------------------------------------------------- World B1: role first (real name)
    const B1 = world("b1");
    await setup(admin, B1, true);
    harden(B1);
    const adminB1 = urlFor(null, null, B1.db);
    createdRoles.push("comm_service");
    createdRealServiceRole = true;
    applied = runOpsSql(adminB1, "comm-service-role.sql", { service_role: "comm_service", app_role: B1.app });
    assert.equal(applied.status, 0, `ops SQL before the migration (B1) failed: ${applied.stderr}`);
    assert.match(applied.stderr, /schema comm is not migrated yet/);
    const before = checkVerdict(adminB1, "comm_service", B1.app);
    assert.equal(before.last, "NOT READY");
    assert.ok(before.lines.some((line) => line.includes("not migrated yet")));
    const upgradeB1 = migrate(B1, urlFor(B1.owner, B1.pw.owner, B1.db), { upgrade: true });
    assert.equal(upgradeB1.status, 0, `0171/0172 as the owner with comm_service present (B1) failed: ${upgradeB1.stderr.slice(-3000)}`);
    assert.doesNotMatch(upgradeB1.stderr, /comm_service grants skipped/);
    await withClient(adminB1, async (target) => {
      // The migration itself granted comm_service; the CRM login (not named crm_app here) still needs
      // the ops SQL's reader grant, so check only the service side before running it.
      const verdictB1 = checkVerdict(adminB1, "comm_service", B1.app);
      const serviceFailures = verdictB1.failures.filter((line) => !line.includes("CRM login"));
      assert.deepEqual(serviceFailures, [], "the migration applied the service grants by itself");
      assert.ok((await target.query("select has_table_privilege('comm_service','comm.attempt','INSERT') as ok")).rows[0].ok);
      // An unsafe comm_service is skipped (warning) by the migration's grant step, never granted.
      await target.query("alter role comm_service inherit");
      await assert.rejects(target.query("select public.comm_admin_grant_service_role('comm_service')"), /COMM_SERVICE_ROLE_UNSAFE/);
      await target.query("alter role comm_service noinherit");
      assert.deepEqual(await fenceOwner(target), { owner: B1.owner, super: false, bypass: false, ownsTables: true }, "world B1: the owner's migration owns the claim fence");
      await probeCommServiceDatabase({ admin: target, adminUrl: adminB1, serviceRole: "comm_service", readerRole: B1.app, label: "world B1: hardened, comm_service first, then 0171/0172 as the owner" });
    });
    assert.equal(hardened(B1).last, "HARDENED");

    console.log("PASS: P1 migrations 0171/0172 (+0183 claim fence) + comm_service ops SQL in both worlds: (A) migrated as a superuser, READY, hardened, realigned/re-granted by the ops SQL, later-migration DDL as the owner, G2 §7 probe; (B2) pre-P1 chain hardened, 0171/0172/0183 applied by the non-superuser owner (no CREATEROLE), still HARDENED, ops SQL afterwards, probe; (B1) comm_service created first, the owner's migration granted it, probe. In all three the claim fence runs as the NOBYPASSRLS owner and accepts the current claim, refuses stale generation / other claim / expired lease / non-SENDING (platform and tenant), and the service's readiness check passes as the service role. No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) {
      if (role === "comm_service" && !createdRealServiceRole) continue;
      await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    }
    await admin.end();
    if (preP1Tree) rmSync(preP1Tree, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
