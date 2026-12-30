// Phase B B2-5: the restricted CRM database login, proven on a generated database with the real
// schema. Runs deploy/vps/sql/harden-db-roles.sql ITSELF (the file production runs) through psql.
// Creates and drops its own databases and roles from LOCAL_POSTGRES_ADMIN_URL (loopback only, never
// production); never touches the database in DATABASE_URL or the cluster's own databases.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:5432/postgres npx tsx scripts/db-restricted-login-smoke.ts
//
// 1. Today's production shape: the app login is SUPERUSER BYPASSRLS and owns the database and every
//    object (migrated with DATABASE_URL = DIRECT_DATABASE_URL = the app login), plus a seeded lead.
// 2. harden-db-roles.sql with generated passwords on stdin, as production's wrapper does.
// 3. As the app login, DDL, TEMP, superuser powers, SET ROLE and other databases are refused.
// 4. As the app login, every table and sequence, the helper functions, advisory locks and an
//    unscoped lead read/write (BYPASSRLS unchanged, D5) work.
// 5. Migrations run as the owner login and apply nothing; the app login is refused as a migration
//    login; a table the owner creates is usable by the app login (default privileges).
// 6. check-db-roles.sql ends with HARDENED. 7. A second run changes nothing. 8. The rollback restores
//    superuser and ownership, and hardening again works.
// The bootstrap-superuser case (POSTGRES_USER = crm_app, OID 10) can't be built in a shared cluster;
// it is rehearsed on a disposable cluster initialised with that user (docs/phase-b/reports/B2-3-4-5-report.md).
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Client } from "pg";

const SQL_DIR = "deploy/vps/sql";
const PSQL = process.env.PSQL_PATH || "psql";

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  url.pathname = "/postgres";
  return url;
}

const hex = randomBytes(5).toString("hex");
const names = {
  db: `phaseb_${hex}`,
  site: `phaseb_site_${hex}`, // stands in for the website database (unnatividya)
  other: `phaseb_other_${hex}`, // stands in for the cluster's `postgres` and `template1`
  app: `phaseb_app_${hex}`,
  owner: `phaseb_owner_${hex}`,
  boot: `phaseb_boot_${hex}`,
  admin: `phaseb_admin_${hex}`, // stands in for crm_admin in check 19 (superuser, no password)
  siteRole: `phaseb_siterole_${hex}`,
};
const passwords = {
  old: randomBytes(24).toString("hex"),
  app: randomBytes(24).toString("hex"),
  owner: randomBytes(24).toString("hex"),
  site: randomBytes(24).toString("hex"),
};

function urlFor(user: string | null, password: string | null, database: string) {
  const url = adminBaseUrl();
  if (user) url.username = user;
  if (password) url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}
const adminDbUrl = () => urlFor(null, null, names.db);
const appUrl = (password = passwords.app, database = names.db) => urlFor(names.app, password, database);
const ownerUrl = () => urlFor(names.owner, passwords.owner, names.db);

const hardenVars = () => ({ app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: names.site, website_role: names.siteRole });

function runSqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [adminDbUrl(), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([key, value]) => ["-v", `${key}=${value}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: preamble + readFileSync(`${SQL_DIR}/${file}`, "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}
function hardenWith(app: string, owner: string) {
  return runSqlFile("harden-db-roles.sql", hardenVars(), `\\set app_password '${app}'\n\\set owner_password '${owner}'\n`);
}
function harden() {
  const result = hardenWith(passwords.app, passwords.owner);
  assert.equal(result.status, 0, `harden-db-roles.sql failed: ${result.stderr}`);
  for (const secret of [passwords.app, passwords.owner]) assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), "psql output must never contain a password");
}
let preexistingDatabases: string[] = [];
function verdict() {
  // Databases that were already on this server (CI's own crm_ci, postgres) keep PUBLIC CONNECT: other
  // smokes use them. They are left out of check 17; databases this smoke creates are still checked.
  const result = runSqlFile("check-db-roles.sql", { app_role: names.app, owner_role: names.owner, admin_role: names.admin, ignore_dbs: preexistingDatabases.join(",") });
  assert.equal(result.status, 0, `check-db-roles.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter((line) => line.startsWith("FAIL")) };
}
function migrate(direct: string, upgrade: boolean) {
  return spawnSync(process.execPath, ["scripts/db-migrate-local.js", ...(upgrade ? ["--upgrade"] : [])], {
    env: { ...process.env, DATABASE_URL: appUrl(), DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString });
  // A connection ended by the server (e.g. the cleanup's DROP DATABASE ... WITH (FORCE)) must not crash
  // the process and hide the real failure; the next query reports it instead.
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function denied(client: Client, sql: string, label = sql) {
  await assert.rejects(client.query(sql), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "42501", `${label}: expected insufficient_privilege, got ${(error as Error).message}`);
    return true;
  }, `${label} must be refused`);
}
async function cannotConnect(connectionString: string, code: string, label: string) {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await assert.rejects(client.connect(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, code, `${label}: ${(error as Error).message}`);
    return true;
  }, label);
  await client.end().catch(() => undefined);
}

