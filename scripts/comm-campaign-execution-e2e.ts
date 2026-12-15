// Communications P3 WP-3F: end-to-end native check of campaign execution on a DISPOSABLE PostgreSQL 16
// cluster and a THROWAWAY Redis, with the REAL communications service sending to a loopback SES stand-in
// reached by the real AWS SDK clients (COMM_SES_ENDPOINT). Nothing reaches AWS; no dev database.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55720/postgres PSQL_PATH=.../psql \
//   COMM_TEST_REDIS_URL=redis://127.0.0.1:6398/0 P3F_STORAGE_ROOT=<scratch>/p3f-files \
//   npx tsx scripts/comm-campaign-execution-e2e.ts
//
// 1. Migration: the chain below 0196 is bootstrapped by a superuser app login, hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0196 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner: still HARDENED (check-db-roles.sql incl. the new append-only table), a
//    rerun skips it, its body re-runs as the owner. Logins: the hardened app login (BYPASSRLS, like crm_app),
//    a NOBYPASSRLS runtime login, the communications service login (0172 grant function).
// 2. With ENFORCE_TENANT_RLS=true (tenant work on the restricted runtime login):
//    - a scheduled one-time campaign to 1,000 synthetic leads (snapshot audience, block template with a
//      tracked button link and UTM): DUE -> started -> snapshot + expansion (WP-3D) -> DISPATCHING -> chunks of
//      at most 100 through the P2 WP-J send intent -> the real service sends -> DELIVERY events projected ->
//      run COMPLETED, credits captured, campaign COMPLETED;
//    - pause mid-run releases the reservations of unclaimed messages (a message claimed concurrently is left
//      alone), resume continues; tracking OFF reaches the link policy;
//    - cancel; a budget cap -> PARTIAL; the Q13 warm-up allowance -> waiting; a reputation-PAUSED tenant held;
//      an approval invalidated before start -> held; two tenants interleaved fairly; a crash after the intent
//      committed and a crash before it -> resumed with no double send; the release job; a stalled-run alert;
//    - the bulk credit reservation (WP-I reserveCreditsBulk) against the per-recipient loop (timed).
// Everything generated is removed at the end and the leftover count is printed. No secret is printed.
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
const MIGRATION = "0196_communication_campaign_execution.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3f_${hex}`;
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

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  // WP-3F's ports, WP-3I's (which re-runs this check after extending the engine), or the WP-3P fixes' (F4 re-run).
  if (!((port >= 55720 && port <= 55729) || (port >= 55740 && port <= 55749) || (port >= 55820 && port <= 55829))) throw new Error("Only the disposable WP-3F/WP-3I/WP-3P cluster ports 55720-55729 / 55740-55749 / 55820-55829.");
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
  assert.ok(url.port === "6398" || url.port === "6400" || url.port === "6402", "the throwaway Redis on 6398 (WP-3F), 6400 (WP-3I) or 6402 (WP-3P fixes)");
  return value;
}
function storageRoot() {
  const root = process.env.P3F_STORAGE_ROOT;
  if (!root) throw new Error("Set P3F_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}

function buildTree(upto: "below" | "with" | "all") {
  const dir = mkdtempSync(join(storageRoot(), "..", `p3f-tree-${upto}-`));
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
        const messageId = `0109019a-p3f-${hex}-${counter}`;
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

    // ---- 1. Migration 0196 as the non-superuser owner after hardening ----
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
    assert.equal(upgrade.status, 0, `0196 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0196 keeps the database HARDENED (incl. the new append-only table)");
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
    for (const table of ["MarketingCampaignDispatchChunk", "MarketingCampaignRunEvent"]) {
      assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
    }
    const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
    await db.query("begin");
    await db.query(`set local role "${names.owner}"`);
    await db.query(body);
    await db.query("rollback");
    assert.equal((await db.query(`select has_table_privilege($1, 'public."MarketingCampaignRunEvent"', 'UPDATE') as u`, [names.app])).rows[0].u, false, "the app login can't update the run history");
    assert.equal((await db.query(`select has_table_privilege($1, 'public."MarketingCampaignRunEvent"', 'INSERT') as u`, [names.app])).rows[0].u, true);
    ok("0196 applied by the non-superuser owner after hardening: HARDENED kept, rerun skipped, body re-runs as the owner; run history append-only for the app login");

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
      DATABASE_URL: appUrl, DIRECT_DATABASE_URL: appUrl, TENANT_DATABASE_URL: rtUrl, DATABASE_POOL_MAX: "10", REDIS_URL: "", ENFORCE_TENANT_RLS: "true",
      FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), COMM_TENANT_DISPATCH_ENABLED: "true",
    });
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3fa", keys: { p3fa: randomBytes(32) } }));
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
    console.log(`PASS: WP-3F campaign execution end to end, ${step} checks (ENFORCE_TENANT_RLS=true, tenant work on the non-bypass runtime login; real communications service with the tenant adapter against the loopback SES stand-in). No AWS, no secret printed.`);
  } finally {
    for (const cleanup of cleanups) cleanup();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    if (existsSync(join(root, "tenants"))) for (const dir of readdirSync(join(root, "tenants")).filter(d => d.startsWith("p3f"))) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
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
    const keys = await redis.keys(`*p3f${hex}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }
}

// ---------------------------------------------------------------------------------------------
type World = SendableTenant & { manager: any; approver: any; listOf: (source: string) => string };

async function scenarios(db: Client, stand: { endpoint: string; sent: Sent[] }, rUrl: string, svcUrl: string, cleanups: Array<() => void>) {
  const campaigns = await import("../src/lib/server/communication-campaigns");
  const schedule = await import("../src/lib/server/communication-campaign-schedule");
  const expansion = await import("../src/lib/server/communication-audience-expansion");
  const execution = await import("../src/lib/server/communication-campaign-execution");
  const runControl = await import("../src/lib/server/communication-campaign-run-control");
  const approvals = await import("../src/lib/server/communication-approvals");
  const credits = await import("../src/lib/server/comm-credits");
  const snapshots = await import("../src/lib/server/comm-sent-snapshots");
  const projection = await import("../src/lib/server/comm-projection");
  const suppression = await import("../src/lib/server/comm-suppression");
  const templates = await import("../src/lib/communication-templates/content");
  const fields = await import("../src/lib/communication-templates/fields");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const intentDeps = { postalAddress: async () => POSTAL };
  const execOptions = { intentDeps, chunkSize: 100, timeBudgetMs: 180_000 };

  const platformUser = randomUUID();
  const platformRole = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'P', 'x', $3, now())`, [platformUser, `${platformUser}@test.invalid`, platformRole]);

  const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null, requestId: null }, work);

  async function world(key: string, leads: Record<string, number>, options: { includedQuota?: number; capOverride?: number } = {}): Promise<World> {
    const tenantId = `${P}_${key}`;
    const t = await seedSendableTenant(db, { tenantId, domain: `${key}-${hex}.example`, account: TEST_ACCOUNT, includedQuota: options.includedQuota ?? 5000 });
    await db.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_EMAIL_CAMPAIGNS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId]);
    const mgrRole = randomUUID(), apprRole = randomUUID(), manager = randomUUID(), approver = randomUUID();
    await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $3, 'Campaign manager', '{"modules":{},"emailCampaignsManage":true}', now()), ($2, $3, 'Campaign approver', '{"modules":{},"emailCampaignsApprove":true}', now())`, [mgrRole, apprRole, tenantId]);
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $3, $4, 'Manager', 'x', $5, now()), ($2, $3, $6, 'Approver', 'x', $7, now())`,
      [manager, approver, tenantId, `${manager}@test.invalid`, mgrRole, `${approver}@test.invalid`, apprRole]);
    await db.query(
      `insert into "CommunicationConsentPurpose" (id, "tenantId", key, label, category, "consentMode", "lawfulBasis", "lawfulBasisStatement", "lawfulBasisSetBy", "lawfulBasisSetAt", "sortOrder")
       values ($1, $2, 'promo', 'Promotions', 'MARKETING', 'OPT_OUT', 'LEGITIMATE_INTEREST', 'Existing enquirers asked about courses; e2e fixture only.', $3, now(), 5)`, [randomUUID(), tenantId, platformUser]);
    if (options.capOverride) {
      await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'TENANT', 'TENANT', $2)`, [tenantId, options.capOverride]);
      // The sending domain has its own Q13 warm-up cap (500/day at stage 0): raised with the workspace's, except for the warm-up check.
      if (options.capOverride > 1000) await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'DOMAIN', $2, $3)`, [tenantId, t.domainId, options.capOverride]);
    }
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
    return { ...t, manager: await load(manager), approver: await load(approver), listOf: (source: string) => lists.get(source)! };
  }

  async function blockTemplate(t: SendableTenant) {
    const validated = templates.validateTemplateContent({ editorType: "blocks", purpose: "MARKETING", subject: "Courses for {{name}}",
      variables: [{ key: "name", source: "lead", fieldId: "lead_name", required: false, default: "there" }],
      designJson: { schemaVersion: 1, type: "email", blocks: [
        { type: "text", id: "t1", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "name" } }] }] } },
        { type: "button", id: "b1", label: "See courses", href: "https://example.org/courses" },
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

  type CampaignSpec = { name: string; source: string; templateId?: string; scheduledAt?: string; trackingMode?: "ON" | "OFF"; utm?: Record<string, string>; budgetCredits?: number; policy?: "SNAPSHOT" | "DYNAMIC"; requestApproval?: boolean };
  async function approved(w: World, spec: CampaignSpec) {
    const created = (await as(w.manager, () => campaigns.createCampaign(w.manager, {
      name: spec.name, subject: "Courses", ...(spec.templateId ? { templateId: spec.templateId } : { body: "Hello, admissions are open." }),
      senderIdentityId: w.senderId, audience: { type: "LEAD_LIST", leadListId: w.listOf(spec.source) }, audiencePolicy: spec.policy ?? "DYNAMIC", maxRecipients: 5000,
      purposeKey: "promo", trackingMode: spec.trackingMode ?? "ON", utmDefaults: spec.utm ?? {}, ...(spec.budgetCredits !== undefined ? { budgetCredits: spec.budgetCredits } : {}),
      ...(spec.scheduledAt ? { scheduledAt: spec.scheduledAt, scheduleTimezone: "Asia/Kolkata" } : {}),
    }))).campaign;
    // Quiet hours (B10 default 21:00-09:00 in the workspace zone) off, so the check runs at any hour.
    await db.query(`update "MarketingCampaign" set "quietHours" = '{"enabled": false}'::jsonb where id = $1 and status = 'DRAFT'`, [created.id]);
    const submitted = await as(w.manager, () => campaigns.requestCampaignTransition(w.manager, created.id, { action: "submit", expectedLockVersion: 1, ...(spec.requestApproval ? { requestApproval: true } : {}) }));
    return submitted.campaign;
  }
  const transition = (w: World, user: any, id: string, action: string, extra: Record<string, unknown> = {}) => as(user, async () => {
    const current = (await db.query(`select "lockVersion" from "MarketingCampaign" where id = $1`, [id])).rows[0].lockVersion;
    return (await campaigns.requestCampaignTransition(user, id, { action, expectedLockVersion: current, ...extra })).campaign;
  });
  const codeOf = async (work: () => Promise<unknown>) => work().then(() => "OK", (error: any) => (error?.details?.errors?.[0] ?? error?.code ?? String(error)));
  const runOf = async (campaignId: string) => (await db.query(`select * from "MarketingCampaignRun" where "campaignId" = $1 order by "createdAt" desc limit 1`, [campaignId])).rows[0];
  const campaignStatus = async (id: string) => (await db.query(`select status, "statusReason" from "MarketingCampaign" where id = $1`, [id])).rows[0];
  const outboxOf = async (runId: string) => (await db.query(`select o.id, o.status, o.error, o.recipient, o."idempotencyKey", o."campaignVariantKey", o."entryPoint", o."snapshotId", cr.state as "credit"
      from "CommunicationOutbox" o left join "CommunicationCreditReservation" cr on cr."tenantId" = o."tenantId" and cr."intentRef" = o.id where o."campaignRunId" = $1`, [runId])).rows;
  const countBy = (rows: Array<Record<string, any>>, key: string) => rows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row[key]]: (acc[row[key]] ?? 0) + 1 }), {});
  const recipientsOf = async (runId: string) => countBy((await db.query(`select status from "MarketingCampaignRecipient" where "runId" = $1`, [runId])).rows, "status");
  async function expandAll(runId: string) {
    for (let i = 0; i < 20; i++) {
      await expansion.processDueAudienceSnapshots({ limit: 20, timeBudgetMs: 60_000 });
      await expansion.processDueAudienceExpansions({ limit: 20, timeBudgetMs: 60_000, chunkSize: 500 });
      const run = await runOf((await db.query(`select "campaignId" from "MarketingCampaignRun" where id = $1`, [runId])).rows[0].campaignId);
      if (run.cursor?.phase === "EXPANDED" || run.status === "HELD") return run;
    }
    throw new Error("expansion did not finish");
  }
  async function launched(w: World, spec: CampaignSpec) {
    const c = await approved(w, spec);
    const running = await transition(w, w.manager, c.id, "launch");
    assert.equal(running.status, "RUNNING");
    const run = await runOf(c.id);
    assert.deepEqual([run.status, run.statusReason, run.executionOwnerId], ["DUE", "LAUNCHED", w.manager.id]);
    const started = await execution.startDueCampaignRuns({});
    assert.ok(started.started >= 1);
    assert.equal((await runOf(c.id)).status, "PENDING");
    await expandAll(run.id);
    return { campaign: c, runId: run.id as string };
  }

  // ---------------------------------------------------------------------------------------------
  // Worlds
  // ---------------------------------------------------------------------------------------------
  const A = await world("a", { main: 1000, pause: 250, cancel: 150, crash: 250, appr: 20 }, { capOverride: 1_000_000 });
  const B = await world("b", { budget: 200 }, { capOverride: 1_000_000 });
  const C = await world("c", { warm: 50 }, { capOverride: 30 });
  const D = await world("d", { rep: 20 }, { capOverride: 1_000_000 });
  const E = await world("e", { fair: 200 }, { capOverride: 1_000_000 });
  const F = await world("f", { fair: 200 }, { capOverride: 1_000_000 });
  const G = await world("g", {}, { includedQuota: 150 });
  const tplA = await blockTemplate(A);
  ok("seven workspaces seeded (sendable: verified domain, READY sets, shared sender, credits, price; campaigns key on; opt-out-basis purpose; synthetic simulator leads in lists)");

  // ---- Scheduled campaigns, due together ----
  const dueAt = new Date(Date.now() + 9_000).toISOString();
  const main = await approved(A, { name: "Spring intake", source: "main", templateId: tplA, scheduledAt: dueAt, policy: "SNAPSHOT", trackingMode: "ON", utm: { utm_source: "crm", utm_campaign: "spring" } });
  assert.equal(main.status, "APPROVED");
  await transition(A, A.manager, main.id, "schedule");
  const rep = await approved(D, { name: "Paused tenant", source: "rep", scheduledAt: dueAt });
  await transition(D, D.manager, rep.id, "schedule");
  const appr = await approved(A, { name: "Reviewed", source: "appr", scheduledAt: dueAt, requestApproval: true });
  assert.equal(appr.status, "PENDING_APPROVAL");
  assert.equal((await transition(A, A.approver, appr.id, "approve")).status, "APPROVED");
  await transition(A, A.manager, appr.id, "schedule");
  // Reputation: workspace D PAUSED (enforced, as a Super Admin pause or an enforced evaluation leaves it).
  await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", state, "observedState") values ($1, 'TENANT', 'TENANT', 'PAUSED', 'PAUSED')
                  on conflict ("tenantId", scope, "scopeKey") do update set state = 'PAUSED', "observedState" = 'PAUSED'`, [D.tenantId]);
  const repLaunch = await approved(D, { name: "Paused tenant send now", source: "rep" });
  assert.equal(await codeOf(() => transition(D, D.manager, repLaunch.id, "launch")), "REPUTATION_PAUSED", "launch re-checks everything a start checks");
  assert.equal((await campaignStatus(repLaunch.id)).status, "APPROVED");
  // The reviewed campaign's approval is invalidated while it stays SCHEDULED (WP-3H closeApprovalRequests).
  await withTransaction({ id: "", tenantId: A.tenantId }, tx => approvals.closeApprovalRequests(tx, A.tenantId, appr.id, "E2E_INVALIDATED"));
  ok("scheduled: a 1,000-lead snapshot campaign, a campaign in a reputation-PAUSED workspace, a reviewed campaign whose approval was then invalidated; launch in the paused workspace refused (REPUTATION_PAUSED) with nothing changed");

  // ---- Bulk credit reservation (WP-I) vs the per-recipient loop, timed on the runtime login ----
  {
    const N = 100;
    const timed = async (work: (tx: any) => Promise<void>) => {
      const started = process.hrtime.bigint();
      await withTransaction({ id: "", tenantId: G.tenantId }, async tx => { await work(tx); throw new Error("ROLLBACK_MEASURE"); }).catch((error: Error) => { if (error.message !== "ROLLBACK_MEASURE") throw error; });
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const loops: number[] = [], bulks: number[] = [];
    for (let round = 0; round < 3; round++) {
      loops.push(await timed(async tx => { for (let i = 0; i < N; i++) assert.ok((await credits.reserveCredits(tx, { tenantId: G.tenantId, intentRef: `m-${round}-${i}`, recipients: 1, category: "MARKETING" })).ok); }));
      bulks.push(await timed(async tx => { assert.ok((await credits.reserveCreditsBulk(tx, { tenantId: G.tenantId, category: "MARKETING", items: Array.from({ length: N }, (_, i) => ({ intentRef: `b-${round}-${i}`, recipients: 1 })) })).ok); }));
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[1];
    console.log(`measure: reserve ${N} credits one by one (reserveCredits) median ${median(loops).toFixed(1)} ms; in one bulk call (reserveCreditsBulk) median ${median(bulks).toFixed(1)} ms`);
    // Correctness: all or nothing, replay, conflict, ledger consistency.
    const refs = Array.from({ length: 100 }, (_, i) => ({ intentRef: `keep-${i}`, recipients: 1 }));
    const first = await withTransaction({ id: "", tenantId: G.tenantId }, tx => credits.reserveCreditsBulk(tx, { tenantId: G.tenantId, category: "MARKETING", items: refs }));
    assert.ok(first.ok && !first.replay && first.reservations.length === 100);
    const replay = await withTransaction({ id: "", tenantId: G.tenantId }, tx => credits.reserveCreditsBulk(tx, { tenantId: G.tenantId, category: "MARKETING", items: refs }));
    assert.ok(replay.ok && replay.replay, "a repeat replays");
    const over = await withTransaction({ id: "", tenantId: G.tenantId }, tx => credits.reserveCreditsBulk(tx, { tenantId: G.tenantId, category: "MARKETING", items: Array.from({ length: 100 }, (_, i) => ({ intentRef: `over-${i}`, recipients: 1 })) }));
    assert.deepEqual(over.ok ? null : [over.code, over.available], ["QUOTA_EXCEEDED", 50], "beyond the quota: refused, all or nothing");
    await assert.rejects(withTransaction({ id: "", tenantId: G.tenantId }, tx => credits.reserveCreditsBulk(tx, { tenantId: G.tenantId, category: "MARKETING", items: [...refs.slice(0, 5), { intentRef: "new-1", recipients: 1 }] })), /RESERVATION_CONFLICT/);
    const ledger = (await db.query(`select (select count(*)::int from "CommunicationCreditReservation" where "tenantId" = $1) as reservations,
        (select sum("reservedCredits")::int from "CommunicationCreditBucket" where "tenantId" = $1) as reserved,
        (select count(*)::int from "CommunicationCreditEntry" where "tenantId" = $1 and "entryType" = 'RESERVE') as entries`, [G.tenantId])).rows[0];
    assert.deepEqual(ledger, { reservations: 100, reserved: 100, entries: 100 }, "one reservation, allocation and RESERVE entry per intent; nothing from the refused or rolled-back calls");
    ok(`WP-I reserveCreditsBulk: all-or-nothing (QUOTA_EXCEEDED writes nothing), replay, partial overlap refused (RESERVATION_CONFLICT), ledger consistent; timed against the per-recipient loop (${median(loops).toFixed(0)} ms vs ${median(bulks).toFixed(0)} ms for 100)`);
  }

  // ---- Due: materialise (WP-3E) and start (WP-3F) ----
  await sleep(Math.max(0, new Date(dueAt).getTime() - Date.now() + 500));
  const materialised = await schedule.materializeDueCampaignOccurrences({});
  assert.equal(materialised.due, 3, "three DUE runs");
  const started = await execution.startDueCampaignRuns({});
  assert.deepEqual([started.started, started.held], [1, 2]);
  const mainRun = await runOf(main.id);
  assert.equal(mainRun.status, "PENDING");
  assert.equal((await campaignStatus(main.id)).status, "RUNNING", "the campaign follows its started run (occurrence_started)");
  const repRun = await runOf(rep.id);
  assert.deepEqual([repRun.status, repRun.statusReason], ["HELD", "REPUTATION_PAUSED"]);
  assert.equal((await campaignStatus(rep.id)).status, "SCHEDULED");
  const apprRun = await runOf(appr.id);
  assert.deepEqual([apprRun.status, apprRun.statusReason], ["HELD", "APPROVAL_INCOMPLETE"]);
  const heldNotes = (await db.query(`select count(*)::int as n from "Notification" where "tenantId" = any($1) and data->>'kind' = 'COMM_CAMPAIGN_RUN_HELD'`, [[A.tenantId, D.tenantId]])).rows[0].n;
  assert.ok(heldNotes >= 2, "the campaign's people are told about each hold");
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignRecipient" where "runId" = any($1)`, [[repRun.id, apprRun.id]])).rows[0].n, 0, "held runs expand nothing");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1`, [D.tenantId])).rows[0].n, 0);
  assert.equal(await execution.startDueCampaignRuns({}).then(s => s.examined), 0, "a held run is never picked again");
  ok("DUE -> start re-checks: the 1,000-lead run started (campaign RUNNING); the reputation-PAUSED workspace's run HELD (REPUTATION_PAUSED), the invalidated approval's run HELD (APPROVAL_INCOMPLETE); people notified; held runs expand and queue nothing");

  // ---- Main: expand (WP-3D snapshot) and dispatch in chunks ----
  await expandAll(mainRun.id);
  const expanded = await runOf(main.id);
  assert.deepEqual([expanded.status, expanded.cursor.phase, Number(expanded.counts.eligible)], ["EXPANDING", "EXPANDED", 1000]);
  const passStarted = Date.now();
  const firstPass = await execution.dispatchCampaignRuns(execOptions);
  const passMs = Date.now() - passStarted;
  console.log(`measure: 1,000 recipients in ${firstPass.chunks} chunks took ${passMs} ms (${Math.round(passMs / Math.max(1, firstPass.chunks))} ms per 100-recipient chunk through the WP-J send intent, snapshots included)`);
  const mainRows = await outboxOf(mainRun.id);
  assert.equal(mainRows.length, 1000, `1,000 outbox rows (pass: ${JSON.stringify({ ...firstPass, turns: firstPass.turns.length })})`);
  const chunkRows = (await db.query(`select "chunkNo", "recipientCount", "queuedCount", status from "MarketingCampaignDispatchChunk" where "runId" = $1 order by "chunkNo"`, [mainRun.id])).rows;
  assert.equal(chunkRows.length, 10);
  assert.ok(chunkRows.every(c => c.recipientCount <= 100 && c.status === "DONE" && c.queuedCount === c.recipientCount), "bounded chunks of at most 100, each recorded");
  assert.ok(mainRows.every(r => r.status === "QUEUED" && r.entryPoint === "CAMPAIGN" && r.campaignVariantKey === "A" && r.credit === "RESERVED" && r.snapshotId), "every message: one outbox row (CAMPAIGN), run + variant on it, a sealed snapshot, a reservation");
  assert.equal(new Set(mainRows.map(r => r.recipient)).size, 1000, "one message per recipient");
  assert.deepEqual(await recipientsOf(mainRun.id), { QUEUED: 1000 });
  assert.equal((await runOf(main.id)).status, "DISPATCHING");
  const doc = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: mainRows[0].id })).document;
  const button = (doc.html ?? "").match(/<a[^>]*href="https:\/\/example\.org\/courses[^"]*"[^>]*>/)?.[0] ?? "";
  assert.match(button, /utm_campaign=spring/, "the version's UTM reached WP-3C's link policy");
  assert.match(button, /utm_source=crm/);
  assert.doesNotMatch(button, /ses:no-track/, "tracking ON: the button link is left trackable");
  assert.equal((doc.html ?? "").split(POSTAL).length - 1, 1, "the template's own footer, with the postal address, exactly once");
  assert.match(doc.headers.listUnsubscribe ?? "", /^<https:\/\/crm\.example\.test\/api\/public\/comm\/unsubscribe\//);
  ok("1,000 recipients dispatched through the WP-J send intent in 10 chunks of <= 100: one outbox row + sealed snapshot + reservation per recipient, run and variant on each row; tracking ON + UTM applied by WP-3C's link policy; one template footer");

  // ---- Fairness: two tenants, one chunk each per turn ----
  const fairE = await launched(E, { name: "Fair E", source: "fair" });
  const fairF = await launched(F, { name: "Fair F", source: "fair" });
  const fairPass = await execution.dispatchCampaignRuns({ ...execOptions, maxChunks: 4 });
  const fairTurns = fairPass.turns.filter(t => t.state === "CHUNK" && (t.tenantId === E.tenantId || t.tenantId === F.tenantId)).map(t => (t.tenantId === E.tenantId ? "E" : "F"));
  assert.equal(fairTurns.length, 4);
  assert.ok(fairTurns.every((t, i) => i === 0 || t !== fairTurns[i - 1]), `tenants alternate (${fairTurns.join("")})`);
  assert.deepEqual([(await outboxOf(fairE.runId)).length, (await outboxOf(fairF.runId)).length], [200, 200]);
  ok(`two workspaces interleaved fairly: chunks ${fairTurns.join(" ")} (round-robin, one chunk per tenant per turn)`);

  // Release job: queued messages parked by a pause that didn't finish inline are cancelled by the job.
  await db.query(`update "CommunicationOutbox" set "nextAttemptAt" = now() + interval '100 years' where "campaignRunId" = $1 and status = 'QUEUED'`, [fairE.runId]);
  const released = await runControl.releaseCampaignMessages({ limit: 1000 });
  assert.ok(released.cancelled >= 200);
  const eRows = await outboxOf(fairE.runId);
  assert.ok(eRows.every(r => r.status === "CANCELLED" && r.error === "CAMPAIGN_PAUSED" && r.credit === "RELEASED"), "parked messages cancelled, credits released");
  assert.deepEqual(await recipientsOf(fairE.runId), { READY: 200 }, "their recipients are ready again (the run continues)");
  for (const [w, c] of [[E, fairE], [F, fairF]] as const) assert.equal((await transition(w, w.manager, c.campaign.id, "cancel", { reason: "e2e" })).status, "CANCELLED");
  assert.ok((await outboxOf(fairF.runId)).every(r => r.status === "CANCELLED" && r.error === "CAMPAIGN_CANCELLED" && r.credit === "RELEASED"));
  assert.deepEqual([(await runOf(fairE.campaign.id)).status, (await runOf(fairF.campaign.id)).status], ["CANCELLED", "CANCELLED"]);
  ok("release job: parked queued messages cancelled through the claim-safe writer (credits released, recipients READY); both fairness campaigns cancelled (runs CANCELLED, queued messages cancelled, credits released)");

  // ---- Pause mid-run (tracking OFF), a concurrent claim, resume ----
  const paused = await launched(A, { name: "Pause me", source: "pause", trackingMode: "OFF", templateId: tplA, utm: { utm_campaign: "pause" } });
  for (let i = 0; i < 2; i++) assert.equal((await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: paused.runId })).state, "CHUNK");
  let pausedRows = await outboxOf(paused.runId);
  assert.equal(pausedRows.length, 200);
  const offDoc = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: pausedRows[0].id })).document;
  const offButton = (offDoc.html ?? "").match(/<a[^>]*href="https:\/\/example\.org\/courses[^"]*"[^>]*>/)?.[0] ?? "";
  assert.match(offButton, /ses:no-track/, "tracking OFF: the button link is marked ses:no-track");
  assert.match(offButton, /utm_campaign=pause/, "UTM still appended with tracking off");
  // A claim in progress on one queued message: it holds the row lock while the pause runs, then commits SENDING.
  const claimed = pausedRows[0].id;
  const claimer = new Client({ connectionString: urlFor(null, null, names.db) });
  claimer.on("error", () => undefined);
  await claimer.connect();
  await claimer.query("begin");
  await claimer.query(`select id from "CommunicationOutbox" where id = $1 for no key update`, [claimed]);
  const pausing = transition(A, A.manager, paused.campaign.id, "pause", { reason: "hold on" });
  await sleep(400);
  await claimer.query(`update "CommunicationOutbox" set status = 'SENDING', "claimId" = 'e2e-simulated-claim-0001', "claimGeneration" = "claimGeneration" + 1, "leaseExpiresAt" = now() - interval '1 second' where id = $1`, [claimed]);
  await claimer.query("commit");
  await claimer.end();
  assert.equal((await pausing).status, "PAUSED");
  pausedRows = await outboxOf(paused.runId);
  const byId = new Map(pausedRows.map(r => [r.id, r]));
  assert.deepEqual([byId.get(claimed)!.status, byId.get(claimed)!.credit], ["SENDING", "RESERVED"], "the message a claim took is never touched");
  assert.equal(pausedRows.filter(r => r.status === "CANCELLED" && r.error === "CAMPAIGN_PAUSED" && r.credit === "RELEASED").length, 199, "every unclaimed queued message cancelled, its reservation released");
  assert.deepEqual([(await runOf(paused.campaign.id)).status, (await runOf(paused.campaign.id)).pausedFrom], ["PAUSED", "DISPATCHING"]);
  assert.deepEqual(await recipientsOf(paused.runId), { QUEUED: 1, READY: 249 });
  assert.equal((await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: paused.runId })).state, "NOT_CLAIMED", "a paused run dispatches nothing");
  assert.equal((await transition(A, A.manager, paused.campaign.id, "resume")).status, "RUNNING");
  assert.equal((await runOf(paused.campaign.id)).status, "DISPATCHING", "resume re-checks (WP-3H) and continues where it was");
  for (let i = 0; i < 5; i++) await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: paused.runId });
  assert.deepEqual(await recipientsOf(paused.runId), { QUEUED: 250 });
  ok("pause mid-run: 199 unclaimed queued messages cancelled with their reservations released, the concurrently claimed one left SENDING and reserved, recipients READY again; paused run dispatches nothing; resume re-checks and re-dispatches all 249; tracking OFF -> ses:no-track, UTM kept");

  // ---- Cancel mid-run ----
  const cancelled = await launched(A, { name: "Cancel me", source: "cancel" });
  assert.equal((await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: cancelled.runId })).state, "CHUNK");
  assert.equal((await transition(A, A.manager, cancelled.campaign.id, "cancel", { reason: "wrong list" })).status, "CANCELLED");
  const cancelRows = await outboxOf(cancelled.runId);
  assert.ok(cancelRows.length === 100 && cancelRows.every(r => r.status === "CANCELLED" && r.error === "CAMPAIGN_CANCELLED" && r.credit === "RELEASED"));
  assert.deepEqual(await recipientsOf(cancelled.runId), { CANCELLED: 150 });
  assert.equal((await runOf(cancelled.campaign.id)).status, "CANCELLED");
  ok("cancel mid-run: run CANCELLED, 100 queued messages cancelled with reservations released, all 150 recipients CANCELLED");

  // ---- Budget cap -> PARTIAL (the cap applies per run, owner decision P3-12; WP-3I's e2e covers two
  //      occurrences and resends sharing their run's budget); warm-up allowance -> waiting ----
  const budget = await launched(B, { name: "Budget 120", source: "budget", budgetCredits: 120 });
  for (let i = 0; i < 4; i++) await execution.dispatchRunChunk({ ...execOptions, tenantId: B.tenantId, runId: budget.runId });
  assert.equal((await outboxOf(budget.runId)).length, 120, "dispatch stops at the approved budget (100 + 20)");
  assert.deepEqual([(await runOf(budget.campaign.id)).dispatchState.stopReason, (await runOf(budget.campaign.id)).dispatchState.phase], ["BUDGET_EXHAUSTED", "DISPATCHED"]);
  const warm = await launched(C, { name: "Warm-up", source: "warm" });
  const warmFirst = await execution.dispatchRunChunk({ ...execOptions, tenantId: C.tenantId, runId: warm.runId });
  const warmSecond = await execution.dispatchRunChunk({ ...execOptions, tenantId: C.tenantId, runId: warm.runId });
  assert.deepEqual([warmFirst.state, warmSecond.state, warmSecond.state === "WAITING" ? warmSecond.reason : null], ["CHUNK", "WAITING", "DAILY_CAP_EXCEEDED"]);
  assert.equal((await outboxOf(warm.runId)).length, 30, "the Q13 warm-up allowance (WP-3K checkSendingAllowance) bounds the chunk before credits are reserved");
  ok("budget cap: 120 credits -> 120 messages, dispatch stopped (BUDGET_EXHAUSTED); warm-up cap 30 -> 30 messages, then waiting (DAILY_CAP_EXCEEDED)");

  // ---- Crash after the intent committed, and before it was called ----
  const crash = await launched(A, { name: "Crash", source: "crash" });
  const boom = () => { throw new Error("SIMULATED_WORKER_CRASH"); };
  assert.equal((await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: crash.runId, leaseOwner: "w1" })).state, "CHUNK");
  await assert.rejects(execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: crash.runId, leaseOwner: "w1", testHooks: { afterIntent: boom } }), /SIMULATED_WORKER_CRASH/);
  assert.equal((await outboxOf(crash.runId)).length, 200, "the second chunk's intent committed before the crash");
  assert.equal((await db.query(`select count(*)::int as n from "MarketingCampaignDispatchChunk" where "runId" = $1 and status = 'SENDING'`, [crash.runId])).rows[0].n, 1);
  await db.query(`update "MarketingCampaignRun" set "leaseUntil" = now() - interval '1 second' where id = $1`, [crash.runId]);
  const recovered = await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: crash.runId, leaseOwner: "w2" });
  assert.deepEqual([recovered.state, recovered.state === "CHUNK" ? recovered.queued : -1], ["CHUNK", 100], "the next worker records the committed chunk from the outbox (by key)");
  assert.equal((await outboxOf(crash.runId)).length, 200, "nothing written twice");
  await assert.rejects(execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: crash.runId, leaseOwner: "w2", testHooks: { afterChunkFrozen: boom } }), /SIMULATED_WORKER_CRASH/);
  await db.query(`update "MarketingCampaignRun" set "leaseUntil" = now() - interval '1 second' where id = $1`, [crash.runId]);
  for (let i = 0; i < 4; i++) await execution.dispatchRunChunk({ ...execOptions, tenantId: A.tenantId, runId: crash.runId, leaseOwner: "w3" });
  const crashRows = await outboxOf(crash.runId);
  assert.equal(crashRows.length, 250);
  assert.equal(new Set(crashRows.map(r => r.recipient)).size, 250, "one message per recipient across both crashes");
  assert.equal(new Set(crashRows.map(r => r.idempotencyKey)).size, 250);
  const recoveredEvents = (await db.query(`select count(*)::int as n from "MarketingCampaignRunEvent" where "runId" = $1 and kind = 'RECOVERED'`, [crash.runId])).rows[0].n;
  assert.equal(recoveredEvents, 2, "both interrupted chunks were finished by the next worker (recorded from the outbox, or sent again with the same keys)");
  ok("crash after the intent committed: the next worker records the chunk from the outbox by key (RECOVERED), nothing written twice; crash after the chunk was frozen: the same keys are sent again; 250 recipients -> exactly 250 messages");

  // ---- The real communications service sends everything queued ----
  const sentBefore = stand.sent.length;
  const service = await startCommService(stand.endpoint, rUrl, svcUrl, cleanups);
  try {
    for (let i = 0; i < 2400; i++) {
      const left = (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = any($1) and dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING')`, [[A.tenantId, B.tenantId, C.tenantId]])).rows[0].n;
      if (left === 0) break;
      await sleep(100);
    }
  } finally {
    const drained = await service.running.shutdown.shutdown("test");
    assert.equal(drained.abandoned, 0);
    service.cleanup();
  }
  const sends = stand.sent.slice(sentBefore);
  const intentOf = (s: Sent) => s.body.EmailTags.find((t: { Name: string; Value: string }) => t.Name === "crm_intent")?.Value as string;
  const sentPerRun = async (runId: string) => {
    const ids = new Set((await outboxOf(runId)).map(r => r.id));
    const mine = sends.filter(s => ids.has(intentOf(s)));
    return { count: mine.length, distinct: new Set(mine.map(intentOf)).size, recipients: new Set(mine.map(s => s.body.Destination.ToAddresses[0])).size };
  };
  for (const [label, runId, expected] of [["main", mainRun.id, 1000], ["pause", paused.runId, 250], ["cancel", cancelled.runId, 0], ["budget", budget.runId, 120], ["warm", warm.runId, 30], ["crash", crash.runId, 250]] as const) {
    const s = await sentPerRun(runId);
    assert.deepEqual([s.count, s.distinct, s.recipients], [expected, expected, expected], `${label}: exactly one SendEmail per recipient (${JSON.stringify(s)}; service: ${service.lines.filter(l => /error|warn/.test(l)).slice(-3).join(" | ")})`);
  }
  const mainSent = await outboxOf(mainRun.id);
  assert.ok(mainSent.every(r => r.status === "SENT" && r.credit === "CAPTURED"), "all 1,000 SENT and captured");
  const one = sends.find(s => intentOf(s) === mainSent[0].id)!;
  assert.equal(one.body.ConfigurationSetName, `unnatify-prod-tenant-${A.opaqueId}-mkt`, "the workspace's own -mkt set");
  ok(`the real service sent exactly one message per recipient: 1,000 (main), 250 (paused + resumed, including the concurrently claimed one), 0 (cancelled), 120 (budget), 30 (warm-up), 250 (crashes); all captured`);

  // ---- Events (DELIVERY) projected ----
  const attempts = (await db.query(`select o.id, o."providerMessageId", o.recipient, a.id as "attemptId" from "CommunicationOutbox" o join comm.attempt a on a."outboxId" = o.id where o."campaignRunId" = $1`, [mainRun.id])).rows;
  assert.equal(attempts.length, 1000);
  const hashes = attempts.map(r => suppression.normalizeRecipientForHash(r.recipient)!);
  await db.query(
    `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
       "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
     select x.id, 'SES_SQS', 'sns-' || x.id || ':0', encode(sha256(convert_to(x.id, 'UTF8')), 'hex'), $1, 'ap-south-1', $2, x.pmid, 'DELIVERY', null, now(), now(), x.hash, x.domain, true,
            jsonb_build_object('crm_scope', 'T', 'crm_intent', x.intent, 'crm_attempt', x.attempt), '{}'::jsonb
       from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]) as x(id, pmid, hash, domain, intent, attempt)`,
    [TEST_ACCOUNT, `unnatify-prod-tenant-${A.opaqueId}-mkt`, attempts.map(() => randomBytes(18).toString("base64url")), attempts.map(r => r.providerMessageId), hashes.map(h => h.hash), hashes.map(h => h.domain),
      attempts.map(r => r.id), attempts.map(r => r.attemptId)]);
  for (let i = 0; i < 30; i++) {
    const result = await projection.projectProviderEvents({ limit: 100, fullSweep: true });
    if (!(result as { examined?: number }).examined && i > 2) break;
  }
  const delivered = (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "campaignRunId" = $1 and "deliveryState" = 'DELIVERED'`, [mainRun.id])).rows[0].n;
  assert.equal(delivered, 1000, "1,000 DELIVERY events projected onto the campaign's messages");
  ok("events: 1,000 DELIVERY events (simulator recipients: projected, never suppressing) through the real projection (own -mkt set verified) -> every campaign message DELIVERED");

  // ---- Completion; the campaigns follow ----
  const completion = await execution.dispatchCampaignRuns(execOptions);
  assert.ok(completion.completed >= 4, JSON.stringify({ ...completion, turns: completion.turns.length }));
  const finalMain = await runOf(main.id);
  assert.equal(finalMain.status, "COMPLETED");
  assert.deepEqual([finalMain.counts.dispatched, finalMain.counts.accepted, finalMain.counts.creditsCaptured, finalMain.counts.notDispatched, finalMain.counts.failed], [1000, 1000, 1000, 0, 0]);
  assert.deepEqual(await campaignStatus(main.id), { status: "COMPLETED", statusReason: null });
  assert.equal((await runOf(paused.campaign.id)).status, "COMPLETED", "cancelled-by-pause messages don't make a run partial");
  assert.deepEqual((await campaignStatus(paused.campaign.id)).status, "COMPLETED");
  const finalBudget = await runOf(budget.campaign.id);
  assert.deepEqual([finalBudget.status, finalBudget.statusReason, finalBudget.counts.accepted, finalBudget.counts.notDispatched, finalBudget.counts.creditsCaptured], ["PARTIAL", "BUDGET_EXHAUSTED", 120, 80, 120]);
  assert.deepEqual(await campaignStatus(budget.campaign.id), { status: "PARTIAL", statusReason: "BUDGET_EXHAUSTED" });
  assert.equal((await runOf(crash.campaign.id)).status, "COMPLETED");
  assert.equal((await runOf(warm.campaign.id)).status, "DISPATCHING", "the warm-up run keeps waiting for its rolling allowance");
  const events = (await db.query(`select kind from "MarketingCampaignRunEvent" where "runId" = $1 order by "createdAt"`, [mainRun.id])).rows.map(r => r.kind);
  assert.deepEqual([events[0], events[1], events.filter(k => k === "CHUNK").length, events.at(-1)], ["STARTED", "DISPATCHING", 10, "COMPLETED"]);
  const doneNote = (await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'kind' = 'COMM_CAMPAIGN_RUN_COMPLETED'`, [A.tenantId])).rows[0].n;
  assert.ok(doneNote >= 1);
  ok("completion: main run COMPLETED (1,000 accepted, 1,000 credits captured) and its campaign COMPLETED; paused+resumed and crash runs COMPLETED; budget run PARTIAL (BUDGET_EXHAUSTED, 80 not dispatched) and its campaign PARTIAL; run history STARTED -> DISPATCHING -> 10 chunks -> COMPLETED; people notified");

  // ---- Stalled-run alert ----
  await db.query(`update "MarketingCampaignRun" set "lastProgressAt" = now() - interval '20 minutes' where id = $1`, [warm.runId]);
  const stalled = await execution.detectStalledRuns({});
  assert.equal(stalled.alerted, 1);
  assert.equal((await execution.detectStalledRuns({})).alerted, 0, "one alert per stall");
  const stallNote = (await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'kind' = 'COMM_CAMPAIGN_RUN_STALLED'`, [C.tenantId])).rows[0].n;
  assert.ok(stallNote >= 1);
  ok("stalled-run alert: a DISPATCHING run without progress for 15 minutes notifies its people once (run history STALLED with the waiting reason)");

  // ---- Database rules as the restricted runtime login ----
  const rt = new Client({ connectionString: urlFor(names.rt, pw.rt, names.db) });
  rt.on("error", () => undefined);
  await rt.connect();
  try {
    await rt.query("begin");
    await rt.query("select set_config('app.tenant_id', $1, true)", [B.tenantId]);
    const seen = (await rt.query(`select (select count(*)::int from "MarketingCampaignDispatchChunk" where "runId" = $1) as chunks, (select count(*)::int from "MarketingCampaignRunEvent" where "runId" = $1) as events`, [mainRun.id])).rows[0];
    assert.deepEqual(seen, { chunks: 0, events: 0 }, "another workspace sees none of A's chunks or run history");
    await rt.query("rollback");
    await rt.query("begin");
    await rt.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
    await assert.rejects(rt.query(`update "MarketingCampaignRunEvent" set reason = 'x' where "runId" = $1`, [mainRun.id]), /CAMPAIGN_RUN_EVENT_IMMUTABLE/);
    await rt.query("rollback");
    await rt.query("begin");
    await rt.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
    await assert.rejects(rt.query(`update "MarketingCampaignRun" set status = 'DISPATCHING' where id = $1`, [mainRun.id]), /CAMPAIGN_RUN_FINAL/);
    await rt.query("rollback");
  } finally {
    await rt.end();
  }
  ok("database rules (restricted runtime login): chunks and run history isolated by workspace; run history append-only; a finished run never changes state");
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
    if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "p3f", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200 });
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
    COMM_QUEUE_PREFIX: `p3f${hex}`, COMM_LIMITS_KEY_PREFIX: `p3f${hex}`,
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
