// Communications P3 WP-3E: migration 0190 and the campaign scheduler on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55661/postgres PSQL_PATH=... npx tsx scripts/comm-campaign-schedule-smoke.ts
//
// 1. The chain below 0186 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0186..0191 (the P3 chain the service code needs, as
//    production will apply it) are applied by db-migrate-local.js --upgrade as the NON-superuser migration owner. The database stays HARDENED (check-db-roles.sql); a rerun skips 0190
//    and the file body can be run again as the owner.
// 2. Database rules as a generated restricted runtime login (NOBYPASSRLS, app.tenant_id set): the DUE
//    state and its shape, scheduled runs only for the approved version of an engine campaign, immutable
//    run identity, the frozen schedule JSON shape, DUE runs cancelled when the campaign goes back to DRAFT,
//    row security across workspaces, hardened trigger functions.
// 3. The scheduler and the calendar, once with ENFORCE_TENANT_RLS=false (owner pool) and once with
//    ENFORCE_TENANT_RLS=true (restricted runtime pool): a one-time campaign made through the WP-3A service
//    becomes one DUE run within the grace; CONCURRENT materialisers create exactly one run per
//    occurrence (also when the advance is lost and they race on the unique key); after the 30-minute grace
//    the occurrence is SKIPPED and the author notified (Notification row, MARKETING) and audited; a
//    recurring campaign after an outage gets only its latest occurrence (earlier ones superseded) and is
//    advanced; launch stays refused (VALIDATION_FAILED: WP-3F run-start checks); reopening cancels the DUE run; the calendar
//    is permission-checked and workspace-scoped; nothing is written to recipients or the outbox.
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
const MIGRATION = "0190_communication_campaign_scheduling.sql";
// The P3 migrations (0186 onwards) are applied by the non-superuser owner AFTER hardening, as production
// will apply them. (Bootstrapping 0186 before hardening leaves crm_owner without UPDATE on
// "MarketingCampaignVersion", so foreign-key checks into it fail: finding P3E-F1 in the WP-3E report.)
const FIRST_OWNER_MIGRATION = "0186_communication_campaign_foundation.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3e_${hex}`;
const LON = "Europe/London";
const MIN = 60_000;
const DAY = 86_400_000;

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
  const dir = mkdtempSync(join(tmpdir(), `comm-p3e-${upgrade ? "up" : "pre"}-`));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // The upgrade world carries every migration from 0186 to the latest (final gate 2026-12-15, as in
    // comm-domain-registry-smoke.ts): the service code reads later columns (e.g. 0200's "abTest").
    if (file.endsWith(".sql") && (upgrade ? file >= FIRST_OWNER_MIGRATION : file < FIRST_OWNER_MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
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

type Ids = { tenant: string; other: string; author: string; approver: string; manager: string; viewer: string; otherAdmin: string; adminRole: string; mgrRole: string; aprRole: string; viewRole: string; list: string; platform: string };

async function seed(db: Client, tag: string): Promise<Ids> {
  const ids: Ids = {
    tenant: `${P}_${tag}_t`, other: `${P}_${tag}_o`, author: randomUUID(), approver: randomUUID(), manager: randomUUID(), viewer: randomUUID(), otherAdmin: randomUUID(),
    adminRole: randomUUID(), mgrRole: randomUUID(), aprRole: randomUUID(), viewRole: randomUUID(), list: randomUUID(), platform: randomUUID(),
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
  await db.query(`insert into "LeadList" (id, "tenantId", name, type) values ($1, $2, 'Spring list', 'STATIC')`, [ids.list, ids.tenant]);
  return ids;
}

/**
 * An engine campaign walked to SCHEDULED in SQL, through the same guard trigger as the service. (The
 * WP-3A service refuses recurrence until it adopts WP-3E, and its submit path is being changed by WP-3H,
 * whose migration 0193 doesn't apply yet; so the scheduler is tested against campaigns made here.)
 */
async function scheduledCampaignSql(db: Client, ids: Ids, opts: { name?: string; recurrence?: Record<string, unknown>; scheduledAt?: string; timezone: string; next: string; missedRunPolicy?: Record<string, unknown>; quietHours?: Record<string, unknown> }) {
  const quietHours = opts.quietHours ?? { enabled: false };
  const id = randomUUID();
  const version = randomUUID();
  await db.query(
    `insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", subject, body, "createdBy", "scheduleTimezone", recurrence, "scheduledAt", "missedRunPolicy", "quietHours", "updatedAt")
     values ($1, $2, $9, 'COMM_V1', 'EMAIL', 'BROADCAST', 'LEAD_LIST', $3, 'Digest', 'Hello', $4, $5, $6, $7, $8, $10, now())`,
    [id, ids.tenant, { leadListId: ids.list }, ids.author, opts.timezone, opts.recurrence ?? null, opts.scheduledAt ?? null, opts.missedRunPolicy ?? null, opts.name ?? "Recurring digest", quietHours],
  );
  const content = { schemaVersion: 1, schedule: { scheduledAt: opts.scheduledAt ?? null, timezone: opts.timezone, recurrence: opts.recurrence ?? null, missedRunPolicy: opts.missedRunPolicy ?? null }, quietHours };
  await db.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 1, $4, $5, $6)`, [version, ids.tenant, id, "c".repeat(64), content, ids.manager]);
  await db.query(`update "MarketingCampaign" set status = 'VALIDATING', "currentVersionId" = $2 where id = $1`, [id, version]);
  await db.query(`update "MarketingCampaign" set status = 'APPROVED', "approvedVersionId" = $2, "approvedAt" = now(), "approvalBasis" = 'NO_POLICY' where id = $1`, [id, version]);
  await db.query(`update "MarketingCampaign" set status = 'SCHEDULED', "nextOccurrenceAt" = $2 where id = $1`, [id, opts.next]);
  return { id, version };
}

// ---------------------------------------------------------------------------------------------
// 2. Database rules as the restricted runtime login.
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client) {
  const ids = await seed(db, "sql");
  const { id: c, version: v } = await scheduledCampaignSql(db, ids, { scheduledAt: "2027-01-20T09:00:00.000Z", timezone: LON, next: "2027-01-20T09:00:00.000Z" });
  const legacy = randomUUID();
  await db.query(`insert into "MarketingCampaign" (id, "tenantId", name, channel, "createdBy", "updatedAt") values ($1, $2, 'Legacy', 'EMAIL', $3, now())`, [legacy, ids.tenant, ids.author]);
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
    const insertRun = `insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey", "scheduledFor", status, "statusReason", "releaseAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;
    const key = "2027-01-20T09:00:00.000Z";
    // DUE shape.
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:${key}`, key, "DUE", "ON_TIME", null], /schedule_shape/, "a DUE run has a release time");
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:${key}`, null, "DUE", "ON_TIME", key], /schedule_shape/, "a DUE run has its occurrence");
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:${key}`, key, "SKIPPED", null, null], /schedule_shape/, "a SKIPPED run says why");
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:${key}`, key, "WAITING", "x", key], /status_check/, "status set is closed");
    // Only the approved version of an engine campaign.
    const other = randomUUID();
    await db.query(`insert into "MarketingCampaignVersion" (id, "tenantId", "campaignId", "versionNumber", "contentHash", content, "createdBy") values ($1, $2, $3, 2, $4, '{}', $5)`, [other, ids.tenant, c, "d".repeat(64), ids.manager]);
    await refuse(insertRun, [randomUUID(), ids.tenant, c, other, "ONE_TIME", key, `occ:${c}:${key}`, key, "DUE", "ON_TIME", key], /CAMPAIGN_RUN_VERSION_NOT_APPROVED/, "never an unapproved version");
    const run = randomUUID();
    await rt.query(insertRun, [run, ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:${key}`, key, "DUE", "ON_TIME", key]);
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", key, `occ:${c}:x`, key, "DUE", "ON_TIME", key], /MarketingCampaignRun_occurrence_key/, "one run per occurrence");
    // Run identity never changes; status may.
    await refuse(`update "MarketingCampaignRun" set "occurrenceKey" = 'moved' where id = $1`, [run], /CAMPAIGN_RUN_IDENTITY_IMMUTABLE/, "occurrence key immutable");
    await refuse(`update "MarketingCampaignRun" set "versionId" = $2 where id = $1`, [run, other], /CAMPAIGN_RUN_IDENTITY_IMMUTABLE/, "version immutable");
    await refuse(`update "MarketingCampaignRun" set "scheduledFor" = now() where id = $1`, [run], /CAMPAIGN_RUN_IDENTITY_IMMUTABLE/, "scheduled instant immutable");
    // Frozen schedule JSON shape on engine rows (in DRAFT, where content may change).
    const draft = randomUUID();
    await rt.query(`insert into "MarketingCampaign" (id, "tenantId", name, engine, channel, "campaignType", "audienceType", "audienceConfig", "createdBy") values ($1, $2, 'D', 'COMM_V1', 'EMAIL', 'BROADCAST', 'LEAD_LIST', '{}', $3)`, [draft, ids.tenant, ids.author]);
    await refuse(`update "MarketingCampaign" set recurrence = '{"freq":"HOURLY","time":"09:00","startDate":"2027-01-01"}' where id = $1`, [draft], /schedule_shape/, "only DAILY/WEEKLY/MONTHLY");
    await refuse(`update "MarketingCampaign" set "missedRunPolicy" = '{"lateSend":true,"lateSendMaxMinutes":1441}' where id = $1`, [draft], /schedule_shape/, "late send at most 24 h");
    await refuse(`update "MarketingCampaign" set "missedRunPolicy" = '{"lateSend":true,"lateSendMaxMinutes":"x"}' where id = $1`, [draft], /schedule_shape/, "late-send window is a number");
    await refuse(`update "MarketingCampaign" set recurrence = '{"freq":"DAILY","time":"09:00","startDate":"2027-01-01"}', "scheduledAt" = now() where id = $1`, [draft], /schedule_shape/, "one-time or recurring, not both");
    await rt.query(`update "MarketingCampaign" set recurrence = '{"freq":"DAILY","time":"09:00","startDate":"2027-01-01"}', "missedRunPolicy" = '{"lateSend":true,"lateSendMaxMinutes":1440}' where id = $1`, [draft]);
    // Legacy campaigns get no scheduled runs.
    await refuse(insertRun, [randomUUID(), ids.tenant, legacy, v, "ONE_TIME", "k", "k", key, "DUE", "ON_TIME", key], /CAMPAIGN_RUN_ENGINE_REQUIRED/, "no scheduled runs for legacy campaigns");
    // Back to DRAFT (approval dropped): the DUE run is cancelled in the same statement.
    await rt.query(`update "MarketingCampaign" set status = 'DRAFT', "approvedVersionId" = null, "approvedAt" = null, "approvalBasis" = null, "nextOccurrenceAt" = null where id = $1`, [c]);
    assert.deepEqual((await rt.query(`select status, "statusReason" from "MarketingCampaignRun" where id = $1`, [run])).rows[0], { status: "CANCELLED", statusReason: "CAMPAIGN_REOPENED" });
    // Row security: the other workspace sees no runs and can't write one here.
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [ids.other]);
    assert.equal((await rt.query(`select count(*)::int as n from "MarketingCampaignRun" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 0, "RLS hides runs");
    await refuse(insertRun, [randomUUID(), ids.tenant, c, v, "ONE_TIME", "k2", "k2", key, "SKIPPED", "MISSED_AFTER_GRACE", null], /row-level security|CAMPAIGN_RUN_ENGINE_REQUIRED/, "can't write into another workspace");
    await rt.query("rollback");
  });
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as pub, proconfig from pg_proc where proname in ('marketing_campaign_run_guard', 'marketing_campaign_cancel_due_runs') order by 1`)).rows;
  assert.deepEqual(fns.map(f => [f.proname, f.prosecdef, f.pub]), [["marketing_campaign_cancel_due_runs", false, false], ["marketing_campaign_run_guard", false, false]]);
  assert.ok(fns.every(f => (f.proconfig ?? []).some((c: string) => c.startsWith("search_path="))), "fixed search_path");
  const triggers = (await db.query(`select tgname, tgenabled from pg_trigger where tgname in ('marketing_campaign_run_guard', 'marketing_campaign_cancel_due_runs') order by 1`)).rows;
  assert.deepEqual(triggers.map(t => [t.tgname, t.tgenabled]), [["marketing_campaign_cancel_due_runs", "A"], ["marketing_campaign_run_guard", "A"]], "triggers ENABLE ALWAYS");
  console.log("database rules passed (restricted runtime login, RLS on)");
}

// ---------------------------------------------------------------------------------------------
// 3. Scheduler and calendar in one ENFORCE_TENANT_RLS mode.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const ids = await seed(db, mode === "owner" ? "own" : "rls");
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const scheduler = await import("../src/lib/server/communication-campaign-schedule");
  const schedule = await import("../src/lib/communication-campaigns/schedule");
  const gates = await import("../src/lib/server/comm-gates");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const userRow = (id: string, roleId: string, tenantId: string, permissions: Record<string, unknown>, admin = false) => ({ id, tenantId, roleId, isTenantAdmin: admin, role: { permissions } });
  const manager = userRow(ids.manager, ids.mgrRole, ids.tenant, { modules: {}, emailCampaignsManage: true });
  const approver = userRow(ids.approver, ids.aprRole, ids.tenant, { modules: {}, emailCampaignsApprove: true });
  const viewer = userRow(ids.viewer, ids.viewRole, ids.tenant, { modules: { leads: "read" } });
  const otherAdmin = userRow(ids.otherAdmin, "", ids.other, { modules: { admin: "full" } }, true);
  const author = userRow(ids.author, ids.adminRole, ids.tenant, { modules: { admin: "full" } }, true);
  const platform = { id: ids.platform, tenantId: null, isPlatformAdmin: true };
  const as = <T>(user: { id: string; tenantId: string; roleId: string }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId || null, requestId: null }, work);

  const who = await withTransaction({ id: "", tenantId: ids.tenant, roleId: null }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "restricted" ? names.runtime : names.app, `${mode}: worker transactions use the expected login`);
  for (const tenant of [ids.tenant, ids.other]) {
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await gates.setCommunicationFeatureForPlatform(platform, tenant, { featureKey: key, status: "ENABLED", reason: "P3 pilot" });
    }
  }
  // Each mode works in its own future window so the two modes never see each other's due occurrences.
  const base = Math.ceil((Date.now() + (mode === "owner" ? 2 * 3600_000 : 60 * DAY)) / MIN) * MIN;
  const at = (offset: number) => new Date(base + offset).toISOString();
  const runsOf = async (campaignId: string) => (await db.query(`select id, kind, status, "statusReason", "occurrenceKey", "idempotencyKey", "scheduledFor", "releaseAt", "versionId", reasons from "MarketingCampaignRun" where "campaignId" = $1 order by "scheduledFor"`, [campaignId])).rows;
  const campaignOf = async (campaignId: string) => (await db.query(`select status, "nextOccurrenceAt", "lockVersion" from "MarketingCampaign" where id = $1`, [campaignId])).rows[0];

  // One-time campaigns, SCHEDULED with nextOccurrenceAt = the approved send time (what the WP-3A schedule
  // transition stores). A keeps the column-default quiet hours (21:00-09:00 in the workspace zone).
  const DEFAULT_QUIET = { enabled: true, start: "21:00", end: "09:00" };
  const oneTime = async (name: string, scheduledAt: string, quietHours?: Record<string, unknown>) =>
    scheduledCampaignSql(db, ids, { name, scheduledAt, timezone: LON, next: scheduledAt, quietHours });
  const a = await oneTime("On time", at(0), DEFAULT_QUIET);
  const b = await oneTime("Raced", at(DAY));
  const c = await oneTime("Missed", at(2 * DAY));

  // A: within the grace -> one DUE run; the campaign stays SCHEDULED; launch still refused.
  const resultA = await scheduler.materializeDueCampaignOccurrences({ now: new Date(base + 5 * MIN) });
  assert.equal(resultA.failed, 0, `${mode}: no failures`);
  const runsA = await runsOf(a.id);
  assert.equal(runsA.length, 1);
  assert.equal(runsA[0].status, "DUE");
  assert.equal(runsA[0].statusReason, "ON_TIME");
  assert.equal(runsA[0].occurrenceKey, at(0));
  assert.equal(runsA[0].idempotencyKey, `occ:${a.id}:${at(0)}`);
  // Quiet hours are evaluated in the workspace zone (no TenantConfig here = Asia/Kolkata).
  const nowA = new Date(base + 5 * MIN);
  const expectedRelease = schedule.quietHoursReleaseAt(nowA, schedule.effectiveQuietHours(DEFAULT_QUIET, "Asia/Kolkata")) ?? nowA;
  assert.equal(new Date(runsA[0].releaseAt).toISOString(), expectedRelease.toISOString());
  assert.equal(runsA[0].reasons.quietHoursDeferred, expectedRelease.getTime() > nowA.getTime());
  const afterA = await campaignOf(a.id);
  assert.equal(afterA.status, "SCHEDULED");
  assert.equal(afterA.nextOccurrenceAt, null);
  await rejectsWith(as(manager, () => campaigns.requestCampaignTransition(manager, a.id, { action: "launch", expectedLockVersion: afterA.lockVersion })), /VALIDATION_FAILED/, `${mode}: launch still refused with a DUE run (WP-3F run-start checks; no sending setup)`);
  assert.equal((await runsOf(b.id)).length, 0, "B is not due yet");

  // B: six concurrent materialisers -> exactly one run.
  const nowB = new Date(base + DAY + 5 * MIN);
  const raced = await Promise.all(Array.from({ length: 6 }, () => scheduler.materializeDueCampaignOccurrences({ now: nowB })));
  assert.equal(raced.reduce((n, r) => n + r.failed, 0), 0, `${mode}: concurrent runs don't fail`);
  assert.equal(raced.reduce((n, r) => n + r.due, 0), 1, `${mode}: exactly one materialiser created B's run`);
  assert.equal((await runsOf(b.id)).length, 1, `${mode}: one run per occurrence under concurrency`);
  // The advance is lost (a restart, a stale replica): six more race on the unique occurrence key.
  await db.query(`update "MarketingCampaign" set "nextOccurrenceAt" = $2 where id = $1`, [b.id, at(DAY)]);
  const reraced = await Promise.all(Array.from({ length: 6 }, () => scheduler.materializeDueCampaignOccurrences({ now: nowB })));
  assert.equal(reraced.reduce((n, r) => n + r.failed + r.due + r.skipped, 0), 0, `${mode}: no new run, no failure`);
  assert.equal(reraced.reduce((n, r) => n + r.alreadyMaterialised, 0), 1, `${mode}: the claim found the existing run (ON CONFLICT DO NOTHING)`);
  assert.equal((await runsOf(b.id)).length, 1);
  assert.equal((await campaignOf(b.id)).nextOccurrenceAt, null);

  // C: 31 minutes late -> SKIPPED, the author notified (MARKETING) and audited.
  const resultC = await scheduler.materializeDueCampaignOccurrences({ now: new Date(base + 2 * DAY + 31 * MIN) });
  assert.equal(resultC.skipped, 1);
  const runsC = await runsOf(c.id);
  assert.equal(runsC.length, 1);
  assert.deepEqual([runsC[0].status, runsC[0].statusReason, runsC[0].releaseAt], ["SKIPPED", "MISSED_AFTER_GRACE", null]);
  const notices = (await db.query(`select "userId", category, title, message, data from "Notification" where "tenantId" = $1 order by "createdAt"`, [ids.tenant])).rows;
  assert.equal(notices.length, 1, `${mode}: one notice`);
  assert.equal(notices[0].userId, ids.author, "the campaign's author is notified");
  assert.equal(notices[0].category, "MARKETING");
  assert.equal(notices[0].data.runId, runsC[0].id);
  assert.match(notices[0].message, /couldn't start within 30 minutes, so it was skipped and nothing was sent/);
  const audit = (await db.query(`select action, count(*)::int as n from "AuditLog" where "tenantId" = $1 and action like 'COMM_CAMPAIGN_OCCURRENCE_%' group by action order by action`, [ids.tenant])).rows;
  assert.deepEqual(audit.map(r => [r.action, r.n]), [["COMM_CAMPAIGN_OCCURRENCE_DUE", 2], ["COMM_CAMPAIGN_OCCURRENCE_SKIPPED", 1]]);
  // Run again: nothing new, no second notice.
  await scheduler.materializeDueCampaignOccurrences({ now: new Date(base + 2 * DAY + 32 * MIN) });
  assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 1);

  // Recurring (made in SQL: WP-3A still refuses recurrence at submit): daily 09:00 London. After an
  // outage, only the latest occurrence runs; the earlier ones are superseded; the schedule advances.
  const startDay = new Date(base + 3 * DAY).toISOString().slice(0, 10);
  const rule = schedule.recurrenceSchema.parse({ freq: "DAILY", time: "09:00", startDate: startDay });
  const occ = [...schedule.occurrencesBetween(rule, LON, new Date(base + 3 * DAY - DAY), new Date(base + 12 * DAY), 10).occurrences];
  const r = await scheduledCampaignSql(db, ids, { recurrence: rule, timezone: LON, next: occ[0].at.toISOString() });
  const resultR = await scheduler.materializeDueCampaignOccurrences({ now: new Date(occ[3].at.getTime() + 10 * MIN) });
  assert.equal(resultR.failed, 0);
  const runsR = await runsOf(r.id);
  assert.equal(runsR.length, 1, `${mode}: no burst of old occurrences`);
  assert.deepEqual([runsR[0].kind, runsR[0].status, runsR[0].occurrenceKey, runsR[0].reasons.supersededOccurrences, runsR[0].versionId], ["RECURRING", "DUE", occ[3].at.toISOString(), 3, r.version]);
  assert.equal(new Date((await campaignOf(r.id)).nextOccurrenceAt).toISOString(), occ[4].at.toISOString(), "advanced to the next future occurrence");

  // Calendar: either right reads; no right is refused; another workspace sees nothing of this one.
  const calendar = await as(approver, () => scheduler.getCampaignCalendar(approver, { from: new Date(base - 3600_000).toISOString(), to: new Date(base + 9 * DAY).toISOString() }));
  const forR = calendar.occurrences.filter(o => o.campaignId === r.id);
  assert.equal(forR[0].source, "RUN");
  assert.equal(forR[0].occurrenceKey, occ[3].at.toISOString());
  assert.deepEqual(forR.slice(1, 3).map(o => [o.source, o.occurrenceAt, o.scheduleLocalDateTime.slice(11)]), [["SCHEDULED", occ[4].at.toISOString(), "09:00"], ["SCHEDULED", occ[5].at.toISOString(), "09:00"]]);
  assert.deepEqual(calendar.occurrences.filter(o => ([a.id, b.id, c.id] as string[]).includes(o.campaignId)).map(o => [o.campaignName, o.runStatus]), [["On time", "DUE"], ["Raced", "DUE"], ["Missed", "SKIPPED"]]);
  await rejectsWith(as(viewer, () => scheduler.getCampaignCalendar(viewer, {})), /FORBIDDEN/, `${mode}: no campaign right, no calendar`);
  const foreign = await as(otherAdmin, () => scheduler.getCampaignCalendar(otherAdmin, { from: new Date(base - 3600_000).toISOString(), to: new Date(base + 9 * DAY).toISOString() }));
  assert.deepEqual(foreign.occurrences, [], `${mode}: calendar is workspace-scoped`);

  // Reopening the recurring campaign (approval dropped) cancels its DUE run. The same column change the
  // WP-3A transition function makes for "reopen", in a workspace transaction of this mode's login (the
  // function itself now also closes WP-3H approval requests, whose migration 0193 doesn't apply yet).
  await as(author, () => withTransaction({ id: ids.author, tenantId: ids.tenant, roleId: ids.adminRole }, tx => tx.query(
    `update "MarketingCampaign" set status = 'DRAFT', "approvedVersionId" = null, "approvedBy" = null, "approvedAt" = null, "approvalBasis" = null, "nextOccurrenceAt" = null
     where "tenantId" = $1 and id = $2 and status = 'SCHEDULED'`, [ids.tenant, r.id])));
  assert.deepEqual((await runsOf(r.id)).map(row => [row.status, row.statusReason]), [["CANCELLED", "CAMPAIGN_REOPENED"]], `${mode}: reopen cancels DUE runs`);

  // Nothing was sent or queued.
  for (const table of ["MarketingCampaignRecipient", "CommunicationOutbox"]) {
    assert.equal((await db.query(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [ids.tenant])).rows[0].n, 0, `${mode}: nothing in ${table}`);
  }
  console.log(`scheduler checks passed (${mode === "owner" ? "ENFORCE_TENANT_RLS=false, owner pool" : "ENFORCE_TENANT_RLS=true, restricted runtime pool"})`);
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
    assert.equal(upgrade.status, 0, `0190 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0190 keeps the database HARDENED");
    const again = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log("migration 0190: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql), rerun skipped");

    await withClient(urlFor(null, null, names.db), async db => {
      for (const fn of ["marketing_campaign_run_guard", "marketing_campaign_cancel_due_runs"]) {
        assert.equal((await db.query(`select pg_get_userbyid(proowner) as o from pg_proc where proname = $1`, [fn])).rows[0].o, names.owner, `${fn} owned by the migration owner`);
      }
      // Idempotent body: running the file's statements again as the owner changes nothing and fails nothing.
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
    console.log("PASS: 0190 applied by the non-superuser owner after hardening (still HARDENED, rerun skipped, body re-runnable); database rules as a restricted login (DUE shape, approved-version-only scheduled runs, immutable run identity, schedule JSON shape, DUE runs cancelled on reopen, RLS, hardened trigger functions); scheduler in both ENFORCE_TENANT_RLS modes (DUE within the grace, concurrent materialisers create one run per occurrence incl. a race on the unique key, SKIPPED + author notice + audit after the grace with no second notice, recurring outage -> latest occurrence only and advanced, launch still refused, reopen cancels DUE runs, calendar permission-checked and workspace-scoped, nothing enqueued). No secret printed.");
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
  // The PostgreSQL error context (which trigger or statement) when there is one; never a value.
  const where = (error as { where?: string })?.where;
  console.error(error instanceof Error ? (error.stack ?? error.message) : error, where ? `\ncontext: ${where}` : "");
  process.exitCode = 1;
});