// Everything the hardening controls, minus password hashes (SCRAM salts differ on every run).
async function snapshot(admin: Client) {
  const queries = [
    `select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolcanlogin, rolinherit, rolconnlimit from pg_roles where rolname = any($1) order by 1`,
    `select datname, pg_get_userbyid(datdba), datacl::text from pg_database where datname = any($1) order by 1`,
    `select nspname, pg_get_userbyid(nspowner), nspacl::text from pg_namespace where nspname in ('public', 'auth') order by 1`,
    `select c.oid::regclass::text, pg_get_userbyid(c.relowner), c.relacl::text from pg_class c where c.relnamespace in ('public'::regnamespace, to_regnamespace('auth')) order by 1`,
    `select p.oid::regprocedure::text, pg_get_userbyid(p.proowner), p.proacl::text from pg_proc p where p.pronamespace in ('public'::regnamespace, to_regnamespace('auth')) order by 1`,
    `select pg_get_userbyid(defaclrole), defaclnamespace::regnamespace::text, defaclobjtype, defaclacl::text from pg_default_acl order by 1, 2, 3`,
    `select roleid::regrole::text, member::regrole::text from pg_auth_members m where member::regrole::text = any($1) or roleid::regrole::text = any($1) order by 1, 2`,
  ];
  const roles = [names.app, names.owner, names.boot, names.siteRole, names.admin];
  const databases = [names.db, names.site, names.other];
  const out: unknown[] = [];
  for (const sql of queries) {
    const params = sql.includes("pg_database") ? [databases] : sql.includes("$1") ? [roles] : [];
    out.push((await admin.query(sql, params)).rows);
  }
  return JSON.stringify(out);
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  const createdRoles: string[] = [];
  const createdDatabases: string[] = [];
  let target: Client | undefined;
  try {
    await admin.connect();
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map((row) => String(row.datname));
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) {
      throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser that can create and drop the test roles and databases.");
    }
    // 1. Today's production shape. Every identifier and password is generated hex, never input.
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${passwords.old}'`);
    createdRoles.push(names.app);
    // A server with `trust` host authentication (some local setups) accepts any password, so the
    // "old password stops working" check can only run where passwords are enforced (CI, production).
    const passwordsEnforced = await new Promise<boolean>((resolve) => {
      const probe = new Client({ connectionString: appUrl(`wrong-${randomUUID()}`, "postgres") });
      probe.on("error", () => undefined);
      probe.connect().then(() => { probe.end().catch(() => undefined); resolve(false); }, () => resolve(true));
    });
    await admin.query(`create role "${names.siteRole}" login password '${passwords.site}'`);
    createdRoles.push(names.siteRole);
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    createdRoles.push(names.owner, names.boot); // created by the SQL under test; dropped if present
    await admin.query(`create database "${names.site}" owner "${names.siteRole}"`);
    createdDatabases.push(names.site);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    const bootstrap = migrate(appUrl(passwords.old), false);
    assert.equal(bootstrap.status, 0, `bootstrap migration as the superuser app login failed: ${bootstrap.stderr.slice(-2000)}`);
    const tenantId = randomUUID();
    const objectId = randomUUID();
    await withClient(appUrl(passwords.old), async (client) => {
      assert.equal((await client.query(`select count(*)::int as n from pg_tables where schemaname = 'public' and tableowner <> current_user`)).rows[0].n, 0, "before hardening the app login owns every table");
      await client.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Phase B restricted login', now())`, [tenantId]);
      await client.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
      await client.query(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Seeded lead', now())`, [randomUUID(), tenantId, objectId]);
    });
    assert.equal(verdict().last, "NOT HARDENED");

    // 2. The production SQL file. First what it must refuse, changing nothing: the env-file
    // placeholders as passwords, and an open session of the app login (after the bootstrap rename it
    // would keep running as a superuser).
    for (const [app, owner] of [["replace-with-a-long-random-password", passwords.owner], [passwords.app, "replace-with-openssl-rand-hex-24"]]) {
      const refused = hardenWith(app, owner);
      assert.notEqual(refused.status, 0, "placeholder passwords must be refused");
      assert.match(refused.stderr, /placeholders/);
    }
    await withClient(appUrl(passwords.old), async () => {
      const refused = hardenWith(passwords.app, passwords.owner);
      assert.notEqual(refused.status, 0, "an open app session must block the hardening");
      assert.match(refused.stderr, /session\(s\) of .* are open/);
    });
    assert.equal(verdict().last, "NOT HARDENED", "the refused runs changed nothing");
    harden();
    if (passwordsEnforced) await cannotConnect(appUrl(passwords.old), "28P01", "the app login's old password stops working");
    else console.log("NOTE: this server trusts host logins without a password; the old-password check was skipped (it runs in CI).");

    // 3. Refused as the app login.
    await withClient(appUrl(), async (app) => {
      assert.equal((await app.query("select current_setting('is_superuser') as s")).rows[0].s, "off");
      for (const sql of [
        "create table phaseb_x (id int)",
        "create temp table phaseb_t (id int)",
        'alter table "Lead" add column phaseb_z int',
        'drop table "Lead"',
        'truncate "Lead"',
        "create schema phaseb_s",
        "create function public.phaseb_f() returns int language sql as 'select 1'",
        "create role phaseb_r",
        "copy (select 1) to program 'true'",
        "select pg_read_file('postgresql.conf')",
        "alter system set work_mem = '1MB'",
        `set role "${names.owner}"`,
        'update "PlatformAuditLog" set action = action',
        'delete from "PlatformAuditLog"',
        `insert into "SchemaMigration" (id, checksum, status) values ('9999_forged.sql', 'x', 'APPLIED')`,
        'delete from "SchemaMigration"',
      ]) await denied(app, sql);
      assert.ok((await app.query('select count(*)::int as n from "SchemaMigration"')).rows[0].n > 100, "the app login still reads the migration ledger");
    });
    await cannotConnect(appUrl(passwords.app, names.site), "42501", "the app login can't connect to the website database");
    await cannotConnect(appUrl(passwords.app, names.other), "42501", "the app login can't connect to other databases");
    await withClient(urlFor(names.siteRole, passwords.site, names.site), async (site) => {
      assert.equal((await site.query("select current_database() as d")).rows[0].d, names.site, "the website login keeps CONNECT on its database");
    });

    // 4. Allowed as the app login.
    await withClient(appUrl(), async (app) => {
      const tables = await app.query(`select c.oid, c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')`);
      assert.ok(tables.rowCount && tables.rowCount > 200, "the real schema is present");
      // Review M-5: the same list as APPEND_ONLY_TABLES in scripts/db-migrate-local.js (tests/append-only-lists.test.ts).
      const appendOnly = new Set(["PlatformAuditLog", "SecretAccess", "CommunicationCreditEntry", "MarketingCampaignVersion", "MarketingCampaignVariant", "CommunicationConsentEvent", "CommunicationPurposeBasisChange", "MarketingCampaignAudienceDefinition", "MarketingCampaignAudienceSnapshotMember", "MarketingCampaignAudienceExclusion", "CommunicationSendingStateEvent", "MarketingCampaignRunEvent", "LeadContactFlagChange", "CommunicationLinkCatalogue", "CommunicationRoutingRuleVersion", "CommunicationDomainCheck", "CommissionLedger", "GamificationPointsLedger", "PortalPaymentLedger", "PortalReceipt"]);
      for (const table of tables.rows) {
        const privileges = table.relname === "SchemaMigration" ? ["SELECT"] : appendOnly.has(table.relname) ? ["SELECT", "INSERT"] : ["SELECT", "INSERT", "UPDATE", "DELETE"];
        for (const privilege of privileges) {
          assert.ok((await app.query("select has_table_privilege(current_user, $1::oid, $2) as ok", [table.oid, privilege])).rows[0].ok, `${privilege} on ${table.relname}`);
        }
      }
      for (const sequence of (await app.query(`select c.oid::regclass::text as name from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'`)).rows) {
        await app.query("select nextval($1::regclass)", [sequence.name]);
      }
      assert.equal((await app.query("select public.crm_lead_status_category($1, 'converted') as c", [tenantId])).rows[0].c, "CONVERTED");
      await app.query("select auth.jwt()");
      await app.query("begin");
      await app.query("select pg_advisory_xact_lock(1)");
      await app.query("commit");
      // No tenant context set: BYPASSRLS still applies (D5; RLS enforcement is phase F).
      await app.query(`insert into "Lead" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Written by the restricted login', now())`, [randomUUID(), tenantId, objectId]);
      assert.equal((await app.query(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId])).rows[0].n, 2);
    });

    // 5. Migrations with the separate owner credential.
    target = new Client({ connectionString: adminDbUrl() });
    target.on("error", () => undefined);
    await target.connect();
    const ledgerBefore = (await target.query(`select count(*)::int as n from "SchemaMigration"`)).rows[0].n;
    const upgrade = migrate(ownerUrl(), true);
    assert.equal(upgrade.status, 0, `--upgrade as the owner login failed: ${upgrade.stderr.slice(-2000)}`);
    assert.ok(!/^Applied /m.test(upgrade.stdout), "nothing is pending, so nothing is applied");
    assert.equal((await target.query(`select count(*)::int as n from "SchemaMigration"`)).rows[0].n, ledgerBefore);
    const asApp = migrate(appUrl(), true);
    assert.notEqual(asApp.status, 0, "the app login must be refused as a migration login");
    assert.match(asApp.stderr, /\.env\.db-admin/);
    await withClient(ownerUrl(), (owner) => owner.query("create table public.phaseb_probe (id int primary key)"));
    await withClient(appUrl(), async (app) => {
      await app.query("insert into public.phaseb_probe values (1)");
      assert.equal((await app.query("select count(*)::int as n from public.phaseb_probe")).rows[0].n, 1);
      await denied(app, "drop table public.phaseb_probe");
    });
    await withClient(ownerUrl(), (owner) => owner.query("drop table public.phaseb_probe"));
    // A restore with --no-owner leaves tables owned by the admin: the runner refuses with a pointer,
    // and running the hardening again repairs ownership.
    await target.query(`alter table "Tenant" owner to "${names.admin}"`);
    const misowned = migrate(ownerUrl(), true);
    assert.notEqual(misowned.status, 0, "the runner must refuse while public tables belong to another role");
    assert.match(misowned.stderr, /not owned by the migration login[\s\S]*harden-db-roles\.sh/);
    assert.equal(verdict().last, "NOT HARDENED");
    harden();
    assert.equal(migrate(ownerUrl(), true).status, 0, "after the repair, migrations run again");

    // 6. The read-only check, after the runner's own grant step ran as the owner.
    const checked = verdict();
    if (checked.failures.length) {
      const owned = await target.query(
        `select classid::regclass::text as catalog, objid, (select datname from pg_database where oid = dbid) as db from pg_shdepend where refobjid = (select oid from pg_roles where rolname = $1) and deptype = 'o'`,
        [names.app],
      );
      console.error("objects the app login owns:", JSON.stringify(owned.rows));
    }
    assert.deepEqual(checked.failures, []);
    assert.equal(checked.last, "HARDENED");

    // 7. Idempotent.
    const before = await snapshot(target);
    harden();
    assert.equal(await snapshot(target), before, "a second run must change nothing");

    // 8. Rollback, then harden again.
    const rollback = runSqlFile("harden-db-roles-rollback.sql", { app_role: names.app, owner_role: names.owner, cluster_dbs: names.other, website_db: names.site });
    assert.equal(rollback.status, 0, `rollback failed: ${rollback.stderr}`);
    assert.equal((await target.query("select rolsuper from pg_roles where rolname = $1", [names.app])).rows[0].rolsuper, true);
    assert.equal((await target.query(`select tableowner from pg_tables where schemaname = 'public' and tablename = 'Lead'`)).rows[0].tableowner, names.app);
    assert.equal((await target.query(`select has_database_privilege('public', current_database(), 'TEMP') as t`)).rows[0].t, true);
    assert.equal(verdict().last, "NOT HARDENED");
    await withClient(appUrl(), (app) => app.query("create temp table phaseb_t (id int)"));
    harden();
    assert.equal(verdict().last, "HARDENED");
    await withClient(appUrl(), (app) => denied(app, "create table phaseb_y (id int)"));

    console.log(`PASS: restricted login (deploy/vps/sql/harden-db-roles.sql on a generated database): app login refused DDL/TEMP/superuser/SET ROLE/other databases; full table, sequence and helper access with BYPASSRLS unchanged; owner-only migrations with default privileges; HARDENED; idempotent; rollback and re-harden.`);
  } finally {
    await target?.end().catch(() => undefined);
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`);
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
