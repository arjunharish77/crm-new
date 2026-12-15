// Communications P2 WP-F: migration 0184 and the configuration-set claim/report loop on a generated
// PostgreSQL 16 database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster;
// never production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55590/postgres PSQL_PATH=... npx tsx scripts/comm-config-sets-smoke.ts
//
// 1. The chain below 0184 is bootstrapped by a superuser app login, hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0184 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED; a rerun skips 0184.
// 2. Schema checks: name/opaque/profile agreement, the composite FK to the workspace's own SES tenant,
//    tracking pinned off, one row per SES tenant and profile, READY needs readyAt.
// 3. Row security with a generated restricted runtime login.
// 4. The CRM operations with the real provisioner and the loopback SES stand-in: the claim creates the
//    two PENDING rows and asks for creation; the report makes them READY; later checks only read;
//    drift is detected (DRIFTED), never repaired; a provisioner with configuration sets off changes
//    nothing; AccessDenied gives FAILED and creation is asked again; enabling later works for an
//    already-provisioned domain; history keeps the observations; no DELETE request.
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
const MIGRATION = "0184_communication_configuration_sets.sql";
const hex = randomBytes(4).toString("hex");
const P = `p2cfg_${hex}`;
const ACCOUNT = "433464105528";
const TOPIC = `arn:aws:sns:ap-south-1:${ACCOUNT}:unnatify-ses-events`;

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

function buildTree(include: (file: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "comm-p2cfg-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && include(file)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: urlFor(names.app, appPassword, names.db), DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  await assert.rejects(promise, (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (!pattern.test(message)) console.error(`${label}: got "${message}"`);
    return pattern.test(message);
  }, label);
}

async function schemaChecks(db: Client) {
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('${P}_ta', 'A', now()), ('${P}_tb', 'B', now())`);
  await db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values
    ('s_a', '${P}_ta', '${ACCOUNT}', 'ap-south-1', 'aaaaaaaaaaaa', 'unnatify-prod-tenant-aaaaaaaaaaaa'),
    ('s_b', '${P}_tb', '${ACCOUNT}', 'ap-south-1', 'bbbbbbbbbbbb', 'unnatify-prod-tenant-bbbbbbbbbbbb')`);
  const set = (id: string, tenant: string, ses: string, opaque: string, name: string, profile: string, extra = "") =>
    db.query(`insert into "CommunicationConfigurationSet" (id, "tenantId", "sesTenantId", "opaqueId", "awsAccountId", region, name, profile${extra ? ", " + extra.split("=")[0] : ""})
              values ($1, $2, $3, $4, '${ACCOUNT}', 'ap-south-1', $5, $6${extra ? ", " + extra.split("=")[1] : ""})`, [id, tenant, ses, opaque, name, profile]);
  await set("c1", `${P}_ta`, "s_a", "aaaaaaaaaaaa", "unnatify-prod-tenant-aaaaaaaaaaaa-tx", "TX");
  const defaults = (await db.query(`select state, "trackingEnabled", "driftCodes" from "CommunicationConfigurationSet" where id = 'c1'`)).rows[0];
  assert.deepEqual(defaults, { state: "PENDING", trackingEnabled: false, driftCodes: [] });
  await rejectsWith(set("c2", `${P}_ta`, "s_a", "aaaaaaaaaaaa", "unnatify-prod-tenant-aaaaaaaaaaaa-mkt", "TX"), /name_matches/, "profile and name suffix agree");
  await rejectsWith(set("c3", `${P}_ta`, "s_a", "aaaaaaaaaaaa", "unnatify-prod-platform-auth", "TX"), /check constraint/, "never a platform set name");
  await rejectsWith(set("c4", `${P}_ta`, "s_a", "bbbbbbbbbbbb", "unnatify-prod-tenant-bbbbbbbbbbbb-mkt", "MKT"), /ses_tenant_fk/, "the opaque id must be the SES tenant's own");
  await rejectsWith(set("c5", `${P}_ta`, "s_b", "bbbbbbbbbbbb", "unnatify-prod-tenant-bbbbbbbbbbbb-tx", "TX"), /ses_tenant_fk/, "never another workspace's SES tenant");
  await rejectsWith(set("c6", `${P}_ta`, "s_a", "aaaaaaaaaaaa", "unnatify-prod-tenant-aaaaaaaaaaaa-tx", "TX"), /duplicate key/, "one row per set");
  await rejectsWith(set("c7", `${P}_ta`, "s_a", "aaaaaaaaaaaa", "unnatify-prod-tenant-aaaaaaaaaaaa-mkt", "MKT", `"trackingEnabled"=true`), /check constraint/, "tracking pinned off in WP-F");
  await rejectsWith(db.query(`update "CommunicationConfigurationSet" set state = 'READY' where id = 'c1'`), /ready_has_time/, "READY needs readyAt");
  await rejectsWith(db.query(`update "CommunicationConfigurationSet" set state = 'ACTIVE' where id = 'c1'`), /check constraint/, "known states only");
  await db.query(`update "CommunicationConfigurationSet" set state = 'READY', "readyAt" = now() where id = 'c1'`);
  // Removing the SES tenant row removes its sets (on delete cascade). The workspace rows stay (the
  // generated database is dropped at the end; deleting a workspace also cascades into other packages' tables).
  await db.query(`delete from "CommunicationSesTenant" where id in ('s_a', 's_b')`);
  assert.equal(Number((await db.query(`select count(*) from "CommunicationConfigurationSet" where "tenantId" like $1`, [`${P}_t%`])).rows[0].count), 0, "cascade from the SES tenant");
}

