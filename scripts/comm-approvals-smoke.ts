// Communications P3 WP-3H: migration 0193 and campaign approvals on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55690/postgres PSQL_PATH=... npx tsx scripts/comm-approvals-smoke.ts
//
// The world is the whole chain up to 0193 (the campaign service reads tables of 0189-0191):
// 1. The chain below 0186 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, explicit and asserted URLs), hardened with deploy/vps/sql/harden-db-roles.sql,
//    then 0186..0193 are applied by db-migrate-local.js --upgrade as the NON-superuser migration owner. Still HARDENED; a rerun skips it;
//    the file body re-runs as the owner.
// 2. Database rules as a generated restricted runtime login (NOBYPASSRLS, app.tenant_id set): policy
//    versioning and archive, requests bound to the version hash, level order, one open level, no
//    self-decision, a different approver per level, final decisions, invalidation once, no delete, the
//    campaign's POLICY approval needs every level, row security across workspaces, privileges.
// 3. The CRM service, once with ENFORCE_TENANT_RLS=false (owner pool) and once with =true (restricted
//    runtime pool): no policy = no approval; a two-level policy; self-approval refused at both levels;
//    notifications; the approval inbox lists legacy and engine campaigns and decides both; invalidation on a
//    material change; the run-time recheck; audit; nothing written to runs, recipients or the outbox.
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
const MIGRATION = "0193_communication_campaign_approvals.sql";
// The P3 migrations (0186 onwards) are applied by the non-superuser owner AFTER hardening, as production will
// apply them (bootstrapping 0186 before hardening leaves the owner without UPDATE on "MarketingCampaignVersion",
// so foreign-key checks into it fail: WP-3E finding P3E-F1).
const FIRST_OWNER_MIGRATION = "0186_communication_campaign_foundation.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3h_${hex}`;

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
  const dir = mkdtempSync(join(tmpdir(), `comm-p3h-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql")) continue;
    // Final gate 2026-12-15: the upgrade world carries every migration from 0186 to the latest (as in
    // comm-domain-registry-smoke.ts); the campaign service under test reads later columns (e.g. 0200's "abTest").
    if (file < FIRST_OWNER_MIGRATION || upgrade) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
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
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

type Ids = { tenant: string; other: string; author: string; admin2: string; approver: string; approver2: string; manager: string; hidden: string; otherAdmin: string; adminRole: string; mgrRole: string; aprRole: string; hiddenRole: string; list: string; platform: string };

async function seed(db: Client, tag: string): Promise<Ids> {
  const ids: Ids = {
    tenant: `${P}_${tag}_t`, other: `${P}_${tag}_o`, author: randomUUID(), admin2: randomUUID(), approver: randomUUID(), approver2: randomUUID(), manager: randomUUID(), hidden: randomUUID(), otherAdmin: randomUUID(),
    adminRole: randomUUID(), mgrRole: randomUUID(), aprRole: randomUUID(), hiddenRole: randomUUID(), list: randomUUID(), platform: randomUUID(),
  };
  await db.query(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $3, 'ACTIVE', now()), ($2, $4, 'ACTIVE', now())`, [ids.tenant, ids.other, `${tag} A`, `${tag} B`]);
  const otherRole = randomUUID();
  await db.query(
    `insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values
       ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()),
       ($3, $2, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()),
       ($4, $2, 'Campaign approver', '{"modules":{},"emailCampaignsApprove":true}', now()),
       ($5, $6, 'Admin', '{"modules":{"admin":"full"}}', now()),
       ($7, $2, 'Manager, lead source hidden', '{"modules":{},"emailCampaignsManage":true,"fieldPermissions":{"leads":{"source":"hidden"}}}', now())`,
    [ids.adminRole, ids.tenant, ids.mgrRole, ids.aprRole, otherRole, ids.other, ids.hiddenRole],
  );
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  for (const [id, tenant, role] of [[ids.author, ids.tenant, ids.adminRole], [ids.admin2, ids.tenant, ids.adminRole], [ids.approver, ids.tenant, ids.aprRole], [ids.approver2, ids.tenant, ids.aprRole],
    [ids.manager, ids.tenant, ids.mgrRole], [ids.hidden, ids.tenant, ids.hiddenRole], [ids.otherAdmin, ids.other, otherRole], [ids.platform, null, platformRole]] as const) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [id, tenant, `${id}@test.invalid`, role]);
  }
  await db.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), ids.platform]);
  await db.query(`insert into "LeadList" (id, "tenantId", name, type) values ($1, $2, 'Spring list', 'STATIC')`, [ids.list, ids.tenant]);
  // A marketing consent purpose the audience freeze (WP-3D) can resolve (smoke fixture, as comm-audiences-smoke).
  await db.query(
    `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
     values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Existing enquirers asked about courses; smoke fixture only.', $3, now(), 5)`,
    [randomUUID(), ids.tenant, ids.platform]);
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

    // Policies: off by default, versioned, archive final.
    const pol = randomUUID();
    await rt.query(`insert into "CommunicationApprovalPolicy" (id, "tenantId", name, levels, "createdBy") values ($1, $2, 'Big sends', '[{"approvers":{"kind":"ANY_APPROVER"}}]', $3)`, [pol, ids.tenant, ids.author]);
    assert.deepEqual((await rt.query(`select enabled, version from "CommunicationApprovalPolicy" where id = $1`, [pol])).rows[0], { enabled: false, version: 1 }, "a policy starts OFF at version 1");
    await refuse(`insert into "CommunicationApprovalPolicy" (id, "tenantId", name, levels, "createdBy", version) values ($1, $2, 'x', '[{"approvers":{"kind":"ANY_APPROVER"}}]', $3, 5)`, [randomUUID(), ids.tenant, ids.author], /APPROVAL_POLICY_INVALID_INITIAL_STATE/, "version starts at 1");
    await refuse(`insert into "CommunicationApprovalPolicy" (id, "tenantId", name, levels, "createdBy") values ($1, $2, 'x', '[]', $3)`, [randomUUID(), ids.tenant, ids.author], /check constraint/, "1-2 levels");
    await rt.query(`update "CommunicationApprovalPolicy" set enabled = true where id = $1`, [pol]);
    await rt.query(`update "CommunicationApprovalPolicy" set version = 99 where id = $1`, [pol]);
    assert.equal((await rt.query(`select version from "CommunicationApprovalPolicy" where id = $1`, [pol])).rows[0].version, 2, "the trigger owns the version (bumped on change, unchanged otherwise)");
    await refuse(`update "CommunicationApprovalPolicy" set "createdBy" = $2 where id = $1`, [pol, ids.manager], /APPROVAL_POLICY_IDENTITY_IMMUTABLE/, "identity fixed");
    await refuse(`update "CommunicationApprovalPolicy" set "archivedAt" = now() where id = $1`, [pol], /archived_disabled/, "archived policies are disabled");
    const archived = randomUUID();
    await rt.query(`insert into "CommunicationApprovalPolicy" (id, "tenantId", name, levels, "createdBy") values ($1, $2, 'Old', '[{"approvers":{"kind":"ANY_APPROVER"}}]', $3)`, [archived, ids.tenant, ids.author]);
    await rt.query(`update "CommunicationApprovalPolicy" set "archivedAt" = now() where id = $1`, [archived]);
    await refuse(`update "CommunicationApprovalPolicy" set name = 'back' where id = $1`, [archived], /APPROVAL_POLICY_ARCHIVED/, "archived is final");

    // A campaign submitted by the manager, written by the author, version by the manager.
    const c = randomUUID();
    const v = randomUUID();
    const hash = "a".repeat(64);
    await rt.query(`insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", "createdBy") values ($1, $2, 'C', 'COMM_V1', 'EMAIL', 'BROADCAST', 'LEAD_LIST', '{}', $3)`, [c, ids.tenant, ids.author]);
    await rt.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 1, $4, '{"schemaVersion":1}', $5)`, [v, ids.tenant, c, hash, ids.manager]);
    await rt.query(`update "MarketingCampaign" set status = 'VALIDATING', "currentVersionId" = $2 where id = $1`, [c, v]);
    await rt.query(`update "MarketingCampaign" set status = 'PENDING_APPROVAL', "submittedBy" = $2, "submittedAt" = now(), "approvalBasis" = 'POLICY' where id = $1`, [c, ids.manager]);
    const snapshot = JSON.stringify({ id: pol, version: 2, name: "Big sends", conditions: {}, levels: [{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "ANY_APPROVER" } }] });
    const insertRequest = (id: string, level: number, contentHash = hash, campaign = c, version = v) =>
      rt.query(`insert into "CommunicationApprovalRequest" (id, "tenantId", "campaignId", "versionId", "contentHash", basis, "policyId", "policyVersion", "policySnapshot", level, "levelCount", "approverRule", "requestedBy")
                values ($1, $2, $3, $4, $5, 'POLICY', $6, 2, $7, $8, 2, '{"kind":"ANY_APPROVER"}', $9)`, [id, ids.tenant, campaign, version, contentHash, pol, snapshot, level, ids.manager]);
    const decideSql = `update "CommunicationApprovalRequest" set status = $2, "decidedBy" = $3, "decidedAt" = now(), reason = $4 where id = $1`;

    await refuse(`insert into "CommunicationApprovalRequest" (id, "tenantId", "campaignId", "versionId", "contentHash", basis, level, "levelCount", "approverRule", "requestedBy") values ($1, $2, $3, $4, $5, 'REQUESTED', 1, 1, '{"kind":"ANY_APPROVER"}', $6)`,
      [randomUUID(), ids.tenant, c, v, "b".repeat(64), ids.manager], /APPROVAL_REQUEST_HASH_MISMATCH/, "a request is bound to the version's real hash");
    await rt.query(`savepoint lvl`);
    await rejectsWith(insertRequest(randomUUID(), 2), /APPROVAL_REQUEST_LEVEL_ORDER/, "level 2 needs level 1 approved");
    await rt.query(`rollback to savepoint lvl`);
    const r1 = randomUUID();
    await insertRequest(r1, 1);
    await refuse(`insert into "CommunicationApprovalRequest" (id, "tenantId", "campaignId", "versionId", "contentHash", basis, level, "levelCount", "approverRule", "requestedBy") values ($1, $2, $3, $4, $5, 'REQUESTED', 1, 1, '{"kind":"ANY_APPROVER"}', $6)`,
      [randomUUID(), ids.tenant, c, v, hash, ids.manager], /one_pending_key|version_level_key/, "one open level per campaign");
    for (const self of [ids.author, ids.manager]) {
      await refuse(decideSql, [r1, "APPROVED", self, null], /APPROVAL_SELF_DECISION/, "author / submitter / version author / requester can't decide");
      await refuse(decideSql, [r1, "REJECTED", self, "no"], /APPROVAL_SELF_DECISION/, "nor reject");
    }
    await refuse(decideSql, [r1, "REJECTED", ids.approver, null], /reject_reason/, "a rejection needs a reason");
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, ids.approver], /CAMPAIGN_POLICY_APPROVAL_INCOMPLETE/, "a POLICY approval needs its levels");
    await rt.query(decideSql, [r1, "APPROVED", ids.approver, null]);
    await refuse(decideSql, [r1, "REJECTED", ids.approver2, "late"], /APPROVAL_REQUEST_DECIDED/, "decisions are final");
    await refuse(`update "CommunicationApprovalRequest" set "contentHash" = $2 where id = $1`, [r1, "c".repeat(64)], /APPROVAL_REQUEST_IMMUTABLE/, "binding fixed");
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, ids.approver], /CAMPAIGN_POLICY_APPROVAL_INCOMPLETE/, "level 1 of 2 isn't enough");
    const r2 = randomUUID();
    await insertRequest(r2, 2);
    await refuse(decideSql, [r2, "APPROVED", ids.approver, null], /APPROVAL_SAME_APPROVER/, "the same person can't approve two levels");
    await rt.query(decideSql, [r2, "APPROVED", ids.approver2, null]);
    await refuse(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, ids.approver], /CAMPAIGN_POLICY_APPROVAL_INCOMPLETE/, "the campaign's approver is the last level's");
    await rt.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedBy" = $2, "approvedAt" = now(), "approvedVersionId" = "currentVersionId" where id = $1`, [c, ids.approver2]);
    // Coordinator ruling (system transition): SCHEDULED -> FAILED is in the guard's table now; DRAFT -> FAILED isn't.
    await refuse(`update "MarketingCampaign" set status = 'FAILED' where id = $1`, [c], /CAMPAIGN_INVALID_TRANSITION/, "APPROVED -> FAILED is not a transition");
    await rt.query(`savepoint fail_missed`);
    await rt.query(`update "MarketingCampaign" set status = 'SCHEDULED', "nextOccurrenceAt" = now() where id = $1`, [c]);
    await rt.query(`update "MarketingCampaign" set status = 'FAILED', "nextOccurrenceAt" = null, "statusReason" = 'OCCURRENCE_MISSED' where id = $1`, [c]);
    await refuse(`update "MarketingCampaign" set status = 'SCHEDULED' where id = $1`, [c], /CAMPAIGN_INVALID_TRANSITION/, "FAILED is terminal");
    await rt.query(`rollback to savepoint fail_missed`);
    // Invalidation: once, approved rows only; no delete while the campaign exists.
    await rt.query(`update "CommunicationApprovalRequest" set "invalidatedAt" = now(), "invalidationReason" = 'MATERIAL_CHANGE' where id = $1`, [r1]);
    await refuse(`update "CommunicationApprovalRequest" set "invalidatedAt" = null, "invalidationReason" = null where id = $1`, [r1], /APPROVAL_REQUEST_DECIDED/, "invalidation is recorded once");
    await refuse(`delete from "CommunicationApprovalRequest" where id = $1`, [r2], /APPROVAL_REQUEST_IMMUTABLE/, "requests are history");
    // Legacy campaigns have no requests.
    const legacy = randomUUID();
    await rt.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, "createdBy") values ($1, $2, 'Legacy', 'SMS', $3)`, [legacy, ids.tenant, ids.author]);
    await refuse(`insert into "CommunicationApprovalRequest" (id, "tenantId", "campaignId", "versionId", "contentHash", basis, level, "levelCount", "approverRule", "requestedBy") values ($1, $2, $3, $4, $5, 'REQUESTED', 1, 1, '{"kind":"ANY_APPROVER"}', $6)`,
      [randomUUID(), ids.tenant, legacy, v, hash, ids.manager], /APPROVAL_REQUEST_ENGINE_ONLY|HASH_MISMATCH/, "engine campaigns only");

    // Row security: the other workspace sees nothing and can't write here.
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [ids.other]);
    for (const table of ["CommunicationApprovalPolicy", "CommunicationApprovalRequest"]) {
      assert.equal((await rt.query(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 0, `RLS hides ${table}`);
    }
    await refuse(`insert into "CommunicationApprovalPolicy" (id, "tenantId", name, levels, "createdBy") values ($1, $2, 'x', '[{"approvers":{"kind":"ANY_APPROVER"}}]', $3)`, [randomUUID(), ids.tenant, ids.author], /row-level security/, "can't write into another workspace");
    assert.equal((await rt.query(`update "CommunicationApprovalPolicy" set name = 'x' where id = $1`, [pol])).rowCount, 0, "can't change another workspace's policy");
    await rt.query("rollback");
  });
  // Privileges: full DML for the app login (check 14), RLS on, nothing for PUBLIC, hardened functions.
  const priv = (table: string, p: string) => db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, p]).then(r => r.rows[0].ok as boolean);
  for (const table of ["CommunicationApprovalPolicy", "CommunicationApprovalRequest"]) {
    assert.deepEqual([await priv(table, "SELECT"), await priv(table, "INSERT"), await priv(table, "UPDATE"), await priv(table, "DELETE")], [true, true, true, true], `${table}: app DML`);
    const rls = (await db.query(`select relrowsecurity, pg_get_userbyid(relowner) as owner from pg_class where relname = $1`, [table])).rows[0];
    assert.deepEqual(rls, { relrowsecurity: true, owner: names.owner }, `${table}: RLS on, owned by the migration owner`);
    assert.equal(await db.query(`select has_table_privilege('public', $1, 'SELECT') as ok`, [`public."${table}"`]).then(r => r.rows[0].ok), false, `${table}: nothing for PUBLIC`);
  }
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub from pg_proc where proname in ('communication_approval_policy_guard', 'communication_approval_request_guard', 'marketing_campaign_policy_approval') order by 1`)).rows;
  assert.deepEqual(fns.map(f => [f.proname, f.prosecdef, f.pub]), [["communication_approval_policy_guard", false, false], ["communication_approval_request_guard", false, false], ["marketing_campaign_policy_approval", false, false]]);
  const triggers = (await db.query(`select tgname, tgenabled from pg_trigger where tgname in ('communication_approval_policy_guard', 'communication_approval_request_guard', 'marketing_campaign_policy_approval') order by 1`)).rows;
  assert.deepEqual(triggers.map(t => t.tgenabled), ["A", "A", "A"], "triggers ENABLE ALWAYS");
  console.log("database rules passed (restricted runtime login, RLS on)");
}

