// Communications P3 WP-3I: end-to-end native check of A/B tests and resends on a DISPOSABLE PostgreSQL 16
// cluster and a THROWAWAY Redis, with the REAL communications service sending to a loopback SES stand-in
// reached by the real AWS SDK clients (COMM_SES_ENDPOINT). Nothing reaches AWS; no dev database.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55740/postgres PSQL_PATH=.../psql \
//   COMM_TEST_REDIS_URL=redis://127.0.0.1:6400/0 P3I_STORAGE_ROOT=<scratch>/p3i-files \
//   P3I_ENFORCE_TENANT_RLS=true|false npx tsx scripts/comm-campaign-ab-resend-e2e.ts
//
// 1. Migration: the chain below 0200 (including WP-3L's 0199 analytics) is bootstrapped by a superuser app login, hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0200 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner: still HARDENED, a rerun skips it, its body re-runs as the owner.
// 2. In the chosen ENFORCE_TENANT_RLS mode (true: tenant work on the NOBYPASSRLS runtime login):
//    - an A/B campaign with 2 variants (subject, template and sender differ) to 1,000 leads: test 20 % split
//      evenly by stable buckets (recomputed independently), one variant per chunk, alternating; the real
//      service sends; DELIVERY projected; clicks recorded; the test run completes and its remainder waits;
//      results with caveats; choosing early refused without "early"; window end -> the author is asked; the
//      author picks B; the remainder (Do not Email re-checked at send) sends B to the rest; campaign COMPLETED;
//    - a resend to non-openers of the remainder: caveat required, too early refused, one active at a time,
//      engagement and Do not Email re-read at start, shares the A/B run's budget (stops BUDGET_EXHAUSTED);
//    - per-run budget on a recurring campaign (two occurrences each spend up to the cap; a resend of the
//      first shares the first one's budget); a follow-up run cancelled; tracking OFF -> no resend;
//    - database rules on the restricted login (one remainder per test run, variant keys A-E, A/B settings
//      frozen outside DRAFT, run history append-only with the new kinds, workspace isolation).
// Opens and clicks: the CRM has no SES open/click ingestion yet (comm.provider_event_inbox accepts neither),
// so the check writes PROVIDER OPEN/CLICK rows into "CommunicationMessageEvent" directly, the table the
// projection's timeline hook writes them to (comm-timeline.ts). Everything generated is removed at the end.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import Redis from "ioredis";
import { seedSendableTenant, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const ROOT = resolve(__dirname, "..");
const PSQL = process.env.PSQL_PATH || "psql";
const MIGRATION = "0200_communication_campaign_ab_resend.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3i_${hex}`;
const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, rt: `${P}_rt`, svc: `${P}_svc` };
const pw = { old: randomBytes(18).toString("hex"), app: randomBytes(18).toString("hex"), owner: randomBytes(18).toString("hex"), rt: randomBytes(18).toString("hex"), svc: randomBytes(18).toString("hex") };
const TEST_ACCOUNT = "111122223333";
const STAFF = ["staff.tester@example.org"];
const APP_URL = "https://crm.example.test";
const POSTAL = "Acme Ltd, 1 Main Road, Pune 411001";
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
const trees: string[] = [];
let preexistingDatabases: string[] = [];
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const ENFORCE = process.env.P3I_ENFORCE_TENANT_RLS === "false" ? "false" : "true";

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55740 && port <= 55749)) throw new Error("Only the disposable WP-3I cluster ports 55740-55749.");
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
function assertTarget(value: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback");
  assert.equal(url.port, adminBaseUrl().port, "the disposable cluster's port");
  assert.equal(url.pathname, `/${names.db}`, "the generated database");
}
function redisUrl() {
  const value = process.env.COMM_TEST_REDIS_URL ?? "";
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1", "loopback Redis");
  assert.equal(url.port, "6400", "the throwaway Redis on 6400");
  return value;
}
function storageRoot() {
  const root = process.env.P3I_STORAGE_ROOT;
  if (!root) throw new Error("Set P3I_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}

function buildTree(upto: "below" | "with" | "all") {
  const dir = mkdtempSync(join(storageRoot(), "..", `p3i-tree-${upto}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (file.endsWith(".sql") && (upto === "all" || (upto === "below" ? file < MIGRATION : file <= MIGRATION))) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function migrate(cwd: string, databaseUrl: string, direct: string, upgrade: boolean) {
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: join(ROOT, "db-bootstrap/base-schema.sql"), TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")) };
}

// ---------------------------------------------------------------------------------------------
// SES stand-in (STS GetCallerIdentity, SESv2 GetAccount and SendEmail), loopback only.
// ---------------------------------------------------------------------------------------------
type Sent = { body: any; messageId: string };
function startStandIn(): Promise<{ server: Server; endpoint: string; sent: Sent[] }> {
  const sent: Sent[] = [];
  let counter = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/") {
        res.writeHead(200, { "content-type": "text/xml" });
        res.end(`<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${TEST_ACCOUNT}:user/test</Arn><UserId>AIDATEST</UserId><Account>${TEST_ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>r</RequestId></ResponseMetadata></GetCallerIdentityResponse>`);
      } else if (req.method === "GET" && req.url === "/v2/email/account") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: "HEALTHY", SendQuota: { Max24HourSend: 1_000_000, MaxSendRate: 500, SentLast24Hours: 0 } }));
      } else if (req.method === "POST" && req.url === "/v2/email/outbound-emails") {
        counter += 1;
        const messageId = `0109019a-p3i-${hex}-${counter}`;
        sent.push({ body: JSON.parse(text), messageId });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ MessageId: messageId }));
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
      }
    });
  });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ server, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent })));
}

// ---------------------------------------------------------------------------------------------
async function main() {
  const root = storageRoot();
  mkdirSync(root, { recursive: true });
  const rUrl = redisUrl();
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  await admin.connect();
  let db: Client | null = null;
  let stand: Awaited<ReturnType<typeof startStandIn>> | null = null;
  const cleanups: Array<() => void> = [];
  try {
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("admin must be a superuser");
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

    // ---- 1. Migration 0200 as the non-superuser owner after hardening ----
    const below = buildTree("below");
    const boot = migrate(below, urlFor(names.app, pw.old, names.db), urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    const withTree = buildTree("with");
    const upgrade = migrate(withTree, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0200 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0200 keeps the database HARDENED");
    const again = migrate(withTree, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    // Later migrations (other agents' work the shared modules already read, e.g. 0197 contact flags read by the
    // WP-H eligibility loader) are applied the same way afterwards.
    const later = migrate(buildTree("all"), urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(later.status, 0, `later migrations failed: ${later.stderr.slice(-3000)}`);
    const laterApplied = later.stdout.split("\n").filter(line => line.startsWith("Applied ")).map(line => line.slice(8));
    assert.equal(hardened().last, "HARDENED", "HARDENED with the later migrations too");
    console.log(`later migrations applied for the current shared modules: ${laterApplied.join(", ") || "none"}`);
    db = new Client({ connectionString: urlFor(null, null, names.db) });
    db.on("error", () => undefined);
    await db.connect();
    assert.equal((await db.query(`select count(*)::int as n from information_schema.columns where table_name = 'MarketingCampaign' and column_name = 'abTest'`)).rows[0].n, 1, "abTest column added");
    // Ordering with WP-3L: its 0199 (analytics), when present, was applied in the bootstrap chain before this 0200.
    const applied = (await db.query(`select id, "appliedAt" from "SchemaMigration" where id in ('0199_communication_analytics.sql', $1)`, [MIGRATION])).rows;
    const analytics = applied.find(r => r.id === "0199_communication_analytics.sql");
    const mine = applied.find(r => r.id === MIGRATION);
    assert.ok(mine, "0200 recorded");
    if (existsSync(join(ROOT, "migrations", "0199_communication_analytics.sql"))) {
      assert.ok(analytics && new Date(analytics.appliedAt).getTime() <= new Date(mine.appliedAt).getTime(), "0199 analytics applied before 0200");
      console.log("order: 0199_communication_analytics.sql applied before 0200_communication_campaign_ab_resend.sql");
    }
    assert.equal((await db.query(`select count(*)::int as n from pg_indexes where indexname = 'MarketingCampaignRun_one_remainder_key'`)).rows[0].n, 1, "one-remainder index");
    const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
    await db.query("begin");
    await db.query(`set local role "${names.owner}"`);
    await db.query(body);
    await db.query("rollback");
    assert.equal((await db.query(`select has_table_privilege($1, 'public."MarketingCampaignRunEvent"', 'UPDATE') as u`, [names.app])).rows[0].u, false, "the app login can't update the run history");
    assert.equal((await db.query(`select has_table_privilege($1, 'public."MarketingCampaignRunEvent"', 'INSERT') as u`, [names.app])).rows[0].u, true);
    ok("0200 applied by the non-superuser owner after hardening: HARDENED kept (run history still append-only for the app login), rerun skipped, body re-runs as the owner");

    // Logins for the e2e (as the WP-J e2e: blanket DML for the runtime login; RLS and triggers decide).
    await db.query(`create role "${names.rt}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.rt}'`);
    createdRoles.push(names.rt);
    await db.query(`create role "${names.svc}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit noreplication password '${pw.svc}'`);
    createdRoles.push(names.svc);
    await db.query(`grant connect on database "${names.db}" to "${names.rt}"`);
    await db.query(`grant usage on schema public to "${names.rt}"`);
    await db.query(`grant select, insert, update, delete on all tables in schema public to "${names.rt}"`);
    await db.query(`grant usage, select, update on all sequences in schema public to "${names.rt}"`);
    await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
    // Review P2-P3 I-1 / G-W1: the restricted tenant runtime login gets NO comm reader grant (the real
    // deployment shape); every tenant-path comm.* read goes through the CRM owner pool.
    assert.equal((await db.query(`select has_schema_privilege($1, 'comm', 'USAGE') as u`, [names.rt])).rows[0].u, false, "the runtime login has no USAGE on schema comm");
    await db.query(`grant connect on database "${names.db}" to "${names.svc}"`);
    await db.query(`select public.comm_admin_grant_service_role($1)`, [names.svc]);

    const appUrl = urlFor(names.app, pw.app, names.db);
    const rtUrl = urlFor(names.rt, pw.rt, names.db);
    const svcUrl = urlFor(names.svc, pw.svc, names.db);
    for (const value of [appUrl, rtUrl, svcUrl]) assertTarget(value);
    Object.assign(process.env, {
      DATABASE_URL: appUrl, DIRECT_DATABASE_URL: appUrl, TENANT_DATABASE_URL: rtUrl, DATABASE_POOL_MAX: "10", REDIS_URL: "", ENFORCE_TENANT_RLS: ENFORCE,
      FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), COMM_TENANT_DISPATCH_ENABLED: "true",
    });
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3ia", keys: { p3ia: randomBytes(32) } }));
    const pool = await import("../src/lib/db/pool");
    pool.getPool().on("error", () => undefined);
    pool.getRuntimePool().on("error", () => undefined);
    stand = await startStandIn();
    try {
      await scenarios(db, stand, rUrl, svcUrl, cleanups);
    } catch (error) {
      // Printed before the cleanup terminates the generated database's connections.
      console.error(`FAILED: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      throw error;
    }
    await pool.closePool().catch(() => undefined);
    assert.equal(hardened().last, "HARDENED", "HARDENED at the end");
    console.log(`PASS: WP-3I A/B tests and resends end to end, ${step} checks (ENFORCE_TENANT_RLS=${ENFORCE}${ENFORCE === "true" ? ", tenant work on the non-bypass runtime login" : ", tenant work on the app login"}; real communications service with the tenant adapter against the loopback SES stand-in). No AWS, no secret printed.`);
  } finally {
    for (const cleanup of cleanups) cleanup();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    if (existsSync(join(root, "tenants"))) for (const dir of readdirSync(join(root, "tenants")).filter(d => d.startsWith("p3i"))) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
    if (stand) {
      stand.server.closeAllConnections();
      await new Promise<void>(done => stand!.server.close(() => done()));
    }
    await db?.end().catch(() => undefined);
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup ${role}: ${error.message}`));
    const left = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (left) console.log(`generated DB/role count after cleanup: ${left.rows[0].dbs}:${left.rows[0].roles}`);
    await admin.end();
    const redis = new Redis(rUrl);
    const keys = await redis.keys(`*p3i${hex}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }
}

// ---------------------------------------------------------------------------------------------
type World = SendableTenant & { manager: any; approver: any; listOf: (source: string) => string; senderB: string };

async function scenarios(db: Client, stand: { endpoint: string; sent: Sent[] }, rUrl: string, svcUrl: string, cleanups: Array<() => void>) {
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const abService = await import("../src/lib/server/communication-campaign-ab");
  const expansion = await import("../src/lib/server/communication-audience-expansion");
  const execution = await import("../src/lib/server/communication-campaign-execution");
  const snapshots = await import("../src/lib/server/comm-sent-snapshots");
  const projection = await import("../src/lib/server/comm-projection");
  const suppression = await import("../src/lib/server/comm-suppression");
  const templates = await import("../src/lib/communication-templates/content");
  const fields = await import("../src/lib/communication-templates/fields");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const ab = await import("../src/lib/communication-campaigns/ab-test");
  const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const intentDeps = { postalAddress: async () => POSTAL };
  const execOptions = { intentDeps, chunkSize: 100, timeBudgetMs: 120_000 };

  const platformUser = randomUUID();
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'P', 'x', $3, now())`, [platformUser, `${platformUser}@test.invalid`, platformRole]);
  const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null, requestId: null }, work);

  async function world(key: string, leads: Record<string, number>): Promise<World> {
    const tenantId = `${P}_${key}`;
    const t = await seedSendableTenant(db, { tenantId, domain: `${key}-${hex}.example`, account: TEST_ACCOUNT, includedQuota: 10_000 });
    await db.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_EMAIL_CAMPAIGNS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
    const mgrRole = randomUUID(), apprRole = randomUUID(), manager = randomUUID(), approver = randomUUID();
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $3, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()), ($2, $3, 'Campaign approver', '{"modules":{},"emailCampaignsApprove":true}', now())`, [mgrRole, apprRole, tenantId]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $3, $4, 'Manager', 'x', $5, now()), ($2, $3, $6, 'Approver', 'x', $7, now())`,
      [manager, approver, tenantId, `${manager}@test.invalid`, mgrRole, `${approver}@test.invalid`, apprRole]);
    await db.query(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
       values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Existing enquirers asked about courses; e2e fixture only.', $3, now(), 5)`, [randomUUID(), tenantId, platformUser]);
    // Warm-up caps (Q13) raised for the workspace and its domain, so the check isn't bounded by stage 0.
    await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'TENANT', 'TENANT', 1000000), ($1, 'DOMAIN', $2, 1000000)`, [tenantId, t.domainId]);
    // A second shared sender on the same verified domain: variant B's sender (spec §14 permits sender variants).
    const senderB = randomUUID();
    await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", status, categories, "updatedAt")
                    values ($1, $2, 'EMAIL', 'Acme Admissions', $3, 'SHARED', $4, 'ACTIVE', '{MARKETING}', now())`, [senderB, tenantId, `admissions@${t.domain}`, t.domainId]);
    await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'AUTOMATION', 'WORKFLOW')`, [randomUUID(), tenantId, senderB]);
    const objectId = randomUUID();
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now())`, [objectId, tenantId]);
    const lists = new Map<string, string>();
    for (const [source, count] of Object.entries(leads)) {
      const ids = Array.from({ length: count }, (_, i) => `${key}-${source}-${String(i).padStart(5, "0")}`);
      await db.query(
        `insert into "Lead" (id, "tenantId", "objectId", name, email, source, status, "ownerId", "createdAt", "updatedAt")
         select x.id, $1, $2, 'Lead ' || x.n, x.email, $3, 'NEW', $4, now(), now() from unnest($5::text[], $6::text[], $7::int[]) as x(id, email, n)`,
        [tenantId, objectId, source, manager, ids, ids.map((_, i) => `success+${key}-${source}-${i}@simulator.amazonses.com`), ids.map((_, i) => i)]);
      const listId = randomUUID();
      await db.query(`insert into "LeadList" (id, "tenantId", name, type, filters) values ($1, $2, $3, 'SMART', $4::jsonb)`,
        [listId, tenantId, `List ${source}`, JSON.stringify({ logic: "AND", conditions: [{ field: "source", operator: "equals", value: source }] })]);
      lists.set(source, listId);
    }
    const load = async (id: string) => (await getCurrentUserById(id)) as any;
    return { ...t, manager: await load(manager), approver: await load(approver), listOf: (source: string) => lists.get(source)!, senderB };
  }

  async function blockTemplate(t: SendableTenant, subject: string, label: string) {
    const validated = templates.validateTemplateContent({ editorType: "blocks", purpose: "MARKETING", subject,
      variables: [{ key: "name", source: "lead", fieldId: "lead_name", required: false, default: "there" }],
      designJson: { schemaVersion: 1, type: "email", blocks: [
        { type: "text", id: "t1", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "name" } }] }] } },
        { type: "button", id: "b1", label, href: "https://example.org/courses" },
        { type: "footer", id: "f1" }] } } as never, { channel: "EMAIL", catalogue: fields.STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
    assert.ok(validated.ok, "block template validates");
    const stored = pipeline.prepareTemplateContentForStorage(validated.ok ? validated.content : (null as never));
    assert.ok(stored.ok, "block template renders for storage");
    const block = stored.ok ? stored.content : (null as never);
    const id = randomUUID();
    await db.query(
      `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody", purpose, "variableSchema", "sanitizerVersion")
       values ($1, $2, 'EMAIL', $3, $4, $5, 'APPROVED', 'blocks', $6::jsonb, $7, $8, $5, 'MARKETING', $9::jsonb, $10)`,
      [id, t.tenantId, `Courses ${id.slice(0, 6)}`, block.subject, block.textBody, JSON.stringify(block.designJson), block.designSchemaVersion, block.htmlBody, JSON.stringify(block.variables), block.sanitizerVersion]);
    return id;
  }

  type Spec = { name: string; source: string; templateId?: string; subject?: string; trackingMode?: "ON" | "OFF"; budgetCredits?: number; policy?: "SNAPSHOT" | "DYNAMIC"; abTest?: Record<string, unknown> };
  async function approved(w: World, spec: Spec) {
    const created = (await as(w.manager, () => campaigns.createCampaign(w.manager, {
      name: spec.name, subject: spec.subject ?? "Courses", ...(spec.templateId ? { templateId: spec.templateId } : { body: "Hello, admissions are open." }),
      senderIdentityId: w.senderId, audience: { type: "LEAD_LIST", leadListId: w.listOf(spec.source) }, audiencePolicy: spec.policy ?? "DYNAMIC", maxRecipients: 5000,
      purposeKey: "promo", trackingMode: spec.trackingMode ?? "ON", utmDefaults: {}, ...(spec.budgetCredits !== undefined ? { budgetCredits: spec.budgetCredits } : {}),
      ...(spec.abTest ? { abTest: spec.abTest } : {}),
    }))).campaign;
    await db.query(`update "MarketingCampaign" set "quietHours" = '{"enabled": false}'::jsonb where id = $1 and status = 'DRAFT'`, [created.id]);
    return (await as(w.manager, () => campaigns.requestCampaignTransition(w.manager, created.id, { action: "submit", expectedLockVersion: 1 }))).campaign;
  }
  const transition = (user: any, id: string, action: string, extra: Record<string, unknown> = {}) => as(user, async () => {
    const current = (await db.query(`select "lockVersion" from "MarketingCampaign" where id = $1`, [id])).rows[0].lockVersion;
    return (await campaigns.requestCampaignTransition(user, id, { action, expectedLockVersion: current, ...extra })).campaign;
  });
  const codeOf = async (work: () => Promise<unknown>) => work().then(() => "OK", (error: any) => (error?.details?.errors?.[0] ?? error?.code ?? String(error)));
  const errorOf = async (work: () => Promise<unknown>) => work().then(() => null, (error: any) => error);
  const runById = async (id: string) => (await db.query(`select * from "MarketingCampaignRun" where id = $1`, [id])).rows[0];
  const campaignStatus = async (id: string) => (await db.query(`select status, "statusReason" from "MarketingCampaign" where id = $1`, [id])).rows[0];
  const outboxOf = async (runId: string) => (await db.query(`select o.id, o.status, o.error, o.recipient, o."campaignVariantKey", o."deliveryState", cr.state as "credit"
      from "CommunicationOutbox" o left join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id where o."campaignRunId" = $1`, [runId])).rows;
  const countBy = (rows: Array<Record<string, any>>, key: string) => rows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [String(row[key])]: (acc[String(row[key])] ?? 0) + 1 }), {});
  const recipientsOf = async (runId: string) => countBy((await db.query(`select status from "MarketingCampaignRecipient" where "runId" = $1`, [runId])).rows, "status");
  async function expandAll(runId: string) {
    for (let i = 0; i < 30; i++) {
      await expansion.processDueAudienceSnapshots({ limit: 20, timeBudgetMs: 60_000 });
      await expansion.processDueAudienceExpansions({ limit: 20, timeBudgetMs: 60_000, chunkSize: 500 });
      const run = await runById(runId);
      if (run.cursor?.phase === "EXPANDED" || run.status === "HELD") return run;
    }
    throw new Error("expansion did not finish");
  }
  async function launched(w: World, spec: Spec) {
    const c = await approved(w, spec);
    assert.equal(c.status, "APPROVED", `approved (${JSON.stringify(c)})`);
    assert.equal((await transition(w.manager, c.id, "launch")).status, "RUNNING");
    const run = (await db.query(`select id from "MarketingCampaignRun" where "campaignId" = $1 order by "createdAt" desc limit 1`, [c.id])).rows[0];
    assert.ok((await execution.startDueCampaignRuns({})).started >= 1);
    await expandAll(run.id);
    return { campaign: c, runId: run.id as string };
  }
  const sentIntents = () => new Set(stand.sent.map(s => s.body.EmailTags.find((t: { Name: string; Value: string }) => t.Name === "crm_intent")?.Value as string));
  async function drain(tenantIds: string[]) {
    for (let i = 0; i < 3000; i++) {
      const left = (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = any($1) and dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING')`, [tenantIds])).rows[0].n;
      if (left === 0) return;
      await sleep(100);
    }
    throw new Error("the service did not drain the queue");
  }
  /** Dispatches the run chunk by chunk (the running service sends meanwhile) until it reaches a final state. */
  async function runToEnd(runId: string, tenantIds: string[]) {
    const tenantId = tenantIds[0];
    for (let i = 0; i < 400; i++) {
      const result = await execution.dispatchRunChunk({ ...execOptions, tenantId, runId });
      if (result.state === "HELD") throw new Error(`run ${runId} held: ${result.reason}`);
      if (result.state !== "CHUNK" && result.state !== "ASSIGNING") {
        await drain(tenantIds);
        await execution.completeRunIfSettled({ tenantId, runId });
      }
      const run = await runById(runId);
      if (["COMPLETED", "PARTIAL", "FAILED", "CANCELLED"].includes(run.status)) return run;
      if (result.state === "WAITING" || result.state === "RETRY") await sleep(50);
    }
    throw new Error(`run ${runId} did not finish (${JSON.stringify(await runById(runId))?.slice(0, 600)})`);
  }
  async function projectDelivery(w: World, runId: string) {
    const attempts = (await db.query(`select o.id, o."providerMessageId", o.recipient, a.id as "attemptId" from "CommunicationOutbox" o join comm.attempt a on a."outboxId" = o.id
        where o."campaignRunId" = $1 and o.status = 'SENT' and coalesce(o."deliveryState", 'NONE') <> 'DELIVERED'`, [runId])).rows;
    if (!attempts.length) return 0;
    const hashes = attempts.map(r => suppression.normalizeRecipientForHash(r.recipient)!);
    await db.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
         "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
       select x.id, 'SES_SQS', 'sns-' || x.id || ':0', encode(sha256(convert_to(x.id, 'UTF8')), 'hex'), $1, 'ap-south-1', $2, x.pmid, 'DELIVERY', null, now(), now(), x.hash, x.domain, true,
              jsonb_build_object('crm_scope', 'T', 'crm_intent', x.intent, 'crm_attempt', x.attempt), '{}'::jsonb
         from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) as x(id, pmid, hash, domain, intent, attempt)`,
      [TEST_ACCOUNT, `unnatify-prod-tenant-${w.opaqueId}-mkt`, attempts.map(() => randomBytes(18).toString("base64url")), attempts.map(r => r.providerMessageId), hashes.map(h => h.hash), hashes.map(h => h.domain),
        attempts.map(r => r.id), attempts.map(r => r.attemptId)]);
    for (let i = 0; i < 60; i++) {
      const result = await projection.projectProviderEvents({ limit: 200, fullSweep: true });
      if (!(result as { examined?: number }).examined && i > 2) break;
    }
    return attempts.length;
  }
  /** Stand-in for SES open/click ingestion (not built yet): PROVIDER rows in the per-message history. */
  async function engage(tenantId: string, outboxIds: string[], type: "OPEN" | "CLICK") {
    if (!outboxIds.length) return;
    await db.query(
      `insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt", "inboxId", "isSimulator")
       select x.id, $1, x.outbox, 'PROVIDER', $2, now(), x.inbox, true from unnest($3::text[], $4::text[], $5::text[]) as x(id, outbox, inbox)`,
      [tenantId, type, outboxIds.map(() => `e${randomBytes(12).toString("hex")}`), outboxIds, outboxIds.map(() => `i${randomBytes(12).toString("hex")}`)]);
  }

  // ---------------------------------------------------------------------------------------------
  const A = await world("a", { ab: 1000, off: 5 });
  const R = await world("r", { rec: 50 });
  const X = await world("x", {});
  const tplA = await blockTemplate(A, "Courses for {{name}}", "See courses");
  const tplB = await blockTemplate(A, "New this spring, {{name}}", "Find your course");
  ok("workspaces seeded (sendable domain, two shared senders, credits, price, campaigns key on, warm-up caps raised; 1,000 + 5 + 50 synthetic simulator leads)");
  const service = await startCommService(stand.endpoint, rUrl, svcUrl, cleanups);
  try {
    // =============================================================================================
    // 1. A/B: 2 variants, 1,000 leads, test 20 %, then the chosen version to the rest
    // =============================================================================================
    const abTest = { variants: [{ key: "B", subject: "New this spring", templateId: tplB, senderIdentityId: A.senderB }], testPercent: 20, metric: "CLICKS", windowHours: 4, winnerRule: "MANUAL" };
    const abCampaign = await approved(A, { name: "Spring A/B", source: "ab", templateId: tplA, subject: "Courses", budgetCredits: 1200, policy: "SNAPSHOT", abTest });
    assert.equal(abCampaign.status, "APPROVED");
    assert.ok(abCampaign.abTest && !("seed" in abCampaign.abTest), "the API shows the A/B settings without the seed");
    const version = (await db.query(`select id, content from "MarketingCampaignVersion" where "campaignId" = $1`, [abCampaign.id])).rows[0];
    const seed = version.content.abTest.seed as string;
    assert.match(seed, /^[0-9a-f]{64}$/);
    assert.deepEqual(version.content.abTest, { schema: 1, testPercent: 20, metric: "CLICKS", windowHours: 4, winnerRule: "MANUAL", seed }, "metric and window frozen into the version");
    const variantRows = (await db.query(`select "variantKey", weight, subject, "templateId", "senderIdentityId" from "MarketingCampaignVariant" where "versionId" = $1 order by "variantKey"`, [version.id])).rows;
    assert.deepEqual(variantRows.map(v => [v.variantKey, v.weight, v.subject, v.templateId, v.senderIdentityId]), [["A", 50, "Courses", tplA, A.senderId], ["B", 50, "New this spring", tplB, A.senderB]]);
    // A material A/B edit of an approved campaign goes back to DRAFT (the settings are content).
    assert.equal(await codeOf(() => db.query(`update "MarketingCampaign" set "abTest" = '{"variants":[{"key":"B"}]}'::jsonb where id = $1`, [abCampaign.id])), "42501", "A/B settings frozen outside DRAFT (database)");
    ok("A/B campaign submitted: 2 variants (subject, template and sender differ) frozen with even weights; metric CLICKS and a 4-hour window frozen in the version with the server's seed; settings frozen outside DRAFT");

    assert.equal((await transition(A.manager, abCampaign.id, "launch")).status, "RUNNING");
    const testRunId = (await db.query(`select id from "MarketingCampaignRun" where "campaignId" = $1`, [abCampaign.id])).rows[0].id as string;
    assert.ok((await execution.startDueCampaignRuns({})).started >= 1);
    const expanded = await expandAll(testRunId);
    assert.equal(Number(expanded.counts.eligible), 1000);
    // First chunk turn: stable buckets assigned after eligibility.
    const first = await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: testRunId });
    assert.equal(first.state, "CHUNK", JSON.stringify(first));
    const assignedEvent = (await db.query(`select details from "MarketingCampaignRunEvent" where "runId" = $1 and kind = 'VARIANTS_ASSIGNED'`, [testRunId])).rows[0].details;
    const rows = (await db.query(`select "normalizedAddress", bucket, "variantKey", status from "MarketingCampaignRecipient" where "runId" = $1`, [testRunId])).rows;
    let mismatches = 0;
    const tally: Record<string, number> = {};
    for (const row of rows) {
      const bucket = ab.abBucket({ runId: testRunId, addressHash: ab.addressHashForBucket(row.normalizedAddress), seed });
      const expected = ab.assignBucket(bucket, { variantKeys: ["A", "B"], testPercent: 20 });
      const key = expected.phase === "TEST" ? expected.variantKey : "HOLDOUT";
      tally[key] = (tally[key] ?? 0) + 1;
      if (row.bucket !== bucket || (expected.phase === "TEST" ? row.variantKey !== expected.variantKey : row.status !== "HELD" || row.variantKey !== null)) mismatches += 1;
    }
    assert.equal(mismatches, 0, "every bucket and variant equals the independent recomputation (re-expansion gives the same buckets)");
    assert.deepEqual(assignedEvent.assigned, { A: tally.A, B: tally.B });
    assert.equal(assignedEvent.holdout, tally.HOLDOUT);
    assert.ok(Math.abs(tally.A + tally.B - 200) <= 40 && Math.abs(tally.A - tally.B) <= 40, `test share ~20 % split evenly (${JSON.stringify(tally)})`);
    ok(`stable buckets after eligibility: A ${tally.A}, B ${tally.B}, held ${tally.HOLDOUT} of 1,000 (test ~20 % split evenly); every bucket recomputed independently from (run, address hash, seed)`);

    const testRun = await runToEnd(testRunId, [A.tenantId]);
    const chunks = (await db.query(`select c."chunkNo", array_agg(distinct r."variantKey") as keys from "MarketingCampaignDispatchChunk" c
        join "MarketingCampaignRecipient" r on r."dispatchChunkId" = c.id where c."runId" = $1 group by c."chunkNo" order by c."chunkNo"`, [testRunId])).rows;
    assert.ok(chunks.every(c => c.keys.length === 1), "one variant per chunk");
    assert.deepEqual(chunks.slice(0, 2).map(c => c.keys[0]), ["A", "B"], "variants alternate chunk by chunk");
    const testRows = await outboxOf(testRunId);
    assert.equal(testRows.length, tally.A + tally.B);
    assert.deepEqual(countBy(testRows, "campaignVariantKey"), { A: tally.A, B: tally.B }, "each message carries its variant");
    const docB = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: testRows.find(r => r.campaignVariantKey === "B")!.id })).document;
    const docA = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: testRows.find(r => r.campaignVariantKey === "A")!.id })).document;
    assert.match(docB.subject, /^New this spring/);
    assert.match(docA.subject, /^Courses for/);
    assert.match(docB.headers.from, /admissions@/, "variant B's own sender");
    assert.match(docA.headers.from, /news@/);
    assert.match(docB.html ?? "", /Find your course/);
    const intents = sentIntents();
    assert.equal(testRows.filter(r => intents.has(r.id)).length, testRows.length, "the real service sent every test message once");
    assert.deepEqual([testRun.status, Number(testRun.counts.abHoldout)], ["COMPLETED", tally.HOLDOUT]);
    const remainder = (await db.query(`select * from "MarketingCampaignRun" where "parentRunId" = $1 and kind = 'REMAINDER'`, [testRunId])).rows[0];
    assert.equal(remainder.status, "DUE");
    assert.equal(remainder.statusReason, "AWAITING_WINNER");
    assert.ok(Math.abs(new Date(remainder.releaseAt).getTime() - (new Date(testRun.finishedAt).getTime() + 4 * 3600_000)) < 5_000, "released at the end of the 4-hour window");
    assert.equal((await campaignStatus(abCampaign.id)).status, "RUNNING", "the campaign waits for its remainder");
    ok(`test phase: ${testRows.length} messages in single-variant chunks alternating A/B, each with its variant's subject, template and sender; the real service sent each once; test run COMPLETED with ${tally.HOLDOUT} held; the remainder waits (DUE until the window ends); campaign RUNNING`);

    // Deliveries and clicks (B clicked more), then results.
    assert.equal(await projectDelivery(A, testRunId), testRows.length);
    const aRows = testRows.filter(r => r.campaignVariantKey === "A"), bRows = testRows.filter(r => r.campaignVariantKey === "B");
    await engage(A.tenantId, aRows.slice(0, 5).map(r => r.id), "CLICK");
    await engage(A.tenantId, bRows.slice(0, 15).map(r => r.id), "CLICK");
    await engage(A.tenantId, [...aRows.slice(0, 30), ...bRows.slice(0, 25)].map(r => r.id), "OPEN");
    const results = (await as(A.manager, () => abService.getCampaignAbResults(A.manager, abCampaign.id))).tests[0];
    const byKey = Object.fromEntries(results.variants.map((v: any) => [v.key, v]));
    assert.deepEqual([byKey.A.delivered, byKey.A.uniqueClicks, byKey.B.delivered, byKey.B.uniqueClicks, byKey.A.uniqueOpens, byKey.B.uniqueOpens], [tally.A, 5, tally.B, 15, 30, 25]);
    assert.ok(Math.abs(byKey.B.rate - 15 / tally.B) < 1e-9 && byKey.B.differenceFromAPoints !== null);
    assert.equal(results.caveats[0], ab.AB_RESULTS_CAVEAT);
    assert.equal(results.window.ended, false);
    const text = JSON.stringify(results);
    for (const pattern of ab.AB_FORBIDDEN_WORDING) assert.doesNotMatch(text, pattern, "no significance wording in the results");
    const peek = await errorOf(() => as(X.manager, () => abService.getCampaignAbResults(X.manager, abCampaign.id)));
    assert.equal(peek?.code, "CAMPAIGN_NOT_FOUND", "another workspace can't read the results");
    ok(`results: rates on each variant's own delivered messages (A ${tally.A}/5 clicks, B ${tally.B}/15), difference from A in points, the fixed caveat, window still open, no significance wording; another workspace refused`);

    const early = await errorOf(() => as(A.manager, () => abService.decideAbWinner(A.manager, abCampaign.id, { action: "select", variantKey: "B" })));
    assert.equal(early?.code, "AB_WINDOW_OPEN");
    assert.ok(early?.details?.earliestAt, "the window's end is given");
    assert.equal(await codeOf(() => as(A.approver, () => abService.decideAbWinner(A.approver, abCampaign.id, { action: "select", variantKey: "B" }))), "FORBIDDEN", "choosing needs the Manage right");
    // The 4 hours pass (moved, not waited): the start job asks the author, then parks the remainder.
    await db.query(`update "MarketingCampaignRun" set "releaseAt" = now() - interval '1 second', reasons = jsonb_set(reasons, '{ab,windowEndsAt}', to_jsonb(to_char((now() - interval '1 second') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) where id = $1`, [remainder.id]);
    const ask = await execution.startDueCampaignRuns({});
    assert.equal(ask.awaitingWinner, 1);
    const parked = await runById(remainder.id);
    assert.ok(new Date(parked.releaseAt).getTime() > Date.now() + 50 * 365 * 86_400_000, "parked until someone chooses");
    assert.ok((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'kind' = 'COMM_CAMPAIGN_AB_PICK_WINNER'`, [A.tenantId])).rows[0].n >= 1);
    assert.equal((await execution.startDueCampaignRuns({})).awaitingWinner, 0, "asked once; not picked again while parked");
    // Do not Email set on 4 held leads after the test: re-checked at send.
    const heldLeads = (await db.query(`select "entityId" from "MarketingCampaignRecipient" where "runId" = $1 and status = 'HELD' order by "entityId" limit 4`, [testRunId])).rows.map(r => r.entityId);
    await db.query(`update "Lead" set "doNotEmail" = true where id = any($1)`, [heldLeads]);
    const pick = await as(A.manager, () => abService.decideAbWinner(A.manager, abCampaign.id, { action: "select", variantKey: "B", reason: "More clicks in this send" }));
    assert.deepEqual([pick.winner?.variantKey, pick.winner?.method, pick.winner?.early], ["B", "MANUAL", false]);
    assert.equal(await codeOf(() => as(A.manager, () => abService.decideAbWinner(A.manager, abCampaign.id, { action: "select", variantKey: "A" }))), "AB_WINNER_ALREADY_CHOSEN");
    ok("winner: choosing before the window ends refused (AB_WINDOW_OPEN with its end) and needs the Manage right; at window end the author is asked once and the remainder parked; the author picks B (manual, recorded with the counts seen)");

    assert.equal((await execution.startDueCampaignRuns({})).started, 1);
    const remStarted = await runById(remainder.id);
    assert.deepEqual([remStarted.status, remStarted.cursor.phase, Number(remStarted.counts.eligible)], ["EXPANDING", "EXPANDED", tally.HOLDOUT]);
    const remRun = await runToEnd(remainder.id, [A.tenantId]);
    const remRows = await outboxOf(remainder.id);
    assert.equal(remRows.length, tally.HOLDOUT - 4);
    assert.ok(remRows.every(r => r.campaignVariantKey === "B"), "the remainder sends the chosen version only");
    assert.deepEqual(await recipientsOf(remainder.id), { QUEUED: tally.HOLDOUT - 4, EXCLUDED: 4 });
    assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignRecipient" where "runId" = $1 and "exclusionReason" = 'DO_NOT_EMAIL'`, [remainder.id])).rows[0].n, 4, "Do not Email re-checked at send");
    const allRecipients = [...testRows, ...remRows].map(r => r.recipient);
    assert.equal(new Set(allRecipients).size, allRecipients.length, "nobody got both phases");
    assert.equal(allRecipients.length, 996);
    assert.equal(remRun.status, "COMPLETED");
    assert.deepEqual(await campaignStatus(abCampaign.id), { status: "COMPLETED", statusReason: null }, "the campaign completes after its remainder");
    ok(`remainder: ${tally.HOLDOUT} held rows materialized from the test run, ${tally.HOLDOUT - 4} sent version B through the same engine, 4 excluded DO_NOT_EMAIL at send; 996 distinct recipients across both phases; campaign COMPLETED`);

    // =============================================================================================
    // 2. Resend to non-openers of the remainder (shares the A/B run's budget of 1,200 credits)
    // =============================================================================================
    assert.equal(await projectDelivery(A, remainder.id), remRows.length);
    await engage(A.tenantId, remRows.slice(0, 300).map(r => r.id), "OPEN");
    await engage(A.tenantId, remRows.slice(300, 340).map(r => r.id), "CLICK");
    const preview = await as(A.manager, () => abService.previewResend(A.manager, abCampaign.id, remainder.id, "NOT_OPENED"));
    const usedSoFar = testRows.length + remRows.length;
    assert.deepEqual([preview.estimatedRecipients, preview.budgetRemaining, preview.problems, preview.caveat], [remRows.length - 340, 1200 - usedSoFar, [], ab.RESEND_CAVEAT]);
    assert.equal(preview.earliestAt, new Date(new Date(remRun.finishedAt).getTime() + 24 * 3600_000).toISOString(), "24 hours after the family's latest send");
    assert.equal(await codeOf(() => as(A.manager, () => abService.requestResend(A.manager, abCampaign.id, remainder.id, { basis: "NOT_OPENED", acknowledgeCaveat: false }))), "RESEND_CAVEAT_NOT_ACKNOWLEDGED");
    const tooEarly = await errorOf(() => as(A.manager, () => abService.requestResend(A.manager, abCampaign.id, remainder.id, { basis: "NOT_OPENED", acknowledgeCaveat: true, sendAt: new Date().toISOString() })));
    assert.deepEqual([tooEarly?.code, tooEarly?.details?.earliestAt], ["RESEND_TOO_EARLY", preview.earliestAt]);
    const resend = await as(A.manager, () => abService.requestResend(A.manager, abCampaign.id, remainder.id, { basis: "NOT_OPENED", acknowledgeCaveat: true }));
    assert.deepEqual([resend.run.kind, resend.run.parentRunId, resend.run.releaseAt, resend.caveat], ["RESEND", remainder.id, preview.earliestAt, ab.RESEND_CAVEAT]);
    assert.equal(await codeOf(() => as(A.manager, () => abService.requestResend(A.manager, abCampaign.id, remainder.id, { basis: "NOT_OPENED", acknowledgeCaveat: true }))), "RESEND_IN_PROGRESS");
    assert.equal((await execution.startDueCampaignRuns({})).examined, 0, "not started before its time");
    // 24 hours pass (moved): 10 more people open meanwhile and 3 others ask not to be emailed.
    const candidates = remRows.slice(340);
    await engage(A.tenantId, candidates.slice(0, 10).map(r => r.id), "OPEN");
    const dneAddresses = candidates.slice(10, 13).map(r => r.recipient);
    await db.query(`update "Lead" set "doNotEmail" = true where "tenantId" = $1 and email = any($2)`, [A.tenantId, dneAddresses]);
    await db.query(`update "MarketingCampaignRun" set "releaseAt" = now() - interval '1 second' where id = $1`, [resend.run.id]);
    assert.equal((await execution.startDueCampaignRuns({})).started, 1);
    const resStarted = await runById(resend.run.id);
    assert.equal(Number(resStarted.counts.eligible), candidates.length - 10, "engagement re-read at start: the 10 late openers are left out");
    const resRun = await runToEnd(resend.run.id, [A.tenantId]);
    const resRows = await outboxOf(resend.run.id);
    const budgetLeft = 1200 - usedSoFar;
    assert.equal(resRows.length, budgetLeft, "the resend spends only what the original run's budget had left");
    assert.deepEqual([resRun.status, resRun.statusReason], ["PARTIAL", "BUDGET_EXHAUSTED"]);
    const openers = new Set([...remRows.slice(0, 340), ...candidates.slice(0, 10)].map(r => r.recipient));
    assert.ok(resRows.every(r => !openers.has(r.recipient) && !dneAddresses.includes(r.recipient)), "never to an opener, a clicker or a Do not Email lead");
    assert.ok(resRows.every(r => r.campaignVariantKey === "B"), "each person gets the version they were sent");
    assert.equal(resRows.filter(r => sentIntents().has(r.id)).length, resRows.length, "the real service sent each once");
    assert.equal((await campaignStatus(abCampaign.id)).status, "COMPLETED", "a resend never moves its campaign's state");
    const again = await as(A.manager, () => abService.previewResend(A.manager, abCampaign.id, remainder.id, "NOT_OPENED"));
    assert.deepEqual(again.problems, ["RESEND_BUDGET_EXHAUSTED"]);
    assert.equal(again.earliestAt, new Date(new Date(resRun.finishedAt).getTime() + 24 * 3600_000).toISOString(), "the next resend waits 24 hours after this one");
    ok(`resend to non-openers: caveat required, too early refused (earliest = the family's latest send + 24 h), one at a time; engagement and Do not Email re-read at send; ${resRows.length} sent (the A/B run's remaining budget) then BUDGET_EXHAUSTED -> PARTIAL; never to openers/clickers/Do not Email; campaign stays COMPLETED; a further resend is refused for the exhausted budget`);

    // =============================================================================================
    // 3. Per-run budget on a recurring campaign; a resend shares its own occurrence's budget
    // =============================================================================================
    const rec = await launched(R, { name: "Weekly digest", source: "rec", budgetCredits: 60, policy: "DYNAMIC" });
    const run1 = rec.runId;
    const recVersion = (await db.query(`select "approvedVersionId" from "MarketingCampaign" where id = $1`, [rec.campaign.id])).rows[0].approvedVersionId;
    // The next occurrence materialised the way WP-3E's scheduler does for a recurring campaign (WP-3A submit
    // still refuses recurrence, so the occurrence is written here): same approved version, DUE later.
    const run2 = randomUUID();
    const nextAt = new Date(Date.now() + 2_000).toISOString();
    await db.query(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "occurrenceKey", "idempotencyKey", "scheduledFor", status, "statusReason", "releaseAt")
                    values ($1, $2, $3, $4, 'RECURRING', $5, $6, $7, 'DUE', 'SCHEDULED_OCCURRENCE', $7)`, [run2, R.tenantId, rec.campaign.id, recVersion, nextAt, `occ:${rec.campaign.id}:${nextAt}`, nextAt]);
    const r1 = await runToEnd(run1, [R.tenantId]);
    assert.deepEqual([r1.status, (await outboxOf(run1)).length], ["COMPLETED", 50], "occurrence 1: 50 of its own 60 credits");
    assert.equal((await campaignStatus(rec.campaign.id)).status, "RUNNING", "the next occurrence keeps the campaign running");
    await sleep(Math.max(0, new Date(nextAt).getTime() - Date.now() + 200));
    assert.ok((await execution.startDueCampaignRuns({})).started >= 1);
    await expandAll(run2);
    const r2 = await runToEnd(run2, [R.tenantId]);
    assert.deepEqual([r2.status, (await outboxOf(run2)).length], ["COMPLETED", 50], "occurrence 2 spends up to the cap again (per run, P3-12), not the 10 left of a per-version budget");
    assert.equal((await campaignStatus(rec.campaign.id)).status, "COMPLETED");
    const r1Rows = await outboxOf(run1);
    assert.equal(await projectDelivery(R, run1), 50);
    await engage(R.tenantId, r1Rows.slice(0, 20).map(r => r.id), "OPEN");
    const recPreview1 = await as(R.manager, () => abService.previewResend(R.manager, rec.campaign.id, run1, "NOT_OPENED"));
    const recPreview2 = await as(R.manager, () => abService.previewResend(R.manager, rec.campaign.id, run2, "NOT_OPENED"));
    assert.deepEqual([recPreview1.estimatedRecipients, recPreview1.budgetRemaining, recPreview2.budgetRemaining], [30, 10, 10], "each occurrence has its own budget family");
    const recResend = await as(R.manager, () => abService.requestResend(R.manager, rec.campaign.id, run1, { basis: "NOT_OPENED", acknowledgeCaveat: true }));
    await db.query(`update "MarketingCampaignRun" set "releaseAt" = now() - interval '1 second' where id = $1`, [recResend.run.id]);
    assert.equal((await execution.startDueCampaignRuns({})).started, 1);
    const rr = await runToEnd(recResend.run.id, [R.tenantId]);
    assert.deepEqual([rr.status, rr.statusReason, (await outboxOf(recResend.run.id)).length], ["PARTIAL", "BUDGET_EXHAUSTED", 10], "the resend shares occurrence 1's budget (10 left)");
    const used = (await db.query(`select o."campaignRunId" as run, sum(cr."capturedCredits")::int as captured from "CommunicationOutbox" o join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id
        where o."tenantId" = $1 group by o."campaignRunId"`, [R.tenantId])).rows;
    const capturedBy = Object.fromEntries(used.map(u => [u.run, u.captured]));
    assert.deepEqual([capturedBy[run1] + capturedBy[recResend.run.id], capturedBy[run2]], [60, 50], "occurrence 1 + its resend = 60 (the cap), occurrence 2 = 50 on its own");
    // A follow-up run can be cancelled on its own (the campaign is COMPLETED and can't be).
    const cancelMe = await as(R.manager, () => abService.requestResend(R.manager, rec.campaign.id, run2, { basis: "NOT_CLICKED", acknowledgeCaveat: true }));
    const cancelledRun = await as(R.manager, () => abService.cancelFollowUpRun(R.manager, rec.campaign.id, cancelMe.run.id, { reason: "Not needed" }));
    assert.equal(cancelledRun.status, "CANCELLED");
    assert.equal((await runById(cancelMe.run.id)).status, "CANCELLED");
    assert.equal(await codeOf(() => as(R.manager, () => abService.cancelFollowUpRun(R.manager, rec.campaign.id, run1, {}))), "RUN_NOT_CANCELLABLE", "a main occurrence is stopped through the campaign, not here");
    ok("per-run budget (P3-12) on recurring occurrences: occurrence 1 sent 50 of 60, occurrence 2 sent 50 on its own cap; a resend of occurrence 1 (30 non-openers) sent 10 and stopped BUDGET_EXHAUSTED (60 captured for the family); a follow-up run cancelled on its own");

    // =============================================================================================
    // 4. Tracking OFF: no resend to "non-openers"
    // =============================================================================================
    const off = await launched(A, { name: "Untracked", source: "off", trackingMode: "OFF" });
    await runToEnd(off.runId, [A.tenantId]);
    const offPreview = await as(A.manager, () => abService.previewResend(A.manager, off.campaign.id, off.runId, "NOT_OPENED"));
    assert.ok(offPreview.problems.includes("RESEND_REQUIRES_TRACKING"));
    assert.equal(await codeOf(() => as(A.manager, () => abService.requestResend(A.manager, off.campaign.id, off.runId, { basis: "NOT_OPENED", acknowledgeCaveat: true }))), "RESEND_REQUIRES_TRACKING");
    const runsList = await as(A.manager, () => abService.listCampaignRuns(A.manager, abCampaign.id));
    assert.deepEqual(runsList.runs.map((r: any) => r.kind).sort(), ["ONE_TIME", "REMAINDER", "RESEND"]);
    ok("tracking OFF: resend refused (RESEND_REQUIRES_TRACKING); the run list shows the A/B test, its remainder and its resend");
  } finally {
    const drained = await service.running.shutdown.shutdown("test");
    assert.equal(drained.abandoned, 0);
    service.cleanup();
  }

  // ---- Database rules as the restricted runtime login ----
  const rt = new Client({ connectionString: urlFor(names.rt, pw.rt, names.db) });
  rt.on("error", () => undefined);
  await rt.connect();
  try {
    const abRun = (await db.query(`select r.id, r."tenantId", r."campaignId", r."versionId" from "MarketingCampaignRun" r where r."tenantId" = $1 and r.kind = 'ONE_TIME' and exists (select 1 from "MarketingCampaignRun" c where c."parentRunId" = r.id and c.kind = 'REMAINDER')`, [A.tenantId])).rows[0];
    const scoped = async (tenantId: string, work: () => Promise<unknown>) => {
      await rt.query("begin");
      await rt.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      try { return await work(); } finally { await rt.query("rollback"); }
    };
    await scoped(A.tenantId, async () => {
      await assert.rejects(rt.query(`insert into "MarketingCampaignRun" (id, "tenantId", "campaignId", "versionId", kind, "parentRunId", "occurrenceKey", "idempotencyKey", status) values ($1, $2, $3, $4, 'REMAINDER', $5, $6, $6, 'PENDING')`,
        [randomUUID(), A.tenantId, abRun.campaignId, abRun.versionId, abRun.id, `dup:${randomUUID()}`]), /MarketingCampaignRun_one_remainder_key|duplicate key/);
    });
    await scoped(A.tenantId, async () => {
      await rt.query(`update "MarketingCampaignRecipient" set "variantKey" = 'E' where id = (select id from "MarketingCampaignRecipient" where "runId" = $1 limit 1)`, [abRun.id]);
    });
    await scoped(A.tenantId, async () => {
      await assert.rejects(rt.query(`update "MarketingCampaignRecipient" set "variantKey" = 'F' where id = (select id from "MarketingCampaignRecipient" where "runId" = $1 limit 1)`, [abRun.id]), /p3_values_check/);
    });
    await scoped(A.tenantId, async () => {
      await assert.rejects(rt.query(`update "MarketingCampaign" set "abTest" = null where id = $1`, [abRun.campaignId]), /CAMPAIGN_CONTENT_LOCKED/);
    });
    await scoped(A.tenantId, async () => {
      await assert.rejects(rt.query(`update "MarketingCampaignRunEvent" set reason = 'x' where "runId" = $1 and kind = 'VARIANTS_ASSIGNED'`, [abRun.id]), /CAMPAIGN_RUN_EVENT_IMMUTABLE/);
    });
    const seen = await scoped(X.tenantId, async () => (await rt.query(`select (select count(*)::int from "MarketingCampaignRun" where "campaignId" = $1) as runs, (select count(*)::int from "MarketingCampaignRunEvent" where "campaignId" = $1) as events`, [abRun.campaignId])).rows[0]);
    assert.deepEqual(seen, { runs: 0, events: 0 }, "another workspace sees none of A's runs or run history");
  } finally {
    await rt.end();
  }
  ok("database rules (restricted runtime login): one remainder per test run; variant keys A-E (F refused); A/B settings frozen outside DRAFT; run history (with the new kinds) append-only; runs and history isolated by workspace");
}

async function startCommService(endpoint: string, rUrl: string, svcUrl: string, cleanups: Array<() => void>) {
  const contracts = await import("../packages/communication-contracts/src/index");
  const { loadConfig } = await import("../apps/communications/src/config");
  const { startService } = await import("../apps/communications/src/service");
  const helpers = await import("../tests/communications-service/helpers");
  const fixtures = await import("../tests/communications-service/ses/fixtures");
  const claims = await import("../src/lib/server/comm-claims");
  const outcomes = await import("../src/lib/server/comm-outcomes");
  const support = await import("../src/lib/server/comm-operation-support");
  const settings = support.readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true" });
  const key = { id: "k1", secret: helpers.SIGNING_SECRET };
  const crmFetch = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const text = String(init?.body ?? "");
    const verified = await contracts.verifyCommRequest(new Headers(init?.headers).get("x-comm-signature"), { method: "POST", path: url.pathname, body: text }, { current: key }, async () => true, Math.floor(Date.now() / 1000));
    if (!verified.ok) return new Response("{}", { status: 404 });
    const op = url.pathname.replace("/api/internal/communications/", "");
    const body = JSON.parse(text);
    const reply = (result: { ok: true; value: unknown } | { ok: false; code: string; httpStatus: number }) =>
      result.ok ? new Response(JSON.stringify(result.value), { status: 200, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify({ error: result.code }), { status: result.httpStatus });
    if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "p3i", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200 });
    if (op === "claim") return reply(await claims.claimCommWork(contracts.ClaimRequest.parse(body), { settings }));
    if (op === "eligibility") return reply(await claims.checkCommEligibility(contracts.EligibilityRequest.parse(body), { settings }));
    if (op === "payload") return reply(await claims.fetchCommPayload(contracts.PayloadRequest.parse(body), { settings }));
    if (op === "outcome") return reply(await outcomes.reportCommOutcome(contracts.OutcomeReport.parse(body), { settings }));
    if (op === "release") return reply(await claims.releaseCommClaim(contracts.ReleaseRequest.parse(body), { settings }));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const tenantAws = "[comm-send-tenant]\naws_access_key_id = AKIATESTTENANTSEND04\naws_secret_access_key = tenantSendSecretValue0123456789abcdefghi\n";
  const secrets = helpers.makeSecretsDir({ ...helpers.senderFiles(), comm_database_url: svcUrl, comm_redis_url: rUrl, comm_aws_sender_tenant: tenantAws }, 0o400);
  cleanups.push(secrets.cleanup);
  const config = loadConfig({
    COMM_ROLE: "sender", COMM_ENV: "development", COMM_SECRETS_DIR: secrets.dir, CRM_INTERNAL_BASE_URL: "http://web:3000",
    COMM_SERVICE_ENABLED: "true", COMM_DISPATCH_WORKLOADS: "campaign,interactive,transactional", COMM_TENANT_SEND_ENABLED: "true",
    COMM_QUEUE_PREFIX: `p3i${hex}`, COMM_LIMITS_KEY_PREFIX: `p3i${hex}`,
    ...fixtures.sesEnv({ COMM_SES_ENDPOINT: endpoint, COMM_SES_SEND_MODE: "allowlist", COMM_SES_TEST_RECIPIENTS: STAFF.join(","), COMM_SES_EXPECTED_ACCOUNT_ID: TEST_ACCOUNT }),
  } as Record<string, string>, { uid: 10010 });
  const { log, lines } = helpers.silentLog();
  const running = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch, dispatch: { runtimeOptions: { idleMs: { campaign: 50, interactive: 50, transactional: 50 } }, heartbeatIntervalMs: 500 } });
  assert.ok(running.dispatch, "dispatcher started");
  assert.ok(running.tenantSes, "tenant adapter built (COMM_TENANT_SEND_ENABLED + usable tenant credential)");
  return { running, lines, cleanup: secrets.cleanup };
}

// The cleanup drops the generated database WITH (FORCE): connections still open in pools end with 57P01.
process.on("uncaughtException", error => {
  if (/terminat/i.test(String((error as Error)?.message ?? error))) return;
  console.error(error);
  process.exitCode = 1;
});

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