async function rlsChecks(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on public."CommunicationConfigurationSet" to "${names.runtime}"`);
  await admin.query(`insert into "Tenant" (id, name, "updatedAt") values ('${P}_r1', 'R1', now()), ('${P}_r2', 'R2', now())`);
  await admin.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName") values
    ('rs1', '${P}_r1', '${ACCOUNT}', 'ap-south-1', 'rrrrrrrrrrr1', 'unnatify-prod-tenant-rrrrrrrrrrr1'), ('rs2', '${P}_r2', '${ACCOUNT}', 'ap-south-1', 'rrrrrrrrrrr2', 'unnatify-prod-tenant-rrrrrrrrrrr2')`);
  await admin.query(`insert into "CommunicationConfigurationSet" (id, "tenantId", "sesTenantId", "opaqueId", "awsAccountId", region, name, profile) values
    ('rc1', '${P}_r1', 'rs1', 'rrrrrrrrrrr1', '${ACCOUNT}', 'ap-south-1', 'unnatify-prod-tenant-rrrrrrrrrrr1-tx', 'TX'),
    ('rc2', '${P}_r2', 'rs2', 'rrrrrrrrrrr2', '${ACCOUNT}', 'ap-south-1', 'unnatify-prod-tenant-rrrrrrrrrrr2-tx', 'TX')`);
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', '${P}_r1', true)`);
    assert.deepEqual((await rt.query(`select id from "CommunicationConfigurationSet"`)).rows.map(r => r.id), ["rc1"], "a workspace sees only its own sets");
    assert.equal((await rt.query(`update "CommunicationConfigurationSet" set "lastErrorCode" = 'X' where id = 'rc2'`)).rowCount, 0, "another workspace's row can't be updated");
    await rt.query("rollback");
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationConfigurationSet"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  await admin.query(`delete from "CommunicationSesTenant" where id in ('rs1', 'rs2')`);
}

