// Communications P3 WP-3A: migration 0186 and the campaign service on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55611/postgres PSQL_PATH=... npx tsx scripts/comm-campaigns-smoke.ts
//
// 1. The chain below 0186 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0186 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED (check-db-roles.sql); a rerun skips 0186.
// 2. Database rules, as a generated restricted runtime login (NOBYPASSRLS) with app.tenant_id set: engine
//    shape, the transition table, self-approval (engine and legacy), frozen content, immutable versions,
//    unique run occurrence/idempotency keys, the recipient keys, and row security across two workspaces.
// 3. The CRM service, once with ENFORCE_TENANT_RLS=false (owner pool) and once with ENFORCE_TENANT_RLS=true
//    (restricted runtime pool): the campaigns key is off by default and switchable through the module path;
//    create / submit / version hash / review / self-approval refusal / approve / schedule / launch refused /
//    pause / resume / cancel; tenant isolation; the legacy email launch refused once the key is on; legacy
//    self-approval refused; nothing written to runs, recipients or the outbox.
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
const MIGRATION = "0186_communication_campaign_foundation.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3a_${hex}`;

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
  const dir = mkdtempSync(join(tmpdir(), `comm-p3a-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // The upgrade tree carries every migration from 0186 to the latest (final gate 2026-12-15, as in
    // comm-domain-registry-smoke.ts): the campaign service under test reads later columns (e.g. "purposeKey").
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

async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  // As scripts/db-setup-tenant-role-local.js: DML on every table, RLS and triggers decide.
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

type Ids = { tenant: string; other: string; author: string; approver: string; manager: string; viewer: string; otherAdmin: string; adminRole: string; mgrRole: string; aprRole: string; viewRole: string; list: string; otherList: string; platform: string };

async function seed(db: Client, tag: string): Promise<Ids> {
  const ids: Ids = {
    tenant: `${P}_${tag}_t`, other: `${P}_${tag}_o`, author: randomUUID(), approver: randomUUID(), manager: randomUUID(), viewer: randomUUID(), otherAdmin: randomUUID(),
    adminRole: randomUUID(), mgrRole: randomUUID(), aprRole: randomUUID(), viewRole: randomUUID(), list: randomUUID(), otherList: randomUUID(), platform: randomUUID(),
  };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $3, 'ACTIVE', now()), ($2, $4, 'ACTIVE', now())`, [ids.tenant, ids.other, `${tag} A`, `${tag} B`]);
  const otherRole = randomUUID();
  await db.query(
    `insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values
       ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()),
       ($3, $2, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()),
       ($4, $2, 'Campaign approver', '{"modules":{},"emailCampaignsApprove":true}', now()),
       ($5, $2, 'Viewer', '{"modules":{"leads":"read"}}', now()),
       ($6, $7, 'Admin', '{"modules":{"admin":"full"}}', now())`,
    [ids.adminRole, ids.tenant, ids.mgrRole, ids.aprRole, ids.viewRole, otherRole, ids.other],
  );
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  for (const [id, tenant, role] of [[ids.author, ids.tenant, ids.adminRole], [ids.approver, ids.tenant, ids.aprRole], [ids.manager, ids.tenant, ids.mgrRole],
    [ids.viewer, ids.tenant, ids.viewRole], [ids.otherAdmin, ids.other, otherRole], [ids.platform, null, platformRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), ids.platform]);
  await db.query(`insert into "LeadList" (id, "tenantId", name, type) values ($1, $2, 'Spring list', 'STATIC'), ($3, $4, 'Other list', 'STATIC')`, [ids.list, ids.tenant, ids.otherList, ids.other]);
  return ids;
}