// ---------------------------------------------------------------------------------------------
// 3. The service in one ENFORCE_TENANT_RLS mode.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const ids = await seed(db, mode === "owner" ? "own" : "rls");
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const approvals = await import("../src/lib/server/communication-approvals");
  const inbox = await import("../src/lib/server/approval-inbox");
  const gates = await import("../src/lib/server/comm-gates");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const userRow = (id: string, roleId: string, permissions: Record<string, unknown>, admin = false) => ({ id, tenantId: ids.tenant, roleId, isTenantAdmin: admin, role: { permissions } });
  const author = userRow(ids.author, ids.adminRole, { modules: { admin: "full" } }, true);
  const admin2 = userRow(ids.admin2, ids.adminRole, { modules: { admin: "full" } }, true);
  const manager = userRow(ids.manager, ids.mgrRole, { modules: {}, emailCampaignsManage: true });
  const approver = userRow(ids.approver, ids.aprRole, { modules: {}, emailCampaignsApprove: true });
  const approver2 = userRow(ids.approver2, ids.aprRole, { modules: {}, emailCampaignsApprove: true });
  const platform = { id: ids.platform, tenantId: null, isPlatformAdmin: true };
  const as = <T>(user: { id: string; tenantId: string; roleId: string }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId || null, requestId: null }, work);
  const count = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0].n as number;

  const who = await withTransaction({ id: ids.author, tenantId: ids.tenant, roleId: ids.adminRole }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: scoped transactions use the expected login`);
  for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
    await gates.setCommunicationFeatureForPlatform(platform, ids.tenant, { featureKey: key, status: "ENABLED", reason: "P3 pilot" });
  }
  const ready = { name: "Spring intake", subject: "Apply now", body: "Hello", audience: { type: "LEAD_LIST", leadListId: ids.list }, maxRecipients: 5000, purposeKey: "promo" };

  // Policies: admin only; none by default; a created policy is OFF.
  await rejectsWith(as(manager, () => approvals.listApprovalPolicies(manager)), /FORBIDDEN/, "only admins manage approval rules");
  assert.deepEqual((await as(author, () => approvals.listApprovalPolicies(author))).policies, [], `${mode}: no policies by default`);
  const off = (await as(author, () => approvals.createApprovalPolicy(author, { name: "Every campaign", levels: [{ approvers: { kind: "ANY_APPROVER" } }] }))).policy;
  assert.equal(off.enabled, false, "created OFF");
  const c0 = (await as(manager, () => campaigns.createCampaign(manager, ready))).campaign;
  const direct = await as(manager, () => campaigns.requestCampaignTransition(manager, c0.id, { action: "submit", expectedLockVersion: 0 }));
  assert.equal(direct.campaign.status, "APPROVED", `${mode}: a disabled policy means no approval (P3-Q4)`);
  assert.equal(direct.campaign.approvalBasis, "NO_POLICY");
  assert.equal(await count(`select count(*)::int as n from "CommunicationApprovalRequest" where "campaignId" = $1`, [c0.id]), 0);
  // WP-3D (coordinator item): submit froze the audience definition in the same transaction.
  const def0 = (await db.query(`select "definitionHash", "purposeKey" from "MarketingCampaignAudienceDefinition" where "versionId" = $1`, [(direct as { version: { id: string } }).version.id])).rows[0];
  assert.equal(def0?.definitionHash, (direct as { audience: { definitionHash: string } }).audience.definitionHash, `${mode}: definition hash present after submit`);
  assert.equal(def0.purposeKey, "promo");
  const hiddenUser = { id: ids.hidden, tenantId: ids.tenant, roleId: ids.hiddenRole, isTenantAdmin: false, role: { permissions: { modules: {}, emailCampaignsManage: true, fieldPermissions: { leads: { source: "hidden" } } } } };
  const filtered = (await as(hiddenUser, () => campaigns.createCampaign(hiddenUser, { ...ready, name: "Web leads", purposeKey: "promo", audience: { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] } }))).campaign;
  await rejectsWith(as(hiddenUser, () => campaigns.requestCampaignTransition(hiddenUser, filtered.id, { action: "submit", expectedLockVersion: 0 })), /VALIDATION_FAILED/, `${mode}: submit refused when the author can't see a filter field`);
  const refusal = await as(hiddenUser, () => campaigns.requestCampaignTransition(hiddenUser, filtered.id, { action: "submit", expectedLockVersion: 0 }))
    .then(() => null, (error: { details?: { errors?: string[]; fields?: string[] } }) => error.details ?? null);
  assert.deepEqual([refusal?.errors, refusal?.fields], [["FIELD_NOT_PERMITTED"], ["leads.source"]]);
  assert.equal(await count(`select count(*)::int as n from "MarketingCampaignVersion" where "campaignId" = $1`, [filtered.id]), 0, "nothing frozen by the refused submit");
  assert.equal((await db.query(`select status from "MarketingCampaign" where id = $1`, [filtered.id])).rows[0].status, "DRAFT");

  // A two-level policy for marketing sends of 1000+: level 1 any approver, level 2 approver2 or admin2.
  await as(author, () => approvals.archiveApprovalPolicy(author, off.id, { expectedVersion: 1 }));
  const two = (await as(author, () => approvals.createApprovalPolicy(author, {
    name: "Large sends", enabled: true, conditions: { purposes: ["MARKETING"], minRecipients: 1000 },
    levels: [{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "USERS", userIds: [ids.approver2, ids.admin2] } }],
  }))).policy;
  const small = (await as(manager, () => campaigns.createCampaign(manager, { ...ready, name: "Small", maxRecipients: 10 }))).campaign;
  assert.equal((await as(manager, () => campaigns.requestCampaignTransition(manager, small.id, { action: "submit", expectedLockVersion: 0 }))).campaign.status, "APPROVED", "below the threshold: no approval");

  // Coordinator ruling: a one-time campaign whose only occurrence was skipped ends FAILED (system only).
  const once = (await as(manager, () => campaigns.createCampaign(manager, { ...ready, name: "Once", maxRecipients: 10, scheduledAt: new Date(Date.now() + 86_400_000).toISOString(), scheduleTimezone: "Asia/Kolkata" }))).campaign;
  const onceApproved = (await as(manager, () => campaigns.requestCampaignTransition(manager, once.id, { action: "submit", expectedLockVersion: 0 }))).campaign;
  const onceScheduled = (await as(manager, () => campaigns.requestCampaignTransition(manager, once.id, { action: "schedule", expectedLockVersion: onceApproved.lockVersion }))).campaign;
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, once.id, { action: "occurrence_missed", expectedLockVersion: onceScheduled.lockVersion })), /INVALID_INPUT/, "no person can ask for occurrence_missed");
  const failedOnce = await withTransaction({ id: ids.manager, tenantId: ids.tenant, roleId: ids.mgrRole }, tx => campaigns.failMissedOneTimeCampaign(tx, ids.tenant, once.id, { runReason: "MISSED_AFTER_GRACE" }));
  assert.equal(failedOnce?.status, "FAILED");
  assert.deepEqual((await db.query(`select status, "statusReason", "nextOccurrenceAt" from "MarketingCampaign" where id = $1`, [once.id])).rows[0], { status: "FAILED", statusReason: "OCCURRENCE_MISSED", nextOccurrenceAt: null }, `${mode}: SCHEDULED -> FAILED (OCCURRENCE_MISSED)`);
  assert.equal(await withTransaction({ id: ids.manager, tenantId: ids.tenant, roleId: ids.mgrRole }, tx => campaigns.failMissedOneTimeCampaign(tx, ids.tenant, once.id)), null, "a second call does nothing");

  const created = (await as(author, () => campaigns.createCampaign(author, ready))).campaign;
  const pending = await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "submit", expectedLockVersion: 0 })) as { campaign: { status: string; approvalBasis: string; lockVersion: number }; version: { id: string }; approval: { id: string } };
  assert.equal(pending.campaign.status, "PENDING_APPROVAL");
  assert.equal(pending.campaign.approvalBasis, "POLICY");
  const req1 = (await db.query(`select r."contentHash" = v."contentHash" as bound, r."policyId", r."policyVersion", r.level, r."levelCount" from "CommunicationApprovalRequest" r join "MarketingCampaignVersion" v on v.id = r."versionId" where r.id = $1`, [pending.approval.id])).rows[0];
  assert.deepEqual(req1, { bound: true, policyId: two.id, policyVersion: two.version, level: 1, levelCount: 2 }, `${mode}: request bound to the version hash and policy version`);
  assert.ok(await count(`select count(*)::int as n from "Notification" where "tenantId" = $1 and "userId" = $2 and data->>'approvalRequestId' = $3`, [ids.tenant, ids.approver, pending.approval.id]) === 1, `${mode}: approver notified`);
  assert.equal(await count(`select count(*)::int as n from "Notification" where "userId" = $1 and data->>'approvalRequestId' = $2`, [ids.manager, pending.approval.id]), 0, "the submitter is not asked");

  // Self-approval refused at level 1 (author = admin, submitter = manager has no right anyway).
  await rejectsWith(as(author, () => campaigns.requestCampaignTransition(author, created.id, { action: "approve", expectedLockVersion: pending.campaign.lockVersion })), /SELF_APPROVAL_FORBIDDEN/, `${mode}: author refused at level 1`);
  // The shared inbox: an admin sees legacy and engine items; the non-admin approver sees the engine level.
  const legacyId = randomUUID();
  await db.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, body, status, "createdBy", "submittedBy", "updatedAt") values ($1, $2, 'Legacy SMS', 'SMS', 'Hi', 'PENDING_APPROVAL', $3, $3, now())`, [legacyId, ids.tenant, ids.manager]);
  const adminInbox = await as(admin2, () => inbox.listPendingApprovalsForTenant(admin2));
  assert.deepEqual(adminInbox.filter(i => i.entityType === "CAMPAIGN").map(i => i.entityId).sort(), [legacyId, pending.approval.id].sort(), `${mode}: inbox lists legacy and engine campaigns`);
  const approverInbox = await as(approver, () => inbox.listPendingApprovalsForTenant(approver));
  assert.deepEqual(approverInbox.map(i => i.entityId), [pending.approval.id], "a non-admin approver sees the engine level only");
  assert.deepEqual((await as(author, () => inbox.listPendingApprovalsForTenant(author))).filter(i => i.entityId === pending.approval.id), [], "the author doesn't see their own campaign");

  // Level 1 by the approver through the inbox; then the same person can't take level 2.
  const afterL1 = await as(approver, () => inbox.decideApprovalItem(approver, "CAMPAIGN", pending.approval.id, "APPROVE")) as { campaign: { status: string; lockVersion: number }; approval: { id: string; level: number } };
  assert.equal(afterL1.campaign.status, "PENDING_APPROVAL");
  assert.equal(afterL1.approval.level, 2);
  await rejectsWith(as(approver, () => campaigns.requestCampaignTransition(approver, created.id, { action: "approve", expectedLockVersion: afterL1.campaign.lockVersion })), /NOT_DESIGNATED_APPROVER|APPROVER_ALREADY_DECIDED/, "level 2 needs another, named approver");
  await rejectsWith(as(author, () => campaigns.requestCampaignTransition(author, created.id, { action: "approve", expectedLockVersion: afterL1.campaign.lockVersion })), /SELF_APPROVAL_FORBIDDEN/, `${mode}: author refused at level 2`);
  const approved = (await as(approver2, () => campaigns.requestCampaignTransition(approver2, created.id, { action: "approve", expectedLockVersion: afterL1.campaign.lockVersion }))).campaign;
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.approvedBy, ids.approver2);
  assert.ok(await count(`select count(*)::int as n from "Notification" where "userId" = $1 and data->>'kind' = 'COMM_CAMPAIGN_APPROVED'`, [ids.author]) === 1, "author told");
  // Legacy decisions still work through the same inbox.
  await as(admin2, () => inbox.decideApprovalItem(admin2, "CAMPAIGN", legacyId, "APPROVE"));
  assert.equal((await db.query(`select status from "MarketingCampaign" where id = $1`, [legacyId])).rows[0].status, "APPROVED", `${mode}: legacy campaign decided through the inbox`);

  // Run-time recheck: ok for the approved version; refused after a material change.
  const recheck = (versionId: string) => withTransaction({ id: ids.author, tenantId: ids.tenant, roleId: ids.adminRole }, tx => approvals.recheckRunApprovalForRun(tx, { tenantId: ids.tenant, campaignId: created.id, runVersionId: versionId }));
  assert.equal((await recheck(pending.version.id)).ok, true, `${mode}: recheck passes for the approved hash`);
  const edited = await as(manager, () => campaigns.updateCampaign(manager, created.id, { expectedLockVersion: approved.lockVersion, scheduledAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }));
  assert.equal(edited.campaign.status, "DRAFT");
  assert.equal(await count(`select count(*)::int as n from "CommunicationApprovalRequest" where "campaignId" = $1 and "invalidatedAt" is not null`, [created.id]), 2, `${mode}: both approvals invalidated by the schedule change`);
  assert.deepEqual(await recheck(pending.version.id), { ok: false, reason: "CAMPAIGN_NOT_APPROVED" });
  const again = await as(manager, () => campaigns.requestCampaignTransition(manager, created.id, { action: "submit", expectedLockVersion: edited.campaign.lockVersion })) as { campaign: { status: string } };
  assert.equal(again.campaign.status, "PENDING_APPROVAL", "a changed campaign needs approval again");

  // Audit and isolation.
  const audit = (await db.query(`select distinct action from "AuditLog" where "tenantId" = $1 and action like 'COMM_%APPROVAL%' order by 1`, [ids.tenant])).rows.map(r => r.action);
  assert.deepEqual(audit, ["COMM_APPROVAL_POLICY_ARCHIVED", "COMM_APPROVAL_POLICY_CREATED", "COMM_CAMPAIGN_APPROVAL_DECIDED", "COMM_CAMPAIGN_APPROVAL_INVALIDATED", "COMM_CAMPAIGN_APPROVAL_REQUESTED"]);
  const otherAdmin = { id: ids.otherAdmin, tenantId: ids.other, roleId: "", isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } } };
  assert.deepEqual((await as(otherAdmin, () => approvals.listApprovalPolicies(otherAdmin))).policies, [], `${mode}: other workspace sees no policies`);
  await rejectsWith(as(otherAdmin, () => approvals.updateApprovalPolicy(otherAdmin, two.id, { expectedVersion: two.version, enabled: false })), /POLICY_NOT_FOUND/, "nor changes them");

  for (const table of ["MarketingCampaignRun", "MarketingCampaignRecipient", "CommunicationOutbox"]) {
    assert.equal(await count(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [ids.tenant]), 0, `${mode}: nothing in ${table}`);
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
    assert.equal(upgrade.status, 0, `0193 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0193 keeps the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migration 0193: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. check 14), rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      // Idempotent body: the file is applied a second time as the owner and COMMITTED (every constraint,
      // index, trigger and policy is guarded or replaced), and the checks below run on that database.
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("commit");
      assert.equal(hardened().last, "HARDENED", "still HARDENED after applying 0193 twice");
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
    console.log("PASS: 0193 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped, body applied a second time and committed); database rules as a restricted login (policy versioning/archive, SCHEDULED -> FAILED system transition, requests bound to the version hash, level order, one open level, no self-decision, a different approver per level, final decisions, invalidation once, no delete, POLICY approval needs every level, RLS across workspaces, privileges, hardened functions/triggers); service in both ENFORCE_TENANT_RLS modes (audience frozen at submit with its definition hash, FIELD_NOT_PERMITTED refusal; missed one-time campaign -> FAILED, refused to people; no policy = no approval, disabled by default, two-level policy, self-approval refused at both levels, notifications, inbox lists and decides legacy and engine campaigns, invalidation on a schedule change, run-time recheck, audit, tenant isolation, nothing enqueued). No secret printed.");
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