async function serviceChecks(db: Client) {
  const tA = `${P}_sa`, tB = `${P}_sb`;
  const role = randomUUID(), uA = randomUUID(), uB = randomUUID(), uP = randomUUID();
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Service A', now()), ($2, 'Service B', now())`, [tA, tB]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [role]);
  for (const [id, tenant] of [[uA, tA], [uB, tB], [uP, null]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), uP]);

  const domains = await import("../src/lib/server/comm-domains");
  const provisioning = await import("../src/lib/server/comm-domain-provisioning");
  const { startSesStandin } = await import("../tests/communications-service/ses-standin");
  const { createSesv2ProvisioningApi } = await import("../apps/communications/src/provisioning/ses-client");
  const { createProvisioningAdapter } = await import("../apps/communications/src/provisioning/adapter");
  const { runProvisioningJob } = await import("../apps/communications/src/provisioning/workload");
  const A = { id: uA, tenantId: tA, isTenantAdmin: true };
  const B = { id: uB, tenantId: tB, isTenantAdmin: true };
  const admin = { id: uP, tenantId: null, isPlatformAdmin: true };
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tA, enabled: true });
  await domains.setDomainSettingsForPlatform(admin, { tenantId: tB, enabled: true });
  const domainA = await domains.addDomainForTenant(A, { domain: "cfg-a.com" });
  const domainB = await domains.addDomainForTenant(B, { domain: "cfg-b.com" });

  const sets = async (tenant: string) => (await db.query(`select profile, name, state, "eventDestinationState", "associationPresent", "driftCodes", "lastErrorCode", "readyAt" is not null as ready from "CommunicationConfigurationSet" where "tenantId" = $1 order by profile desc`, [tenant])).rows;
  const claimFor = async (domainId: string) => {
    // Only this domain's job is due (a claim takes every due job across workspaces).
    await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() + interval '1 day' where "domainId" <> $1 and state = 'PENDING'`, [domainId]);
    await db.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '1 second' where "domainId" = $1 and state = 'PENDING'`, [domainId]);
    const claim = await provisioning.claimProvisioningJobs({ contractVersion: 1, workload: "provisioning", max: 10 });
    const job = claim.jobs.find(j => j.target.domain === (domainId === domainA.id ? "cfg-a.com" : "cfg-b.com"));
    assert.ok(job, "the due job was claimed");
    return job;
  };

  const standin = await startSesStandin(ACCOUNT);
  try {
    const api = createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => ({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }));
    const withSets = createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined, configurationSets: { topicArn: TOPIC } });
    const withoutSets = createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined });

    // A: the first claim creates the two PENDING rows and asks for creation.
    const provisionA = await claimFor(domainA.id);
    assert.equal(provisionA.kind, "PROVISION");
    assert.equal(provisionA.ensureConfigurationSets, true, "creation requested while never READY");
    const opaqueA = provisionA.target.tenantOpaqueId;
    assert.deepEqual((await sets(tA)).map(r => [r.profile, r.name, r.state]), [["TX", `unnatify-prod-tenant-${opaqueA}-tx`, "PENDING"], ["MKT", `unnatify-prod-tenant-${opaqueA}-mkt`, "PENDING"]]);
    assert.ok(!JSON.stringify(provisionA).includes(tA), "claims never carry a CRM tenant id");
    const reportA = await runProvisioningJob(provisionA, withSets);
    const appliedA = await provisioning.handleProvisioningOperation("report", reportA);
    assert.equal(appliedA.status, 200);
    assert.equal((appliedA.body as { domainState: string }).domainState, "AWAITING_DNS");
    assert.deepEqual((await sets(tA)).map(r => [r.profile, r.state, r.eventDestinationState, r.associationPresent, r.ready]), [["TX", "READY", "OK", true, true], ["MKT", "READY", "OK", true, true]]);
    const repeatA = await provisioning.handleProvisioningOperation("report", reportA);
    assert.equal((repeatA.body as { result: string }).result, "NOOP", "a repeated report is a no-op");
    const history = (await db.query(`select observed from "CommunicationDomainCheck" where "domainId" = $1 and kind = 'PROVISION' and outcome = 'SUCCEEDED'`, [domainA.id])).rows[0].observed;
    assert.equal(history.configurationSets.length, 2, "the observation is kept in the append-only history");

    // Next CHECK for A: read only (no ensure), no create request.
    const postsBefore = standin.state.requests.filter(r => r.method === "POST" && r.path.startsWith("/v2/email/configuration-sets")).length;
    const checkA = await claimFor(domainA.id);
    assert.equal(checkA.kind, "CHECK");
    assert.equal(checkA.ensureConfigurationSets, undefined, "no creation once both are READY");
    await provisioning.reportProvisioningResult(await runProvisioningJob(checkA, withSets));
    assert.equal(standin.state.requests.filter(r => r.method === "POST" && r.path.startsWith("/v2/email/configuration-sets")).length, postsBefore, "checks only read");

    // Drift: the TX destination is disabled and the MKT set removed outside the app -> DRIFTED, nothing re-created.
    standin.state.configurationSets.get(`unnatify-prod-tenant-${opaqueA}-tx`)!.destinations[0].Enabled = false;
    standin.state.configurationSets.delete(`unnatify-prod-tenant-${opaqueA}-mkt`);
    const driftA = await claimFor(domainA.id);
    assert.equal(driftA.ensureConfigurationSets, undefined);
    await provisioning.reportProvisioningResult(await runProvisioningJob(driftA, withSets));
    assert.deepEqual((await sets(tA)).map(r => [r.profile, r.state, r.driftCodes]), [["TX", "DRIFTED", ["EVENT_DESTINATION_DISABLED"]], ["MKT", "DRIFTED", ["CONFIGURATION_SET_MISSING"]]]);
    assert.equal(standin.state.configurationSets.has(`unnatify-prod-tenant-${opaqueA}-mkt`), false, "detection only: never re-created after READY");
    // A provisioner with configuration sets off changes nothing about the rows.
    const darkA = await claimFor(domainA.id);
    await provisioning.reportProvisioningResult(await runProvisioningJob(darkA, withoutSets));
    assert.deepEqual((await sets(tA)).map(r => r.state), ["DRIFTED", "DRIFTED"]);

    // B: provisioned while configuration sets were off -> rows stay PENDING; AccessDenied -> FAILED; enabled later -> READY.
    const provisionB = await claimFor(domainB.id);
    await provisioning.reportProvisioningResult(await runProvisioningJob(provisionB, withoutSets));
    assert.deepEqual((await sets(tB)).map(r => r.state), ["PENDING", "PENDING"]);
    standin.state.failures.push({ op: "CreateConfigurationSet", status: 403, type: "AccessDeniedException" }, { op: "CreateConfigurationSet", status: 403, type: "AccessDeniedException" });
    const deniedB = await claimFor(domainB.id);
    assert.equal(deniedB.ensureConfigurationSets, true);
    await provisioning.reportProvisioningResult(await runProvisioningJob(deniedB, withSets));
    assert.deepEqual((await sets(tB)).map(r => [r.state, r.lastErrorCode]), [["FAILED", "SES_ACCESS_DENIED"], ["FAILED", "SES_ACCESS_DENIED"]]);
    const retryB = await claimFor(domainB.id);
    assert.equal(retryB.ensureConfigurationSets, true, "creation is asked again after a FAILED attempt");
    await provisioning.reportProvisioningResult(await runProvisioningJob(retryB, withSets));
    assert.deepEqual((await sets(tB)).map(r => r.state), ["READY", "READY"]);
    assert.notEqual(retryB.target.tenantOpaqueId, opaqueA);

    assert.ok(!standin.state.requests.some(r => r.method === "DELETE" || (r.method === "PUT" && r.path.includes("configuration-sets"))), "never a delete or an update");
    assert.equal(standin.state.configurationSets.size, 3, "A's TX (MKT was removed outside), B's TX and MKT");
  } finally {
    await standin.close();
  }
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    tree = buildTree(file => file < "0184");
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    rmSync(tree, { recursive: true, force: true });
    tree = buildTree(file => file <= MIGRATION);
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0184 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    // The append-only tables (db-migrate-local.js APPEND_ONLY_TABLES, the one list check-db-roles.sql also
    // uses since review fix G-W2) get SELECT/INSERT only; every other public table needs full app grants.
    // Final gate 2026-12-15: the old hard-coded list (and its WP-H "known gap") predates that shared list.
    const KNOWN_OTHER: string[] = [];
    const APPEND_ONLY_TABLES = JSON.parse(/const APPEND_ONLY_TABLES = (\[[^\]]*\]);/.exec(readFileSync(join(ROOT, "scripts/db-migrate-local.js"), "utf8"))![1]) as string[];
    assert.ok(APPEND_ONLY_TABLES.length > 0 && APPEND_ONLY_TABLES.includes("CommunicationCreditEntry"), "APPEND_ONLY_TABLES parsed");
    const offenders = (await withClient(urlFor(null, null, names.db), db => db.query(
      `select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname <> 'SchemaMigration'
          and c.relname <> all($2::text[])
          and not (has_table_privilege($1, c.oid, 'SELECT') and has_table_privilege($1, c.oid, 'INSERT') and has_table_privilege($1, c.oid, 'UPDATE') and has_table_privilege($1, c.oid, 'DELETE'))
        order by 1`, [names.app, APPEND_ONLY_TABLES]))).rows.map(r => String(r.relname));
    assert.ok(offenders.every(name => KNOWN_OTHER.includes(name)), `unexpected tables without full app grants: ${offenders.join(", ")}`);
    assert.ok(after.failures.every(line => line.includes("app login can SELECT, INSERT, UPDATE and DELETE every public table")), `unexpected hardening failures: ${after.failures.join(" | ")}`);
    if (offenders.length === 0) assert.equal(after.last, "HARDENED", "0184 keeps the database HARDENED");
    else console.log(`note: hardening check 14 fails only for ${offenders.join(", ")} (not 0184; see report)`);
    const own = (await withClient(urlFor(null, null, names.db), db => db.query(
      `select has_table_privilege($1, 'public."CommunicationConfigurationSet"', 'SELECT,INSERT,UPDATE,DELETE') as full, has_table_privilege($1, 'public."CommunicationConfigurationSet"', 'TRUNCATE') as truncate`, [names.app]))).rows[0];
    assert.deepEqual(own, { full: true, truncate: false }, "the app login gets the owner's default grants on the new table, no TRUNCATE");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));

    await withClient(urlFor(null, null, names.db), async db => {
      assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = 'CommunicationConfigurationSet'`)).rows[0].o, names.owner, "the owner's migration owns the new table");
      // Idempotent body: re-running the file's statements (as the owner, inside a transaction) changes nothing and does not fail.
      await withClient(urlFor(names.owner, pw.owner, names.db), async owner => {
        await owner.query("begin");
        await owner.query(readFileSync(join(ROOT, "migrations", MIGRATION), "utf8"));
        await owner.query("rollback");
      });
      await schemaChecks(db);
      await rlsChecks(db);
    });
    console.log("schema + RLS checks passed");

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    const { getPool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db));
    } finally {
      await getPool().end().catch(() => undefined);
    }
    console.log("PASS: 0184 applied by the non-superuser owner after hardening (still HARDENED; rerun skipped; body idempotent); configuration-set constraints, composite FK and RLS; claim creates PENDING rows and asks for creation; report -> READY; checks only read; drift -> DRIFTED without re-creation; provisioner with sets off changes nothing; AccessDenied -> FAILED -> asked again -> READY; NOOP repeat; history keeps observations; no delete or update request. No secret printed.");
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
