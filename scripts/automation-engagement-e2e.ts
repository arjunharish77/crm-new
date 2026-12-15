// Communications P3 WP-3N: end-to-end native check of the workflow integration on a DISPOSABLE PostgreSQL 16
// cluster and a THROWAWAY Redis, with the REAL communications service sending to a loopback SES stand-in
// reached by the real AWS SDK clients (COMM_SES_ENDPOINT). Nothing reaches AWS; no dev database.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:55780/postgres PSQL_PATH=.../psql \
//   COMM_TEST_REDIS_URL=redis://127.0.0.1:6401/0 P3N_STORAGE_ROOT=<scratch>/p3n-files \
//   P3N_ENFORCE_TENANT_RLS=true|false npx tsx scripts/automation-engagement-e2e.ts
//
// 1. Migration: the chain below 0202 is bootstrapped by a superuser app login, hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0202 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner: still HARDENED, a rerun skips it, its body re-runs as the owner.
// 2. In the chosen ENFORCE_TENANT_RLS mode (true: tenant work on the NOBYPASSRLS runtime login), a workspace
//    on SES routing (P2 WP-N) with approved block templates (WP-3B/3C):
//    - a journey-style automation (split_test -> template step A or B -> "wait for engagement") goes live
//      (template versions bound: usedAt set; an unapproved version is refused at publish), 20 leads are
//      enrolled: 20 WORKFLOW intents (template by id, MARKETING), each linked to its step; the real service
//      sends each once; the variant per lead equals the independent split_test roll, and a live re-run of
//      other leads takes the same branch each time;
//    - a CLICK on one message: the click-triggered automation (COMMUNICATION_CLICKED, campaign/link context)
//      runs exactly once and the waiting step wakes and takes its "Engaged" branch exactly once; a re-read of
//      the history (cursor moved back) starts and wakes nothing; a second click starts the trigger once more
//      (one per event) but the follow-up branch stays at one; a suspected-automated click starts nothing;
//    - delayed fallback: a projected hard bounce makes the step's SMS fallback due and it is queued once; an
//      UNKNOWN_ACCEPTANCE before a FAILED gives no fallback;
//    - the step's quiet hours and throttle on the routed path defer the step (no intent), and a deferred
//      step sends once the throttle window has passed;
//    - row security on the new tables for the restricted runtime login (workspace isolation).
// Opens and clicks: P3 WP-3L writes PROVIDER OPEN/CLICK rows (keyed by its tracking event) into
// "CommunicationMessageEvent"; this check writes the same rows (and the tracking event and link catalogue
// rows they reference) directly, as WP-3I's e2e does. Everything generated is removed at the end.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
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
const MIGRATION = "0202_automation_engagement.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3n_${hex}`;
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
const ENFORCE = process.env.P3N_ENFORCE_TENANT_RLS === "false" ? "false" : "true";

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55780 && port <= 55789)) throw new Error("Only the disposable WP-3N cluster ports 55780-55789.");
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
  assert.equal(url.port, "6401", "the throwaway Redis on 6401");
  return value;
}
function storageRoot() {
  const root = process.env.P3N_STORAGE_ROOT;
  if (!root) throw new Error("Set P3N_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}

function buildTree(upto: "below" | "with" | "all") {
  const dir = mkdtempSync(join(storageRoot(), "..", `p3n-tree-${upto}-`));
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
        const messageId = `0109019a-p3n-${hex}-${counter}`;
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

    // ---- 1. Migration 0202 as the non-superuser owner after hardening ----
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
    assert.equal(upgrade.status, 0, `0202 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0202 keeps the database HARDENED");
    const again = migrate(withTree, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    const later = migrate(buildTree("all"), urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(later.status, 0, `later migrations failed: ${later.stderr.slice(-3000)}`);
    const laterApplied = later.stdout.split("\n").filter(line => line.startsWith("Applied ")).map(line => line.slice(8));
    console.log(`later migrations applied: ${laterApplied.join(", ") || "none"}`);
    db = new Client({ connectionString: urlFor(null, null, names.db) });
    db.on("error", () => undefined);
    await db.connect();
    const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
    await db.query("begin");
    await db.query(`set local role "${names.owner}"`);
    await db.query(body);
    await db.query("rollback");
    const tables = ["AutomationMessageLink", "AutomationEngagementCursor", "AutomationEngagementDelivery"];
    for (const table of tables) {
      const row: Record<string, unknown> = (await db.query(`select c.relrowsecurity as rls, c.relforcerowsecurity as forced, pg_get_userbyid(c.relowner) as owner,
          has_table_privilege('public', c.oid, 'SELECT') as "publicSelect" from pg_class c where c.relname = $1 and c.relnamespace = 'public'::regnamespace`, [table])).rows[0];
      assert.deepEqual(row, { rls: true, forced: true, owner: names.owner, publicSelect: false }, `${table}: RLS forced, owner = migration owner, no PUBLIC`);
      assert.equal((await db.query(`select count(*)::int as n from pg_policies where tablename = $1 and policyname = 'tenant_scope'`, [table])).rows[0].n, 1);
    }
    for (const index of ["CommunicationMessageEvent_tenant_recorded_idx", "LeadContactFlagChange_unsubscribe_idx", "AutomationQueue_waiting_record_idx", "AutomationMessageLink_throttle_idx", "AutomationEngagementDelivery_once_key"]) {
      assert.equal((await db.query(`select count(*)::int as n from pg_indexes where indexname = $1`, [index])).rows[0].n, 1, `index ${index}`);
    }
    // LeadContactFlagChange stays append-only for the app login (0202 adds an index only).
    assert.equal((await db.query(`select has_table_privilege($1, 'public."LeadContactFlagChange"', 'UPDATE') as u`, [names.app])).rows[0].u, false);
    ok("0202 applied by the non-superuser owner after hardening: HARDENED kept, rerun skipped, body re-runs as the owner; three tenant tables with forced RLS (tenant_scope), owned by the migration owner, no PUBLIC; read indexes created; LeadContactFlagChange still append-only");

    // Logins for the e2e (as the WP-J / WP-3I e2e: blanket DML for the runtime login; RLS and triggers decide).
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
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3na", keys: { p3na: randomBytes(32) } }));
    const pool = await import("../src/lib/db/pool");
    pool.getPool().on("error", () => undefined);
    pool.getRuntimePool().on("error", () => undefined);
    stand = await startStandIn();
    try {
      await scenarios(db, stand, rUrl, svcUrl, cleanups);
    } catch (error) {
      console.error(`FAILED: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      throw error;
    }
    await pool.closePool().catch(() => undefined);
    assert.equal(hardened().last, "HARDENED", "HARDENED at the end");
    console.log(`PASS: WP-3N workflow integration end to end, ${step} checks (ENFORCE_TENANT_RLS=${ENFORCE}${ENFORCE === "true" ? ", tenant work on the non-bypass runtime login" : ", tenant work on the app login"}; real communications service with the tenant adapter against the loopback SES stand-in). No AWS, no secret printed.`);
  } finally {
    for (const cleanup of cleanups) cleanup();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    if (existsSync(join(root, "tenants"))) for (const dir of readdirSync(join(root, "tenants")).filter(d => d.startsWith("p3n"))) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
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
    const keys = await redis.keys(`*p3n${hex}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }
}

// ---------------------------------------------------------------------------------------------
async function scenarios(db: Client, stand: { endpoint: string; sent: Sent[] }, rUrl: string, svcUrl: string, cleanups: Array<() => void>) {
  const automations = await import("../src/lib/repositories/automations-postgres");
  const engagement = await import("../src/lib/server/automation-engagement");
  const snapshots = await import("../src/lib/server/comm-sent-snapshots");
  const projection = await import("../src/lib/server/comm-projection");
  const suppression = await import("../src/lib/server/comm-suppression");
  const templates = await import("../src/lib/communication-templates/content");
  const fields = await import("../src/lib/communication-templates/fields");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const split = await import("../src/lib/automation-split-test");
  const { getTenantTimeZone, zonedWallClockParts } = await import("../src/lib/server/date-format");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");

  type U = { id: string; tenantId: string; roleId: string | null; isTenantAdmin: true; name: string; email: string };
  const as = <T>(user: U, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId, requestId: null }, work);

  async function world(key: string, leads: number): Promise<SendableTenant & { admin: U; leadIds: string[] }> {
    const tenantId = `${P}_${key}`;
    const t = await seedSendableTenant(db, { tenantId, domain: `${key}-${hex}.example`, account: TEST_ACCOUNT, includedQuota: 10_000 });
    await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", "capOverride") values ($1, 'TENANT', 'TENANT', 1000000), ($1, 'DOMAIN', $2, 1000000)`, [tenantId, t.domainId]);
    await db.query(`insert into "CommunicationPreferenceSettings" ("tenantId", "postalAddress") values ($1, $2) on conflict ("tenantId") do update set "postalAddress" = excluded."postalAddress"`, [tenantId, POSTAL]);
    // P2 WP-N route: LEGACY -> SES_CANARY -> SES (the trigger allows exactly this path).
    await db.query(`insert into "TenantEmailRouting" ("tenantId", state, "canaryStartedAt", "canarySources", version) values ($1, 'SES_CANARY', now(), '{MANUAL}', 1)`, [tenantId]);
    await db.query(`update "TenantEmailRouting" set state = 'SES', "sesSince" = now(), "legacyRollbackUntil" = now() + interval '14 days', version = 2 where "tenantId" = $1`, [tenantId]);
    const objectId = randomUUID();
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now())`, [objectId, tenantId]);
    const leadIds = Array.from({ length: leads }, (_, i) => `${key}-lead-${String(i).padStart(3, "0")}`);
    if (leads) {
      await db.query(
        `insert into "Lead" (id, "tenantId", "objectId", name, email, phone, source, status, "ownerId", "createdAt", "updatedAt")
         select x.id, $1, $2, 'Lead ' || x.n, x.email, x.phone, 'WEBSITE', 'NEW', $3, now(), now() from unnest($4::text[], $5::text[], $6::text[], $7::int[]) as x(id, email, phone, n)`,
        [tenantId, objectId, t.adminUserId, leadIds, leadIds.map((_, i) => `success+${key}-${i}@simulator.amazonses.com`), leadIds.map((_, i) => `+9198765${String(10000 + i).slice(-5)}`), leadIds.map((_, i) => i)]);
    }
    const adminUser: U = { id: t.adminUserId, tenantId, roleId: t.adminRoleId, isTenantAdmin: true, name: "Admin User", email: "admin@example.invalid" };
    return { ...t, admin: adminUser, leadIds };
  }

  async function blockTemplate(t: SendableTenant, subject: string, label: string, status = "APPROVED") {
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
       values ($1, $2, 'EMAIL', $3, $4, $5, $11, 'blocks', $6::jsonb, $7, $8, $5, 'MARKETING', $9::jsonb, $10)`,
      [id, t.tenantId, `Courses ${id.slice(0, 6)}`, block.subject, block.textBody, JSON.stringify(block.designJson), block.designSchemaVersion, block.htmlBody, JSON.stringify(block.variables), block.sanitizerVersion, status]);
    return id;
  }

  const codeOf = async (work: () => Promise<unknown>) => work().then(() => "OK", (error: any) => String(error?.message ?? error));
  const outboxFor = async (tenantId: string, where = "true", params: unknown[] = []) =>
    (await db.query(`select o.id, o.status, o."entityId", o."templateId", o."entryPoint", o.category, o."consentPurposeKey", o."createdAt" from "CommunicationOutbox" o where o."tenantId" = $1 and o.dispatcher = 'COMM_SERVICE' and o.channel = 'EMAIL' and ${where} order by o."createdAt", o.id`, [tenantId, ...params])).rows;
  async function drain(tenantIds: string[]) {
    for (let i = 0; i < 3000; i++) {
      const left = (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = any($1) and dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING')`, [tenantIds])).rows[0].n;
      if (left === 0) return;
      await sleep(100);
    }
    throw new Error("the service did not drain the queue");
  }
  const sentIntents = () => new Set(stand.sent.map(s => s.body.EmailTags.find((t: { Name: string; Value: string }) => t.Name === "crm_intent")?.Value as string));
  async function projectBounce(w: SendableTenant, outboxId: string) {
    const row = (await db.query(`select o.id, o."providerMessageId", o.recipient, a.id as "attemptId" from "CommunicationOutbox" o join comm.attempt a on a."outboxId" = o.id where o.id = $1`, [outboxId])).rows[0];
    const hash = suppression.normalizeRecipientForHash(row.recipient)!;
    const inbox = randomBytes(18).toString("base64url");
    await db.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
         "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
       values ($1, 'SES_SQS', 'sns-' || $1 || ':0', encode(sha256(convert_to($1, 'UTF8')), 'hex'), $2, 'ap-south-1', $3, $4, 'BOUNCE', 'PERMANENT', now(), now(), $5, $6, true,
              jsonb_build_object('crm_scope', 'T', 'crm_intent', $7::text, 'crm_attempt', $8::text), '{}'::jsonb)`,
      [inbox, TEST_ACCOUNT, `unnatify-prod-tenant-${w.opaqueId}-mkt`, row.providerMessageId, hash.hash, hash.domain, row.id, row.attemptId]);
    for (let i = 0; i < 20; i++) {
      const result = await projection.projectProviderEvents({ limit: 200, fullSweep: true });
      if (!(result as { examined?: number }).examined && i > 2) break;
    }
    return inbox;
  }
  async function engage(tenantId: string, outboxId: string, kind: "OPEN" | "CLICK", options: { suspected?: boolean; templateId?: string | null } = {}) {
    const trackingId = `te_${randomBytes(10).toString("hex")}`;
    await db.query(
      `insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey", "suspectedAutomated", "automationReasons", "clientClass", "secondsSinceSend")
       values ($1, $2, $3, $4, $5, now(), encode(sha256(convert_to($1, 'UTF8')), 'hex'), $6, $7, $8, 120)`,
      [trackingId, tenantId, outboxId, kind, kind === "CLICK" ? "link-1" : null, options.suspected === true, options.suspected ? ["SCANNER_USER_AGENT"] : [], options.suspected ? "SCANNER" : "BROWSER"]);
    await db.query(
      `insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt", "inboxId", "isSimulator") values ($1, $2, $3, 'PROVIDER', $4, now(), $5, false)`,
      [`cme_${trackingId.slice(3)}`, tenantId, outboxId, kind, trackingId]);
    // The processor's upper bound travels as a JS Date (millisecond precision): a row written in the same
    // millisecond as the next read is picked up by the read after it (never lost). Keep the check deterministic.
    await sleep(5);
    return trackingId;
  }
  const createAs = (payload: Record<string, unknown>) => as(A.admin, () => automations.createAutomationForTenant(A.admin as never, payload)) as Promise<any>;
  const tick = (extra: Record<string, unknown> = {}) => engagement.processAutomationEngagement({ settleSeconds: 0, initialLookbackSeconds: 3600, ...extra });
  const runDue = async (w: { admin: U }) => ENFORCE === "true"
    ? as(w.admin, () => automations.processDueAutomationJobsForTenant(w.admin as never, 50))
    : automations.processDueAutomationJobs(50);
  const smsFor = async (tenantId: string, leadId: string, bodyText: string) =>
    (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' and "entityId" = $2 and body = $3`, [tenantId, leadId, bodyText])).rows[0].n as number;
  const executionsOf = async (automationId: string, leadId: string) =>
    (await db.query(`select status from "AutomationExecution" where "automationId" = $1 and "entityId" = $2 order by "startedAt"`, [automationId, leadId])).rows.map(r => r.status as string);

  // ---------------------------------------------------------------------------------------------
  const A = await world("a", 30);
  const B = await world("b", 2);
  const tplA = await blockTemplate(A, "Courses for {{name}}", "See courses");
  const tplB = await blockTemplate(A, "New this spring, {{name}}", "Find your course");
  const tplDraft = await blockTemplate(A, "Draft", "Draft", "DRAFT");
  // The WP-3L link catalogue rows for the two templates (TEMPLATE scope): the label a click carries.
  for (const [templateId, label] of [[tplA, "See courses"], [tplB, "Find your course"]] as const) {
    await db.query(`insert into "CommunicationLinkCatalogue" (id, "tenantId", "scopeKind", "scopeId", "variantKey", "templateId", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision)
                    values ($1, $2, 'TEMPLATE', $3, '-', $3, 'link-1', 'web', $4, 'https://example.org/courses', 'https://example.org/courses', true, 'TRACKED')`, [`lc_${randomBytes(8).toString("hex")}`, A.tenantId, templateId, label]);
  }
  ok("workspaces seeded: SES route (P2 WP-N: LEGACY -> SES_CANARY -> SES), sendable domain and sender, credits and price, postal address, warm-up caps raised; two approved block templates and one draft; 30 + 2 synthetic simulator leads");

  // ---- Automations go live: template versions are checked and bound ----
  const sendStep = (id: string, templateId: string) => ({ id, data: { type: "send_email", label: `Send ${id}`, channel: "EMAIL", contentMode: "TEMPLATE", templateId, emailCategory: "MARKETING",
    fallbackChannel: "SMS", fallbackMessage: "We could not email you, please call us.", fallbackCondition: "FAILED_ONLY", fallbackDelayMinutes: 0 } });
  const journeyWorkflow = {
    nodes: [
      { id: "trigger", data: { type: "trigger" } },
      { id: "split", data: { type: "split_test", label: "Split" } },
      sendStep("send-a", tplA),
      sendStep("send-b", tplB),
      { id: "wait", data: { type: "wait_for_engagement", label: "Wait for a click", events: ["CLICKED"], timeoutDuration: 1, timeoutUnit: "days" } },
      { id: "wait-engaged", data: { type: "branch", label: "Engaged" } },
      { id: "wait-no", data: { type: "branch", label: "No engagement" } },
      { id: "follow", data: { type: "send_email", label: "Thank you SMS", channel: "SMS", message: "Thanks for your interest!" } },
    ],
    edges: [
      { id: "e1", source: "trigger", target: "split" },
      { id: "e2", source: "split", target: "send-a" },
      { id: "e3", source: "split", target: "send-b" },
      { id: "e4", source: "send-a", target: "wait" },
      { id: "e5", source: "send-b", target: "wait" },
      { id: "e6", source: "wait", target: "wait-engaged", label: "Engaged" },
      { id: "e7", source: "wait", target: "wait-no", label: "No engagement" },
      { id: "e8", source: "wait-engaged", target: "follow" },
    ],
  };
  const refused = await codeOf(() => as(A.admin, () => automations.createAutomationForTenant(A.admin as never, { name: "Bad", trigger: { type: "MANUAL" }, workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, sendStep("x", tplDraft)], edges: [] } })));
  assert.match(refused, /AUTOMATION_TEMPLATE_STEP_INVALID:TEMPLATE_NOT_APPROVED/);
  const journey = await createAs({ name: "Spring journey", trigger: { type: "MANUAL" }, workflow: journeyWorkflow });
  const used = (await db.query(`select id, "usedAt" is not null as used from "CommunicationTemplate" where id = any($1)`, [[tplA, tplB, tplDraft]])).rows;
  assert.deepEqual(Object.fromEntries(used.map(r => [r.id, r.used])), { [tplA]: true, [tplB]: true, [tplDraft]: false }, "going live binds the versions (markTemplateVersionUsed)");
  const clickFollowUp = await createAs({
    name: "Clicked follow-up", trigger: { type: "COMMUNICATION_CLICKED" },
    workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "mark", data: { type: "update_lead", updates: [{ field: "company", value: "Clicked follow-up" }] } }], edges: [{ id: "t1", source: "trigger", target: "mark" }] },
  });
  // P3 WP-3J routing rule conditioned on the workflow: the journey's messages go from a second sender.
  const fixtures = await import("./lib/comm-tenant-send-fixture");
  const routingRules = await import("../src/lib/server/comm-routing-rules");
  const admissions = randomUUID();
  await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", status, categories, "updatedAt")
                  values ($1, $2, 'EMAIL', 'Acme Admissions', $3, 'SHARED', $4, 'ACTIVE', '{MARKETING,BUSINESS_COMMUNICATION}', now())`, [admissions, A.tenantId, `admissions@${A.domain}`, A.domainId]);
  await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'AUTOMATION', 'WORKFLOW')`, [randomUUID(), A.tenantId, admissions]);
  const rule = await as(A.admin, () => routingRules.createRoutingRule(fixtures.fixtureAdmin(A) as never, { name: "Spring journey", categories: ["MARKETING"], conditions: [{ field: "message.automationId", operator: "equals", value: journey.id }], senderId: admissions })) as any;
  assert.ok(rule?.id ?? rule?.rule?.id, "routing rule created");
  ok("going live: an unapproved template version is refused (AUTOMATION_TEMPLATE_STEP_INVALID:TEMPLATE_NOT_APPROVED); the journey's two approved versions are bound (usedAt set), the draft isn't; a COMMUNICATION_CLICKED automation goes live; a WP-3J routing rule conditioned on the journey (message.automationId) points at a second sender");

  const service = await startCommService(stand.endpoint, rUrl, svcUrl, cleanups);
  try {
    // ---- 20 leads enrolled: routed template sends ----
    const enrolled = A.leadIds.slice(0, 20);
    const enrolment = await as(A.admin, () => automations.enrollRecordsInAutomation(A.admin as never, journey.id, "LEAD", enrolled));
    assert.equal(enrolment.succeeded, 20, JSON.stringify(enrolment));
    const routed = await outboxFor(A.tenantId);
    assert.equal(routed.length, 20, "20 routed messages");
    assert.ok(routed.every(r => r.entryPoint === "WORKFLOW" && r.category === "MARKETING" && r.consentPurposeKey === "newsletter"), "WORKFLOW intent, MARKETING, the workspace's marketing purpose");
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and channel = 'EMAIL' and dispatcher = 'LEGACY'`, [A.tenantId])).rows[0].n, 0, "no legacy email row");
    const links = (await db.query(`select "outboxId", "nodeId", "entityId", "automationVersion", "fallbackState" from "AutomationMessageLink" where "tenantId" = $1`, [A.tenantId])).rows;
    assert.equal(links.length, 20);
    let mismatches = 0;
    const variantOf = new Map<string, string>();
    for (const message of routed) {
      const link = links.find(l => l.outboxId === message.id);
      const index = split.splitTestIndex(split.splitTestKey({ automationId: journey.id, entityType: "LEAD", entityId: message.entityId, nodeId: "split" }), 2);
      const expected = index === 0 ? { node: "send-a", template: tplA } : { node: "send-b", template: tplB };
      if (!link || link.nodeId !== expected.node || message.templateId !== expected.template || link.fallbackState !== "PENDING" || link.automationVersion !== 1) mismatches += 1;
      variantOf.set(message.entityId, expected.node);
    }
    assert.equal(mismatches, 0, "every lead's variant (step and template) equals the independent split_test roll; each message linked to its step with the fallback pending");
    const counts = [...variantOf.values()].reduce<Record<string, number>>((acc, node) => ({ ...acc, [node]: (acc[node] ?? 0) + 1 }), {});
    assert.ok(counts["send-a"] > 0 && counts["send-b"] > 0, `both variants used (${JSON.stringify(counts)})`);
    const waits = (await db.query(`select "entityId", "waitingNodeId", record->'__engagementWaits'->'wait'->>'deadline' as deadline from "AutomationQueue" where "tenantId" = $1 and "automationId" = $2 and status = 'PENDING'`, [A.tenantId, journey.id])).rows;
    assert.equal(waits.length, 20);
    assert.ok(waits.every(w => w.waitingNodeId === "wait" && new Date(w.deadline).getTime() > Date.now() + 23 * 3600_000), "each lead waits at the engagement step for a day");
    const routedSenders = (await db.query(`select "senderIdentityId", "routingReason", "routingRuleId" from "CommunicationOutbox" where id = any($1)`, [routed.map(r => r.id)])).rows;
    assert.ok(routedSenders.every(r => r.senderIdentityId === admissions && r.routingReason === "RULE_MATCHED" && r.routingRuleId), `the workflow rule chose the journey's sender (${JSON.stringify(routedSenders[0])})`);
    ok(`20 leads enrolled: 20 WORKFLOW intents (template by id, MARKETING) on SES routing, no legacy email; variants A ${counts["send-a"]} / B ${counts["send-b"]}, each equal to the independent split_test roll; every message linked to its step; the WP-3J rule on the workflow (automationId on the WORKFLOW actor) chose the journey's sender for all 20 (RULE_MATCHED); 20 waits at the engagement step`);

    await drain([A.tenantId]);
    const intents = sentIntents();
    assert.equal(routed.filter(r => intents.has(r.id)).length, 20, "the real service sent every message");
    assert.equal(stand.sent.length, 20, "exactly once each");
    const firstA = routed.find(r => r.templateId === tplA)!;
    const firstB = routed.find(r => r.templateId === tplB)!;
    const docA = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: firstA.id })).document;
    const docB = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: firstB.id })).document;
    assert.match(docA.subject, /^Courses for Lead /);
    assert.match(docB.subject, /^New this spring, Lead /);
    assert.match(docA.html ?? "", /See courses/);
    assert.equal(((docA.html ?? "").match(/Unsubscribe/gi) ?? []).length >= 1, true, "compliance footer present");
    ok("the real service sent each of the 20 messages once through the SES stand-in; the sealed snapshots carry each variant's rendered template (WP-3C pipeline: subject with the lead's name, button label, footer)");

    // Live re-run determinism: 4 other leads enrolled twice take the same branch each time.
    const rerun = A.leadIds.slice(20, 24);
    for (let i = 0; i < 2; i++) assert.equal((await as(A.admin, () => automations.enrollRecordsInAutomation(A.admin as never, journey.id, "LEAD", rerun))).succeeded, 4);
    const rerunRows = await outboxFor(A.tenantId, `o."entityId" = any($2)`, [rerun]);
    assert.equal(rerunRows.length, 8);
    for (const lead of rerun) {
      const picks = rerunRows.filter(r => r.entityId === lead).map(r => r.templateId);
      assert.equal(new Set(picks).size, 1, `lead ${lead}: same template on both runs`);
    }
    await drain([A.tenantId]);
    ok("split_test across the routed path: 4 more leads enrolled twice take the same template both times (two runs, two messages each, one variant per lead)");

    // ---- CLICK: trigger once, waiting step woken once ----
    const lead0 = enrolled[0];
    const message0 = routed.find(r => r.entityId === lead0)!;
    await engage(A.tenantId, message0.id, "CLICK");
    const first = await tick();
    assert.equal(first.failed, 0, JSON.stringify(first));
    assert.equal(first.triggered, 1, `one trigger run (${JSON.stringify(first)})`);
    assert.equal(first.woken, 1, "one waiting step woken");
    assert.deepEqual(await executionsOf(clickFollowUp.id, lead0), ["COMPLETED"], "the click-triggered automation ran once");
    assert.equal((await db.query(`select company from "Lead" where id = $1`, [lead0])).rows[0].company, "Clicked follow-up");
    const backlog = (await db.query(`select record from "AutomationEventBacklog" where "tenantId" = $1 and "eventType" = 'COMMUNICATION_CLICKED'`, [A.tenantId])).rows[0].record;
    assert.equal(backlog.communication.messageId, message0.id);
    assert.equal(backlog.communication.linkKey, "link-1");
    assert.equal(backlog.communication.linkLabel, variantOf.get(lead0) === "send-a" ? "See courses" : "Find your course", "link label from the catalogue");
    assert.equal(backlog.communication.automationId, journey.id);
    assert.equal(backlog.communication.suspectedAutomated, false);
    assert.equal(backlog.eventType, "CLICKED");
    const waitRow = (await db.query(`select status, record->'__engagement'->'wait'->>'eventType' as engaged from "AutomationQueue" where "automationId" = $1 and "entityId" = $2`, [journey.id, lead0])).rows[0];
    assert.deepEqual(waitRow, { status: "PENDING", engaged: "CLICKED" });
    const resumed = await runDue(A);
    assert.ok(resumed.processed >= 1, JSON.stringify(resumed));
    assert.equal(await smsFor(A.tenantId, lead0, "Thanks for your interest!"), 1, "the Engaged branch ran once");
    assert.equal((await db.query(`select status from "AutomationQueue" where "automationId" = $1 and "entityId" = $2`, [journey.id, lead0])).rows[0].status, "COMPLETED");
    ok(`a CLICK on lead 0's message: the COMMUNICATION_CLICKED automation ran exactly once with campaign/link context (message, link-1, label, sending automation, not suspected); the waiting step woke and its "Engaged" branch ran once (${ENFORCE === "true" ? "tenant-scoped automation queue run" : "worker automation queue run"})`);

    // Replay: the cursor moved back an hour (or a second worker): nothing starts or wakes twice.
    await db.query(`update "AutomationEngagementCursor" set "cursorAt" = now() - interval '1 hour', "cursorId" = '' where "tenantId" = $1`, [A.tenantId]);
    const replay = await tick();
    assert.deepEqual([replay.triggered, replay.woken, replay.failed], [0, 0, 0], JSON.stringify(replay));
    await runDue(A);
    assert.deepEqual(await executionsOf(clickFollowUp.id, lead0), ["COMPLETED"]);
    assert.equal(await smsFor(A.tenantId, lead0, "Thanks for your interest!"), 1);
    assert.equal((await db.query(`select count(*)::int as n from "AutomationEngagementDelivery" where "tenantId" = $1`, [A.tenantId])).rows[0].n, 2, "one TRIGGER and one WAIT ledger row");
    // A second, distinct click: the trigger runs once more (once per event); the follow-up branch stays at one.
    await engage(A.tenantId, message0.id, "CLICK");
    const second = await tick();
    if (second.triggered !== 1) {
      console.log("debug second", JSON.stringify(second), JSON.stringify((await db.query(`select id, source, "eventType", "recordedAt", "inboxId" from "CommunicationMessageEvent" where "outboxId" = $1 order by "recordedAt"`, [message0.id])).rows),
        JSON.stringify((await db.query(`select * from "AutomationEngagementCursor"`)).rows), JSON.stringify((await db.query(`select "sourceEventId", target from "AutomationEngagementDelivery"`)).rows),
        JSON.stringify((await db.query(`select id, "suspectedAutomated", "linkKey" from "CommunicationTrackingEvent" where "messageId" = $1`, [message0.id])).rows));
    }
    assert.deepEqual([second.triggered, second.woken], [1, 0]);
    assert.deepEqual(await executionsOf(clickFollowUp.id, lead0), ["COMPLETED", "COMPLETED"]);
    assert.equal(await smsFor(A.tenantId, lead0, "Thanks for your interest!"), 1, "the follow-up branch fired exactly once");
    // A suspected-automated click (scanner) on lead 1's message: nothing starts or wakes.
    const lead1 = enrolled[1];
    await engage(A.tenantId, routed.find(r => r.entityId === lead1)!.id, "CLICK", { suspected: true });
    const scanner = await tick();
    assert.deepEqual([scanner.triggered, scanner.woken], [0, 0]);
    assert.deepEqual(await executionsOf(clickFollowUp.id, lead1), []);
    // An OPEN doesn't satisfy a click wait or a click trigger.
    await engage(A.tenantId, routed.find(r => r.entityId === enrolled[2])!.id, "OPEN");
    assert.deepEqual([(await tick()).triggered, (await tick()).woken], [0, 0]);
    ok("exactly once: a re-read of the history (cursor moved back an hour) starts and wakes nothing; a second click runs the trigger once more (one run per event) while the follow-up branch stays at one; a scanner click and an open start and wake nothing");

    // ---- Delayed fallback ----
    const lead5 = enrolled[5];
    const message5 = routed.find(r => r.entityId === lead5)!;
    await projectBounce(A, message5.id);
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationMessageEvent" where "outboxId" = $1 and "eventType" = 'BOUNCE' and "bounceType" = 'PERMANENT'`, [message5.id])).rows[0].n, 1, "the projection wrote the hard bounce to the history");
    const bounceTick = await tick();
    assert.equal(bounceTick.fallbacksDue, 1, JSON.stringify(bounceTick));
    const fired = await engagement.processDueAutomationFallbacks({});
    assert.equal(fired.fired, 1, JSON.stringify(fired));
    assert.equal(await smsFor(A.tenantId, lead5, "We could not email you, please call us."), 1, "the SMS fallback was queued");
    const fallbackRow = (await db.query(`select payload from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' and "entityId" = $2`, [A.tenantId, lead5])).rows[0];
    assert.equal(fallbackRow.payload.fallbackFromOutboxId, message5.id);
    assert.equal(fallbackRow.payload.fallbackReason, "HARD_BOUNCE");
    assert.equal((await db.query(`select "fallbackState" from "AutomationMessageLink" where "outboxId" = $1`, [message5.id])).rows[0].fallbackState, "FIRED");
    assert.equal((await engagement.processDueAutomationFallbacks({})).fired, 0);
    assert.equal(await smsFor(A.tenantId, lead5, "We could not email you, please call us."), 1, "once");
    // UNKNOWN_ACCEPTANCE before a FAILED (fixture rows as the timeline sync writes them): no fallback.
    const lead6 = enrolled[6];
    const message6 = routed.find(r => r.entityId === lead6)!;
    await db.query(`insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "detailCode", "occurredAt") values ($1, $3, $4, 'LIFECYCLE', 'UNKNOWN_ACCEPTANCE', null, now()), ($2, $3, $4, 'LIFECYCLE', 'FAILED', 'MANUAL_TREATED_AS_FAILED', now())`,
      [`u${randomBytes(10).toString("hex")}`, `f${randomBytes(10).toString("hex")}`, A.tenantId, message6.id]);
    const uncertainTick = await tick();
    assert.deepEqual([uncertainTick.fallbacksDue, uncertainTick.fallbacksSkipped], [0, 1]);
    assert.equal((await db.query(`select "fallbackState", "fallbackReason" from "AutomationMessageLink" where "outboxId" = $1`, [message6.id])).rows[0].fallbackState, "SKIPPED_UNCERTAIN");
    await engagement.processDueAutomationFallbacks({});
    assert.equal(await smsFor(A.tenantId, lead6, "We could not email you, please call us."), 0, "no fallback after an uncertain acceptance");
    ok("delayed fallback on the routed path: a projected hard bounce made the step's SMS fallback due and it was queued once (rebuilt from the automation version, payload names the original message); after UNKNOWN_ACCEPTANCE then FAILED the link is SKIPPED_UNCERTAIN and nothing is sent");

    // ---- Throttle and quiet hours on the routed path ----
    const zone = await getTenantTimeZone(A.tenantId);
    const local = zonedWallClockParts(new Date(), zone);
    const hhmm = (minutes: number) => { const m = ((minutes % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
    const nowMinutes = local.hour * 60 + local.minute;
    const textStep = (id: string, data: Record<string, unknown>) => ({ id, data: { type: "send_email", label: id, channel: "EMAIL", subject: "Visit us", message: "Hello {{lead.name}}, come and visit.", emailCategory: "MARKETING", ...data } });
    const quiet = await createAs({ name: "Quiet", trigger: { type: "MANUAL" },
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, textStep("quiet-send", { quietHours: { start: hhmm(nowMinutes - 60), end: hhmm(nowMinutes + 60) } })], edges: [{ id: "q1", source: "trigger", target: "quiet-send" }] } });
    const before = (await outboxFor(A.tenantId)).length;
    await as(A.admin, () => automations.enrollRecordsInAutomation(A.admin as never, quiet.id, "LEAD", [A.leadIds[24]]));
    assert.equal((await outboxFor(A.tenantId)).length, before, "inside quiet hours: no intent");
    const quietWait = (await db.query(`select "waitingNodeId", "resumeNodeIds", "runAt" from "AutomationQueue" where "automationId" = $1 and status = 'PENDING'`, [quiet.id])).rows[0];
    assert.equal(quietWait.waitingNodeId, "quiet-send");
    assert.deepEqual(quietWait.resumeNodeIds, ["quiet-send"]);
    const waitMinutes = (new Date(quietWait.runAt).getTime() - Date.now()) / 60_000;
    assert.ok(waitMinutes > 55 && waitMinutes <= 61, `resumes when the quiet hours end (${waitMinutes.toFixed(1)} min)`);
    const throttled = await createAs({ name: "Throttled", trigger: { type: "MANUAL" },
      workflow: { nodes: [{ id: "trigger", data: { type: "trigger" } }, textStep("throttle-send", { quietHours: { enabled: false }, throttlePerMinute: 2 })], edges: [{ id: "t1", source: "trigger", target: "throttle-send" }] } });
    const throttleLeads = A.leadIds.slice(25, 28);
    await as(A.admin, () => automations.enrollRecordsInAutomation(A.admin as never, throttled.id, "LEAD", throttleLeads));
    const throttleRows = await outboxFor(A.tenantId, `o."entityId" = any($2)`, [throttleLeads]);
    assert.equal(throttleRows.length, 2, "2 per minute: two sent");
    const otherSenders = (await db.query(`select "senderIdentityId", "routingReason" from "CommunicationOutbox" where id = any($1)`, [throttleRows.map(r => r.id)])).rows;
    assert.ok(otherSenders.every(r => r.senderIdentityId === A.senderId && r.routingReason === "DEFAULT_NO_MATCH"), `another automation is not matched by the journey's rule (${JSON.stringify(otherSenders[0])})`);
    const deferred = (await db.query(`select id, "entityId", "runAt" from "AutomationQueue" where "automationId" = $1 and status = 'PENDING'`, [throttled.id])).rows;
    assert.equal(deferred.length, 1, "the third deferred");
    assert.ok(new Date(deferred[0].runAt).getTime() - Date.now() > 50_000, "a minute later");
    // A minute passes (moved, not waited): the window's sends age out and the deferred step sends once.
    await db.query(`update "AutomationMessageLink" set "createdAt" = "createdAt" - interval '2 minutes' where "tenantId" = $1 and "throttleKey" like '%:throttle-send'`, [A.tenantId]);
    await db.query(`update "AutomationQueue" set "runAt" = now() - interval '1 second' where id = $1`, [deferred[0].id]);
    await runDue(A);
    assert.equal((await outboxFor(A.tenantId, `o."entityId" = $2`, [deferred[0].entityId])).length, 1, "sent once after the window");
    await drain([A.tenantId]);
    ok(`the step's quiet hours (workspace zone ${zone}) and throttle on the routed path: inside quiet hours the step waits until they end with no intent; with 2 per minute two leads send and the third waits a minute, then sends once`);
    const drained = await service.running.shutdown.shutdown("test");
    assert.equal(drained.abandoned, 0);
    service.cleanup();
  } catch (error) {
    service.cleanup();
    throw error;
  }

  // ---- Row security on the new tables (restricted runtime login) ----
  const rt = new Client({ connectionString: urlFor(names.rt, pw.rt, names.db) });
  rt.on("error", () => undefined);
  await rt.connect();
  try {
    const scoped = async <T>(tenantId: string, work: () => Promise<T>) => {
      await rt.query("begin");
      await rt.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      try { return await work(); } finally { await rt.query("rollback"); }
    };
    const count = (table: string) => rt.query(`select count(*)::int as n from "${table}"`).then(r => r.rows[0].n as number);
    const mine = await scoped(A.tenantId, async () => [await count("AutomationMessageLink"), await count("AutomationEngagementCursor"), await count("AutomationEngagementDelivery")]);
    assert.ok(mine.every(n => n > 0), `workspace A sees its own rows (${mine.join("/")})`);
    const theirs = await scoped(B.tenantId, async () => [await count("AutomationMessageLink"), await count("AutomationEngagementCursor"), await count("AutomationEngagementDelivery")]);
    assert.deepEqual(theirs, [0, 0, 0], "workspace B sees none of A's rows");
    const none = await scoped("", async () => [await count("AutomationMessageLink"), await count("AutomationEngagementDelivery")]);
    assert.deepEqual(none, [0, 0], "no workspace: nothing");
    await scoped(B.tenantId, async () => {
      await assert.rejects(rt.query(`insert into "AutomationEngagementCursor" ("tenantId", source, "cursorAt") values ($1, 'MESSAGE_EVENT', now())`, [A.tenantId]), /row-level security/);
    });
  } finally {
    await rt.end();
  }
  ok("row security (restricted runtime login): each workspace sees only its own links, cursors and ledger rows; none without a workspace; writing another workspace's row is refused");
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
    if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "p3n", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200 });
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
    COMM_QUEUE_PREFIX: `p3n${hex}`, COMM_LIMITS_KEY_PREFIX: `p3n${hex}`,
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