// ---------------------------------------------------------------------------------------------
// 2. Database rules as the restricted runtime login.
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client) {
  const ids = await seed(db, "sql");
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    assert.equal((await rt.query("select current_user as u")).rows[0].u, names.runtime);
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [ids.tenant]);
    let sp = 0;
    const refuse = async (sql: string, params: unknown[], pattern: RegExp, label: string) => {
      const name = `s${sp++}`;
      await rt.query(`savepoint ${name}`);
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query(`rollback to savepoint ${name}`);
    };
    const insertCampaign = (id: string, extra = "", values = "") =>
      `insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", "createdBy"${extra}) values ('${id}', $1, 'C', 'COMM_V1', 'EMAIL', 'BROADCAST', 'LEAD_LIST', '{}', $2${values})`;

    // Engine shape.
    const c = randomUUID();
    await rt.query(insertCampaign(c), [ids.tenant, ids.author]);
    await refuse(insertCampaign(randomUUID(), ", status", ", 'APPROVED'"), [ids.tenant, ids.author], /CAMPAIGN_INVALID_INITIAL_STATE/, "an engine campaign starts as DRAFT");
    await refuse(`insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "createdBy") values ($3, $1, 'C', 'COMM_V1', 'SMS', $2)`, [ids.tenant, ids.author, randomUUID()], /MarketingCampaign_comm_shape/, "engine campaigns are email only");
    await refuse(`insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "audienceType", "createdBy") values ($3, $1, 'C', 'COMM_V1', 'EMAIL', 'MANUAL', $2)`, [ids.tenant, ids.author, randomUUID()], /MarketingCampaign_comm_shape/, "no MANUAL (external) recipients on the engine (P3-Q16)");
    await refuse(`insert into "MarketingCampaign" (id, "tenantId", name, channel, status, "createdBy") values ($3, $1, 'L', 'EMAIL', 'VALIDATING', $2)`, [ids.tenant, ids.author, randomUUID()], /engine_status_check/, "legacy campaigns keep the old states");

    // Transitions, versions, self-approval, frozen content.
    await refuse(`update "MarketingCampaign" set status = 'APPROVED' where id = $1`, [c], /CAMPAIGN_INVALID_TRANSITION/, "DRAFT -> APPROVED skips the table");
    await refuse(`update "MarketingCampaign" set status = 'VALIDATING' where id = $1`, [c], /MarketingCampaign_comm_versions/, "a submitted state needs a frozen version");
    const v = randomUUID();
    await rt.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 1, $4, '{"schemaVersion":1}', $5)`, [v, ids.tenant, c, "a".repeat(64), ids.author]);
    await refuse(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 2, 'not-a-hash', '{}', $4)`, [randomUUID(), ids.tenant, c, ids.author], /contentHash_check|check constraint/, "content hash is SHA-256 hex");
    const lock0 = (await rt.query(`select "lockVersion" from "MarketingCampaign" where id = $1`, [c])).rows[0].lockVersion;
    await rt.query(`update "MarketingCampaign" set status = 'VALIDATING', "currentVersionId" = $2 where id = $1`, [c, v]);
    await rt.query(`update "MarketingCampaign" set status = 'PENDING_APPROVAL', "submittedBy" = $2, "submittedAt" = now(), "approvalBasis" = 'REQUESTED' where id = $1`, [c, ids.manager]);
    assert.equal((await rt.query(`select "lockVersion" from "MarketingCampaign" where id = $1`, [c])).rows[0].lockVersion, lock0 + 2, "the guard bumps lockVersion on every change");
    for (const self of [ids.author, ids.manager]) {
      await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, self], /CAMPAIGN_SELF_APPROVAL/, "author / submitter can't approve");
    }
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c], /CAMPAIGN_APPROVER_REQUIRED/, "a review needs a named approver");
    await rt.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, ids.approver]);
    await refuse(`update "MarketingCampaign" set subject = 'changed' where id = $1`, [c], /CAMPAIGN_CONTENT_LOCKED/, "content is frozen outside DRAFT");
    await rt.query(`update "MarketingCampaign" set name = 'Renamed' where id = $1`, [c]);
    await refuse(`update "MarketingCampaign" set engine = 'LEGACY' where id = $1`, [c], /CAMPAIGN_ENGINE_IMMUTABLE/, "engine never changes");
    await refuse(`update "MarketingCampaign" set status = 'DRAFT' where id = $1`, [c], /MarketingCampaign_comm_versions/, "back to DRAFT must drop the approval");
    await refuse(`update "MarketingCampaignVersion" set content = '{}' where id = $1`, [v], /CAMPAIGN_VERSION_IMMUTABLE/, "versions never change");
    await refuse(`delete from "MarketingCampaignVersion" where id = $1`, [v], /CAMPAIGN_VERSION_IMMUTABLE/, "or disappear while the campaign exists");

    // Runs: unique occurrence and idempotency keys.
    const run = randomUUID();
    await rt.query(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", "occurrenceKey", "idempotencyKey") values ($1, $2, $3, $4, '2027-01-20T09:00:00.000Z', $5)`, [run, ids.tenant, c, v, `run:${run}`]);
    await refuse(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", "occurrenceKey", "idempotencyKey") values ($1, $2, $3, $4, '2027-01-20T09:00:00.000Z', 'k2')`, [randomUUID(), ids.tenant, c, v], /MarketingCampaignRun_occurrence_key/, "one run per occurrence");
    await refuse(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", "occurrenceKey", "idempotencyKey") values ($1, $2, $3, $4, 'other', $5)`, [randomUUID(), ids.tenant, c, v, `run:${run}`], /MarketingCampaignRun_idempotency_key/, "unique idempotency key");
    await refuse(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey") values ($1, $2, $3, $4, 'RESEND', 'r', 'r')`, [randomUUID(), ids.tenant, c, v], /parent_shape/, "a resend names its parent run");

    // Recipients: engine rows unique per (run, channel, address); legacy rows keep the 0159 key.
    const rcp = `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, "runId", channel, "normalizedAddress", status) values ($1, $2, $3, 'LEAD', $4, 'a@x.test', $5, 'EMAIL', $6, 'READY')`;
    await rt.query(rcp, [randomUUID(), ids.tenant, c, "lead-1", run, "a@x.test"]);
    await refuse(rcp, [randomUUID(), ids.tenant, c, "lead-2", run, "a@x.test"], /run_address_key/, "address dedupe per run and channel");
    await refuse(`insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, "runId", status) values ($1, $2, $3, 'LEAD', 'l', 'r', $4, 'READY')`, [randomUUID(), ids.tenant, c, run], /p3_values_check/, "an engine recipient row knows its channel and address");
    const legacy = randomUUID();
    await rt.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, "createdBy") values ($1, $2, 'Legacy', 'EMAIL', $3)`, [legacy, ids.tenant, ids.author]);
    const lrcp = `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status) values ($1, $2, $3, 'LEAD', 'lead-1', 'a@x.test', 'PENDING') on conflict ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null do nothing`;
    assert.equal((await rt.query(lrcp, [randomUUID(), ids.tenant, legacy])).rowCount, 1);
    assert.equal((await rt.query(lrcp, [randomUUID(), ids.tenant, legacy])).rowCount, 0, "legacy (campaign, record, step) key still makes a repeat a no-op");

    // Legacy self-approval (P3-F2) in the database too.
    await rt.query(`update "MarketingCampaign" set status = 'PENDING_APPROVAL', "submittedBy" = $2 where id = $1`, [legacy, ids.manager]);
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2 where id = $1`, [legacy, ids.author], /CAMPAIGN_SELF_APPROVAL/, "legacy author can't approve");
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2 where id = $1`, [legacy, ids.manager], /CAMPAIGN_SELF_APPROVAL/, "legacy submitter can't approve");
    await rt.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2 where id = $1`, [legacy, ids.approver]);

    // Row security: the other workspace sees nothing and can't write here.
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [ids.other]);
    for (const table of ["MarketingCampaign", "MarketingCampaignVersion", "MarketingCampaignVariant", "MarketingCampaignRun", "MarketingCampaignRecipient"]) {
      assert.equal((await rt.query(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 0, `RLS hides ${table}`);
    }
    await refuse(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 9, $4, '{}', $5)`, [randomUUID(), ids.tenant, c, "b".repeat(64), ids.author], /row-level security/, "can't write into another workspace");
    assert.equal((await rt.query(`update "MarketingCampaign" set name = 'x' where id = $1`, [c])).rowCount, 0, "can't change another workspace's campaign");
    await rt.query("rollback");
  });
  // Privileges: the app login is append-only on versions/variants, full DML on runs.
  const priv = (table: string, p: string) => db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, p]).then(r => r.rows[0].ok as boolean);
  for (const table of ["MarketingCampaignVersion", "MarketingCampaignVariant"]) {
    assert.deepEqual([await priv(table, "SELECT"), await priv(table, "INSERT"), await priv(table, "UPDATE"), await priv(table, "DELETE")], [true, true, false, false], `${table}: SELECT/INSERT only`);
  }
  assert.deepEqual([await priv("MarketingCampaignRun", "UPDATE"), await priv("MarketingCampaignRun", "DELETE")], [true, true]);
  for (const table of ["MarketingCampaignVersion", "MarketingCampaignVariant", "MarketingCampaignRun"]) {
    const rls = (await db.query(`select relrowsecurity from pg_class where relname = $1`, [table])).rows[0].relrowsecurity;
    assert.equal(rls, true, `${table} has row security`);
    assert.equal(await db.query(`select has_table_privilege('public', $1, 'SELECT') as ok`, [`public."${table}"`]).then(r => r.rows[0].ok), false, `${table}: nothing for PUBLIC`);
  }
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub from pg_proc where proname in ('marketing_campaign_guard', 'marketing_campaign_version_immutable') order by 1`)).rows;
  assert.deepEqual(fns.map(f => [f.proname, f.prosecdef, f.pub]), [["marketing_campaign_guard", false, false], ["marketing_campaign_version_immutable", false, false]]);
  console.log("database rules passed (restricted runtime login, RLS on)");
}

// ---------------------------------------------------------------------------------------------
// 3. The service in one ENFORCE_TENANT_RLS mode.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const ids = await seed(db, mode === "owner" ? "own" : "rls");
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const gates = await import("../src/lib/server/comm-gates");
  const marketing = await import("../src/lib/server/marketing-communications");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { campaignContentHash } = await import("../src/lib/communication-campaigns/version");
  const userRow = (id: string, roleId: string, tenantId: string, permissions: Record<string, unknown>, admin = false) => ({ id, tenantId, roleId, isTenantAdmin: admin, role: { permissions } });
  const author = userRow(ids.author, ids.adminRole, ids.tenant, { modules: { admin: "full" } }, true);
  const manager = userRow(ids.manager, ids.mgrRole, ids.tenant, { modules: {}, emailCampaignsManage: true });
  const approver = userRow(ids.approver, ids.aprRole, ids.tenant, { modules: {}, emailCampaignsApprove: true });
  const viewer = userRow(ids.viewer, ids.viewRole, ids.tenant, { modules: { leads: "read" } });
  const otherAdmin = userRow(ids.otherAdmin, "", ids.other, { modules: { admin: "full" } }, true);
  const platform = { id: ids.platform, tenantId: null, isPlatformAdmin: true };
  const as = <T>(user: { id: string; tenantId: string; roleId: string }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId || null, requestId: null }, work);

  const who = await withTransaction({ id: ids.author, tenantId: ids.tenant, roleId: ids.adminRole }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);

  // Key off by default (missing row = off): refused with FEATURE_DISABLED.
  await rejectsWith(as(author, () => campaigns.listCampaigns(author)), /FEATURE_DISABLED/, `${mode}: campaigns key off by default`);
  // The key is enableable through the existing module path (dependencies apply), audited.
  for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
    await gates.setCommunicationFeatureForPlatform(platform, ids.tenant, { featureKey: key, status: "ENABLED", reason: "P3 pilot" });
  }
  assert.equal((await db.query(`select count(*)::int as n from "TenantModuleAuditLog" where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL_CAMPAIGNS'`, [ids.tenant])).rows[0].n, 1);

  // Rights.
  await rejectsWith(as(viewer, () => campaigns.listCampaigns(viewer)), /FORBIDDEN/, "no right, no access");
  await rejectsWith(as(approver, () => campaigns.createCampaign(approver, { name: "x" })), /FORBIDDEN/, "Approve alone can't create");
  await rejectsWith(as(manager, () => campaigns.createCampaign(manager, { name: "x", tenantId: ids.other })), /INVALID_INPUT/, "tenantId in a body is refused");
  await rejectsWith(as(manager, () => campaigns.createCampaign(manager, { name: "x", audience: { type: "LEAD_LIST", leadListId: ids.otherList } })), /REFERENCE_NOT_FOUND/, "another workspace's list is refused");

  // Create and submit: no approvals by default.
  const ready = { name: "Spring intake", subject: "Apply now", body: "Hello", audience: { type: "LEAD_LIST", leadListId: ids.list }, scheduledAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), scheduleTimezone: "Asia/Kolkata" };
  const created = (await as(manager, () => campaigns.createCampaign(manager, ready))).campaign;
  assert.equal(created.status, "DRAFT");
  const submitted = await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "submit", expectedLockVersion: 0 }));
  assert.equal(submitted.campaign.status, "APPROVED");
  assert.equal(submitted.campaign.approvalBasis, "NO_POLICY");
  const frozen = (submitted as { version?: { id: string } }).version!;
  const stored = (await db.query(`select "contentHash", content from "MarketingCampaignVersion" where id = $1`, [frozen.id])).rows[0];
  assert.equal(campaignContentHash(stored.content), stored.contentHash, `${mode}: hash recomputed from the stored JSONB matches`);
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignVariant" where "versionId" = $1`, [frozen.id])).rows[0].n, 1);

  // Schedule; launch refused; pause; resume; cancel. Since WP-3F, launch re-checks everything a run start
  // checks (final gate 2026-12-15: was EXECUTION_NOT_AVAILABLE in WP-3A); this fixture has no sending setup.
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "launch", expectedLockVersion: submitted.campaign.lockVersion })), /VALIDATION_FAILED/, "launch refused by the run-start checks (no sending setup)");
  const scheduled = (await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "schedule", expectedLockVersion: submitted.campaign.lockVersion }))).campaign;
  assert.equal(scheduled.status, "SCHEDULED");
  assert.ok(scheduled.nextOccurrenceAt);
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "launch", expectedLockVersion: scheduled.lockVersion })), /VALIDATION_FAILED/, "nor from SCHEDULED");
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "pause", expectedLockVersion: scheduled.lockVersion - 1 })), /CAMPAIGN_VERSION_CONFLICT/, "stale lockVersion");
  const paused = (await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "pause", expectedLockVersion: scheduled.lockVersion }))).campaign;
  const resumed = (await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "resume", expectedLockVersion: paused.lockVersion }))).campaign;
  assert.equal(resumed.status, "SCHEDULED");
  const cancelled = (await as(manager, () => campaigns.cancelCampaign(manager, created.id, { expectedLockVersion: resumed.lockVersion, reason: "event moved" }))).campaign;
  assert.equal(cancelled.status, "CANCELLED");

  // A requested review: author and submitter refused (service), approver approves.
  const reviewed = (await as(author, () => campaigns.createCampaign(author, { ...ready, name: "Reviewed" }))).campaign;
  const pending = (await as(manager, () => campaigns.requestCampaignTransition(manager, reviewed.id, { action: "submit", expectedLockVersion: 0, requestApproval: true }))).campaign;
  assert.equal(pending.status, "PENDING_APPROVAL");
  await rejectsWith(as(author, () => campaigns.requestCampaignTransition(author, reviewed.id, { action: "approve", expectedLockVersion: pending.lockVersion })), /SELF_APPROVAL_FORBIDDEN/, "author (an admin) can't approve");
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, reviewed.id, { action: "approve", expectedLockVersion: pending.lockVersion })), /FORBIDDEN/, "Manage is not Approve");
  const approved = (await as(approver, () => campaigns.requestCampaignTransition(approver, reviewed.id, { action: "approve", expectedLockVersion: pending.lockVersion }))).campaign;
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.approvedBy, ids.approver);
  // A material edit drops the approval.
  const edited = await as(manager, () => campaigns.updateCampaign(manager, reviewed.id, { expectedLockVersion: approved.lockVersion, subject: "Apply today" }));
  assert.equal(edited.campaign.status, "DRAFT");
  assert.equal(edited.approvalReset, true);
  assert.equal(edited.campaign.approvedVersionId, null);

  // Tenant isolation through the service.
  for (const other of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
    await gates.setCommunicationFeatureForPlatform(platform, ids.other, { featureKey: other, status: "ENABLED", reason: "P3 pilot" });
  }
  await rejectsWith(as(otherAdmin, () => campaigns.getCampaign(otherAdmin, reviewed.id)), /CAMPAIGN_NOT_FOUND/, `${mode}: another workspace's campaign is not found`);
  await rejectsWith(as(otherAdmin, () => campaigns.requestCampaignTransition(otherAdmin, reviewed.id, { action: "cancel", expectedLockVersion: edited.campaign.lockVersion })), /CAMPAIGN_NOT_FOUND/, "and can't be changed");
  assert.deepEqual((await as(otherAdmin, () => campaigns.listCampaigns(otherAdmin))).campaigns, []);
  assert.equal((await as(author, () => campaigns.listCampaigns(author))).campaigns.length, 2);

  // The WP-A tenant read reports campaign actions from the role's rights (comm-gates actorFor).
  const managerRead = await as(manager, () => gates.getCommunicationEntitlementsForTenant(manager));
  assert.deepEqual(managerRead.actions["communication.campaign.manage"], { allowed: true }, `${mode}: entitlements read knows the Manage right`);
  assert.deepEqual(managerRead.actions["communication.campaign.approve"], { allowed: false, code: "FORBIDDEN" });
  const approverRead = await as(approver, () => gates.getCommunicationEntitlementsForTenant(approver));
  assert.deepEqual(approverRead.actions["communication.campaign.approve"], { allowed: true });

  // Audit trail.
  const audit = (await db.query(`select action, count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'MARKETING_CAMPAIGN' group by action order by action`, [ids.tenant])).rows;
  // Final gate 2026-12-15: WP-3D (audience freeze) and WP-3H (approvals) audit the same campaign flow.
  assert.deepEqual(audit.map(r => r.action), ["COMM_CAMPAIGN_APPROVAL_DECIDED", "COMM_CAMPAIGN_APPROVAL_INVALIDATED", "COMM_CAMPAIGN_APPROVAL_REQUESTED", "COMM_CAMPAIGN_AUDIENCE_FROZEN", "COMM_CAMPAIGN_CREATED", "COMM_CAMPAIGN_TRANSITION", "COMM_CAMPAIGN_UPDATED", "COMM_CAMPAIGN_VERSION_FROZEN"]);

  // Legacy path: email launch refused once the key is on; self-approval refused; engine campaigns refused.
  const legacy = randomUUID();
  await db.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, body, status, "createdBy", "updatedAt") values ($1, $2, 'Legacy', 'EMAIL', 'Hi', 'APPROVED', $3, now())`, [legacy, ids.tenant, ids.author]);
  await rejectsWith(as(author, () => marketing.launchMarketingCampaignForTenant(author as never, legacy)), /LEGACY_EMAIL_CAMPAIGNS_MOVED/, `${mode}: legacy email launch refused once the key is on`);
  await rejectsWith(as(author, () => marketing.upsertMarketingCampaignForTenant(author as never, { name: "New legacy", channel: "EMAIL", body: "Hi" })), /LEGACY_EMAIL_CAMPAIGNS_MOVED/, "no new legacy email campaigns");
  await rejectsWith(as(author, () => marketing.updateMarketingCampaignStatusForTenant(author as never, reviewed.id, "CANCELLED")), /CAMPAIGN_ENGINE_MISMATCH/, "legacy path refuses engine campaigns");
  const legacyDraft = randomUUID();
  await db.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, body, status, "createdBy", "updatedAt") values ($1, $2, 'Legacy SMS', 'SMS', 'Hi', 'DRAFT', $3, now())`, [legacyDraft, ids.tenant, ids.author]);
  await as(author, () => marketing.updateMarketingCampaignStatusForTenant(author as never, legacyDraft, "PENDING_APPROVAL"));
  await rejectsWith(as(author, () => marketing.updateMarketingCampaignStatusForTenant(author as never, legacyDraft, "APPROVED")), /CAMPAIGN_SELF_APPROVAL/, `${mode}: legacy self-approval refused (P3-F2)`);
  await rejectsWith(as(author, () => marketing.updateMarketingCampaignStatusForTenant(author as never, legacyDraft, "CANCELLED")), /CAMPAIGN_SELF_APPROVAL/, `${mode}: nor can the author reject (cancel) a requested review`);
  // Owner decision 14 Dec: no approval unless asked. A WhatsApp draft goes straight to APPROVED by its author.
  const directDraft = randomUUID();
  await db.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, body, status, "createdBy", "updatedAt") values ($1, $2, 'Legacy WhatsApp', 'WHATSAPP', 'Hi', 'DRAFT', $3, now())`, [directDraft, ids.tenant, ids.author]);
  await as(author, () => marketing.updateMarketingCampaignStatusForTenant(author as never, directDraft, "APPROVED"));
  assert.deepEqual((await db.query(`select status, "approvalBasis", "approvedBy" from "MarketingCampaign" where id = $1`, [directDraft])).rows[0], { status: "APPROVED", approvalBasis: "NO_POLICY", approvedBy: ids.author }, `${mode}: legacy draft approved without a review`);
  const legacyApprover = { ...approver, isTenantAdmin: true };
  await as(legacyApprover, () => marketing.updateMarketingCampaignStatusForTenant(legacyApprover as never, legacyDraft, "APPROVED"));
  assert.equal((await db.query(`select status, "submittedBy", "approvedBy" from "MarketingCampaign" where id = $1`, [legacyDraft])).rows[0].approvedBy, ids.approver);
  assert.ok(!(await as(author, () => marketing.listMarketingCampaignsForTenant(author as never))).some((row: { id: string }) => row.id === reviewed.id), "legacy list hides engine campaigns");

  // Nothing was enqueued anywhere.
  for (const table of ["MarketingCampaignRun", "MarketingCampaignRecipient", "CommunicationOutbox"]) {
    assert.equal((await db.query(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 0, `${mode}: nothing in ${table}`);
  }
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
    assert.equal(upgrade.status, 0, `0186 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0186 keeps the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migration 0186: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. check 14), rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      for (const table of ["MarketingCampaignVersion", "MarketingCampaignVariant", "MarketingCampaignRun"]) {
        assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
      }
      // Idempotent body: running the file's statements again changes nothing and fails nothing.
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("rollback");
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
    console.log("PASS: 0186 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped, body re-runnable); database rules as a restricted login (engine shape, transition table, self-approval on both engines, frozen content, immutable versions, unique run keys, recipient keys, RLS across workspaces, append-only privileges); service in both ENFORCE_TENANT_RLS modes (key off by default and enableable, rights, strict bodies, versions and hashes, no approval by default, review with self-approval refused, schedule/pause/resume/cancel, launch refused, tenant isolation, legacy email launch refused with the key on, legacy self-approval and self-rejection refused, legacy draft approved without a review, entitlements read reports campaign rights, nothing enqueued). No secret printed.");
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
