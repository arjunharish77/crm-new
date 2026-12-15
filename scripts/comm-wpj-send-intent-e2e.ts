// Communications P2 WP-J: end-to-end native check of the guarded send intent on a DISPOSABLE
// PostgreSQL 16 cluster and a THROWAWAY Redis, against a loopback SES stand-in reached by the real
// AWS SDK clients (COMM_SES_ENDPOINT). Nothing reaches AWS; no dev database; no network beyond
// 127.0.0.1.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55641/postgres \
//   COMM_TEST_REDIS_URL=redis://127.0.0.1:6397/0 WPJ_STORAGE_ROOT=<scratch>/wpj-files \
//   npx tsx scripts/comm-wpj-send-intent-e2e.ts
//
// 1. A generated database, the full migration chain (base schema + every migration through 0188) as a
//    generated superuser, then four generated logins: the CRM app login (NOSUPERUSER, BYPASSRLS, as
//    production's crm_app, + the comm reader grant), the restricted tenant runtime login (NOBYPASSRLS;
//    blanket DML like scripts/db-setup-tenant-role-local.js, NO comm access: review I-1 / G-W1), and
//    the communications service login
//    (0172's grant function). Every URL is built here and asserted (loopback, port, database, login).
// 2. In BOTH ENFORCE_TENANT_RLS modes (true: tenant work on the restricted runtime login, proved by a
//    revoke probe), with fresh workspaces A and B each time:
//    - every intent refusal code with no half-write (no outbox row, no reservation, no live snapshot);
//    - failure paths through the real claim/outcome/projection code: consent revoked between intent
//      and claim (refused at claim, credits released), UNKNOWN_ACCEPTANCE (hold; tenant ageing flag;
//      a later provider event resolves it and captures), a drifted domain (held at claim);
//    - the happy path through the REAL communications service (startService, sender role, tenant
//      adapter on, allowlist mode): intent 202 -> snapshot sealed -> credits reserved -> claim ->
//      eligibility -> payload (the snapshot) -> comm.attempt (0183 fence) -> stand-in SendEmail with
//      the workspace's own configuration set, TenantName and the List-Unsubscribe pair -> result ->
//      outcome -> credits captured -> DELIVERY event projected; two workspaces at once, each with only
//      its own binding;
//    - a hard bounce event creates a WP-H tenant suppression in that workspace only.
// Everything generated is removed at the end and the leftover count is printed.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import Redis from "ioredis";
import { seedSendableTenant, fixtureAdmin, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const ROOT = resolve(__dirname, "..");
const hex = randomBytes(4).toString("hex");
const DB = `wpj_${hex}`;
const names = { boot: `wpj_${hex}_boot`, app: `wpj_${hex}_app`, rt: `wpj_${hex}_rt`, svc: `wpj_${hex}_svc` };
const pw = { boot: randomBytes(18).toString("hex"), app: randomBytes(18).toString("hex"), rt: randomBytes(18).toString("hex"), svc: randomBytes(18).toString("hex") };
const TEST_ACCOUNT = "111122223333";
const STAFF_A = "staff.tester@example.org";
const STAFF_B = "staff.second@example.org";
const STAFF_C = "staff.third@example.org";
const APP_URL = "https://crm.example.test";
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);
const trees: string[] = [];

function adminUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55640 && port <= 55649)) throw new Error("Only the disposable WP-J cluster ports 55640-55649.");
  url.pathname = "/postgres";
  return url;
}
function urlFor(user: string, password: string) {
  const url = adminUrl();
  url.username = user;
  url.password = password;
  url.pathname = `/${DB}`;
  return url.toString();
}
function assertGenerated(value: string, user: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback");
  assert.equal(url.port, adminUrl().port, "the disposable cluster");
  assert.equal(url.pathname, `/${DB}`, "the generated database");
  assert.equal(decodeURIComponent(url.username), user, `login ${user}`);
}
function redisUrl() {
  const value = process.env.COMM_TEST_REDIS_URL ?? "";
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1", "loopback Redis");
  assert.equal(url.port, "6397", "the throwaway Redis on 6397");
  return value;
}
function storageRoot() {
  const root = process.env.WPJ_STORAGE_ROOT;
  if (!root) throw new Error("Set WPJ_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}

/**
 * A migration tree without other agents' in-progress P3 migrations at or above WPJ_MIGRATIONS_BEFORE
 * (default 0192: 0189-0191 are needed because the shared WP-A gate now reads P3 WP-3K's
 * "CommunicationSendingState"; 0193 was mid-edit and did not apply), as earlier WPs' native checks did.
 */
// Review P2-P3 fixes: the default now takes the whole chain (through 0205; the send intent reads 0197,
// 0201 and 0205 columns). WPJ_MIGRATIONS_BEFORE still narrows it.
const MIGRATIONS_BEFORE = process.env.WPJ_MIGRATIONS_BEFORE || "9999";
// (P3 WP-3K reputation tables come from 0191; the reputation scenarios need them.)
function buildTree(): string {
  const dir = mkdtempSync(join(storageRoot(), "..", "wpj-tree-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && file < MIGRATIONS_BEFORE) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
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
        res.end(JSON.stringify({ ProductionAccessEnabled: false, SendingEnabled: true, EnforcementStatus: "HEALTHY", SendQuota: { Max24HourSend: 200, MaxSendRate: 5, SentLast24Hours: 0 } }));
      } else if (req.method === "POST" && req.url === "/v2/email/outbound-emails") {
        counter += 1;
        const messageId = `0109019a-wpj-${hex}-${counter}`;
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
  const admin = new Client({ connectionString: adminUrl().toString() });
  admin.on("error", () => undefined);
  await admin.connect();
  let db: Client | null = null;
  let stand: Awaited<ReturnType<typeof startStandIn>> | null = null;
  const secretsCleanups: Array<() => void> = [];
  try {
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("admin must be a superuser");
    await admin.query(`create role "${names.boot}" login superuser password '${pw.boot}'`);
    await admin.query(`create role "${names.app}" login nosuperuser bypassrls nocreatedb nocreaterole password '${pw.app}'`);
    await admin.query(`create role "${names.rt}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.rt}'`);
    await admin.query(`create role "${names.svc}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit noreplication password '${pw.svc}'`);
    await admin.query(`create database "${DB}" owner "${names.boot}"`);
    const bootUrl = urlFor(names.boot, pw.boot);
    assertGenerated(bootUrl, names.boot);
    const tree = buildTree();
    trees.push(tree);
    const migration = spawnSync(process.execPath, [join(tree, "scripts/db-migrate-local.js")], {
      cwd: tree,
      env: { ...process.env, DATABASE_URL: bootUrl, DIRECT_DATABASE_URL: bootUrl, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(migration.status, 0, `migration failed: ${migration.stderr.slice(-3000)}`);
    assert.match(migration.stdout, /Applied 0188_communication_send_intent_links\.sql/);
    ok(`full chain migrated (base schema + migrations below ${MIGRATIONS_BEFORE}, including 0188) on a generated database (asserted URL)`);

    db = new Client({ connectionString: bootUrl });
    db.on("error", () => undefined);
    await db.connect();
    for (const role of [names.app, names.rt]) {
      await db.query(`grant connect on database "${DB}" to "${role}"`);
      await db.query(`grant usage on schema public to "${role}"`);
      await db.query(`grant select, insert, update, delete on all tables in schema public to "${role}"`);
      await db.query(`grant usage, select, update on all sequences in schema public to "${role}"`);
    }
    // Review P2-P3 I-1 / G-W1: the comm reader grant goes to the CRM owner login only, never to the
    // restricted tenant runtime login (the real deployment shape).
    await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
    assert.equal((await db.query(`select has_schema_privilege($1, 'comm', 'USAGE') as u`, [names.rt])).rows[0].u, false, "the runtime login has no USAGE on schema comm");

    await db.query(`grant connect on database "${DB}" to "${names.svc}"`);
    await db.query(`select public.comm_admin_grant_service_role($1)`, [names.svc]);
    const roles = (await db.query(`select rolname, rolsuper, rolbypassrls from pg_roles where rolname = any($1) order by 1`, [[names.app, names.rt, names.svc]])).rows;
    assert.deepEqual(roles.map(r => [r.rolsuper, r.rolbypassrls]), [[false, true], [false, false], [false, false]]);

    // CRM in-process environment (asserted URLs).
    const appUrl = urlFor(names.app, pw.app);
    const rtUrl = urlFor(names.rt, pw.rt);
    const svcUrl = urlFor(names.svc, pw.svc);
    assertGenerated(appUrl, names.app);
    assertGenerated(rtUrl, names.rt);
    assertGenerated(svcUrl, names.svc);
    Object.assign(process.env, {
      DATABASE_URL: appUrl, DIRECT_DATABASE_URL: appUrl, TENANT_DATABASE_URL: rtUrl, DATABASE_POOL_MAX: "8", REDIS_URL: "",
      FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), COMM_TENANT_DISPATCH_ENABLED: "true",
    });
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "wpja", keys: { wpja: randomBytes(32) } }));
    const pool = await import("../src/lib/db/pool");
    pool.getPool().on("error", () => undefined);
    pool.getRuntimePool().on("error", () => undefined);

    stand = await startStandIn();
    for (const mode of ["false", "true"] as const) await runMode(db, mode, stand, rUrl, svcUrl, secretsCleanups);

    await pool.closePool().catch(() => undefined);
    const files = existsSync(join(root, "tenants")) ? readdirSync(join(root, "tenants")).filter(dir => dir.startsWith("wpj")) : [];
    for (const dir of files) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
    console.log(`PASS: WP-J guarded send intent end to end, ${step} checks, both ENFORCE_TENANT_RLS modes (true through the non-bypass runtime login), real communications service with the tenant adapter against the loopback SES stand-in. No AWS, no secret printed.`);
  } finally {
    for (const cleanup of secretsCleanups) cleanup();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    if (stand) {
      stand.server.closeAllConnections();
      await new Promise<void>(done => stand!.server.close(() => done()));
    }
    await db?.end().catch(() => undefined);
    await admin.query(`drop database if exists "${DB}" with (force)`).catch(() => undefined);
    for (const role of Object.values(names)) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup ${role}: ${error.message}`));
    const left = await admin.query(`select (select count(*) from pg_database where datname like 'wpj_%')::int as dbs, (select count(*) from pg_roles where rolname like 'wpj_%')::int as roles`);
    console.log(`generated DB/role count after cleanup: ${left.rows[0].dbs}:${left.rows[0].roles}`);
    await admin.end();
    const redis = new Redis(rUrl);
    const keys = await redis.keys(`*wpj${hex}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  }
}

// ---------------------------------------------------------------------------------------------
async function runMode(db: Client, mode: "false" | "true", stand: { endpoint: string; sent: Sent[] }, rUrl: string, svcUrl: string, cleanups: Array<() => void>) {
  process.env.ENFORCE_TENANT_RLS = mode;
  const intent = await import("../src/lib/server/comm-send-intent");
  const claims = await import("../src/lib/server/comm-claims");
  const outcomes = await import("../src/lib/server/comm-outcomes");
  const jobs = await import("../src/lib/server/comm-intent-jobs");
  const projection = await import("../src/lib/server/comm-projection");
  const prefs = await import("../src/lib/server/comm-preferences");
  const support = await import("../src/lib/server/comm-operation-support");
  const suppression = await import("../src/lib/server/comm-suppression");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const fmt = await import("../src/lib/communication-snapshots/format");
  const settings = support.readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true" });
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const suffix = `${mode === "true" ? "t" : "f"}${hex}`;
  const A = await seedSendableTenant(db, { tenantId: `wpja_${suffix}`, domain: `acme-${suffix}.example`, account: TEST_ACCOUNT });
  const B = await seedSendableTenant(db, { tenantId: `wpjb_${suffix}`, domain: `beta-${suffix}.example`, account: TEST_ACCOUNT });
  const adminA = fixtureAdmin(A);
  const adminB = fixtureAdmin(B);

  const consent = async (t: SendableTenant, address: string, status: "OPTED_IN" | "OPTED_OUT") => withTransaction({ id: "", tenantId: t.tenantId }, async tx => {
    const recipient = suppression.normalizeRecipientForHash(address)!;
    const recipientId = await prefs.ensureRecipient(tx, t.tenantId, recipient, { entity: null, source: "ADMIN" });
    await prefs.recordConsentEvent(tx, { tenantId: t.tenantId, subject: { recipientId }, channel: "EMAIL", scopeKey: "purpose:newsletter", status, source: "ADMIN", actor: { kind: "SYSTEM" }, lawfulBasis: "CONSENT" });
  });
  for (const address of [STAFF_A, STAFF_B, STAFF_C]) await consent(A, address, "OPTED_IN");
  await consent(B, STAFF_A, "OPTED_IN");
  const leadId = `lead_${suffix}`;
  const leadObject = `obj_lead_${suffix}`;
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [leadObject, A.tenantId]);
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha Rao', $4, $5, now())`, [leadId, A.tenantId, leadObject, STAFF_A, A.adminUserId]);
  const marketing = (to: string, extra: Record<string, unknown> = {}) => ({ category: "MARKETING", purposeKey: "newsletter", subject: "Admissions open", text: "Hello, admissions are open.", recipients: [{ to }], ...extra });
  const business = (to: string, extra: Record<string, unknown> = {}) => ({ category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Your enquiry", text: "Thanks for your enquiry.", recipients: [{ to }], ...extra });
  const send = (t: SendableTenant, body: unknown, entryPoint = "INDIVIDUAL", overrides = {}) => intent.createSendIntent(entryPoint, { kind: "USER", user: fixtureAdmin(t) }, body, overrides);
  const codeOf = async (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => error instanceof intent.SendIntentError ? error.code : `other:${error instanceof Error ? error.message : String(error)}`);
  const counts = async (t: SendableTenant) => (await db.query(
    `select (select count(*)::int from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE') as outbox,
            (select count(*)::int from "CommunicationCreditReservation" where "tenantId" = $1) as reservations,
            (select count(*)::int from "CommunicationSentSnapshot" where "tenantId" = $1 and "expiresAt" > now()) as live`, [t.tenantId])).rows[0];
  const refuse = async (label: string, expected: string, work: () => Promise<unknown>, t: SendableTenant = A) => {
    const before = await counts(t);
    assert.equal(await codeOf(work()), expected, tag(label));
    assert.deepEqual(await counts(t), before, tag(`${label}: nothing half-written`));
  };
  const outbox = async (id: string) => (await db.query(`select * from "CommunicationOutbox" where id = $1`, [id])).rows[0];
  const reservation = async (t: SendableTenant, id: string) => (await db.query(`select state, "capturedCredits"::int as captured, "releasedCredits"::int as released from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`, [t.tenantId, id])).rows[0];
  const claim = async (workload: "campaign" | "interactive" | "transactional") => {
    const result = await claims.claimCommWork({ contractVersion: 1, workload, batchSize: 25, includeTenant: true }, { settings });
    assert.ok(result.ok);
    return result.value.claims;
  };
  const attempt = async (c: { claimId: string; generation: number; intentRef: string; configurationSet: string; tenant?: { tenantId: string } }) => {
    const id = randomBytes(18).toString("base64url");
    const svc = new Client({ connectionString: svcUrl });
    await svc.connect();
    try {
      await svc.query(
        `insert into comm.attempt (id, scope, "tenantId", "outboxId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "configurationSet", "correlationId", "startedAt")
         values ($1, 'TENANT', $2, $3, $4, $5, 1, $6, 'ap-south-1', $7, $8, now())`, [id, c.tenant!.tenantId, c.intentRef, c.claimId, c.generation, TEST_ACCOUNT, c.configurationSet, `att.${id}`]);
    } finally {
      await svc.end();
    }
    return id;
  };
  const result = async (attemptId: string, outcome: string, providerMessageId: string | null) => {
    const svc = new Client({ connectionString: svcUrl });
    await svc.connect();
    try {
      await svc.query(`insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "errorCode", "finishedAt") values ($1, $2, $3, $4, $5, now())`,
        [randomBytes(18).toString("base64url"), attemptId, outcome, providerMessageId, outcome === "ACCEPTED" ? null : "SES_TIMEOUT"]);
    } finally {
      await svc.end();
    }
  };
  const inbox = async (input: { providerMessageId: string; set: string; type: string; bounce?: string; recipient: string; tags: Record<string, string> }) => {
    const r = suppression.normalizeRecipientForHash(input.recipient)!;
    const id = randomBytes(18).toString("base64url");
    await db.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
         "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
       values ($1, 'SES_SQS', $2, $3, $4, 'ap-south-1', $5, $6, $7, $8, now(), now(), $9, $10, false, $11::jsonb, '{}'::jsonb)`,
      [id, `sns-${id}:0`, createHash("sha256").update(id).digest("hex"), TEST_ACCOUNT, input.set, input.providerMessageId, input.type, input.bounce ?? null, r.hash, r.domain, JSON.stringify(input.tags)]);
    return id;
  };
  const project = async () => {
    for (let i = 0; i < 5; i++) await projection.projectProviderEvents({ limit: 100, fullSweep: true });
  };

  // ---- RLS proof: in mode true the intent's tenant work runs on the restricted runtime login ----
  if (mode === "true") {
    await db.query(`revoke insert on public."CommunicationOutbox" from "${names.rt}"`);
    assert.match(await codeOf(send(A, business(STAFF_A))), /permission denied/, tag("tenant work runs on the non-bypass runtime login"));
    await db.query(`grant insert on public."CommunicationOutbox" to "${names.rt}"`);
    const probeLive = (await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where "tenantId" = $1 and "expiresAt" > now()`, [A.tenantId])).rows[0].n;
    assert.equal(probeLive, 0, tag("the probe's phase-B snapshot was expired by the compensation"));
    ok(tag("ENFORCE_TENANT_RLS=true: the intent transaction runs on the restricted runtime login (revoke probe), and the probe left no live snapshot"));
  }

  // ---- 1. Refusal codes at intent, nothing half-written ----
  await refuse("unknown entry point", "ENTRY_POINT_UNKNOWN", () => intent.createSendIntent("NEWSLETTER", { kind: "USER", user: adminA }, business(STAFF_A)));
  await refuse("strict body (tenant override)", "INVALID_REQUEST", () => send(A, { ...business(STAFF_A), tenantId: B.tenantId }));
  await refuse("individual needs exactly one recipient", "RECIPIENT_COUNT_INVALID", () => send(A, { ...business(STAFF_A), recipients: [{ to: STAFF_A }, { to: STAFF_B }] }));
  await refuse("attachments", "ATTACHMENTS_DISABLED", () => send(A, business(STAFF_A, { attachments: [{ fileId: "f" }] })));
  await refuse("ad-hoc HTML", "HTML_NOT_SUPPORTED", () => send(A, business(STAFF_A, { html: "<p>x</p>" })));
  await refuse("unknown field token", "TEMPLATE_VARIABLE_INVALID", () => send(A, business(STAFF_A, { text: "Hi {{first_name}}" })));
  await refuse("record of another workspace", "RECORD_NOT_FOUND", () => send(B, business(STAFF_A, { recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] })), B);
  await refuse("another workspace's sender", "SENDER_NOT_FOUND", () => send(B, business(STAFF_A, { senderId: A.senderId })), B);
  // Owner decision 14 Dec 2026 (do-not-contact flags; supersedes Q8 for sending): purposes and recorded consent
  // no longer refuse (the old PURPOSE_UNKNOWN / CONSENT_REQUIRED expectations were replaced by these two):
  // the lead's Do not Email flag, and the person's own unsubscribe of an address, refuse DO_NOT_EMAIL.
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [leadId]);
  await refuse("lead marked Do not Email (any category)", "DO_NOT_EMAIL", () => send(A, business(STAFF_A, { recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] })));
  await db.query(`update "Lead" set "doNotEmail" = false where id = $1`, [leadId]);
  await consent(B, STAFF_B, "OPTED_OUT");
  await refuse("the person unsubscribed the address (recipient opt-out)", "DO_NOT_EMAIL", () => send(B, marketing(STAFF_B)), B);
  await withTransaction({ id: "", tenantId: A.tenantId }, tx => prefs.addTenantSuppression(tx, { tenantId: A.tenantId, recipient: suppression.normalizeRecipientForHash("blocked@example.org")!, reason: "MANUAL", source: "ADMIN" }));
  await refuse("suppressed recipient refused at intent", "SUPPRESSED", () => send(A, business("blocked@example.org")));
  // A non-admin user (record write, not workspace admin) can't bulk send.
  const staffRole = `role_staff_${suffix}`;
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Staff', '{"modules":{"leads":"write","opportunities":"write"}}', now())`, [staffRole, A.tenantId]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Staff', 'x', $4, now())`, [`staff_${suffix}`, A.tenantId, `staff@${suffix}.invalid`, staffRole]);
  await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'USER', $4)`, [randomUUID(), A.tenantId, A.senderId, `staff_${suffix}`]);
  const staffUser = { id: `staff_${suffix}`, tenantId: A.tenantId, isTenantAdmin: false, role: { permissions: { modules: { leads: "write", opportunities: "write" } } }, permissionTemplates: [] };
  await refuse("bulk by a non-admin", "FORBIDDEN", () => intent.createSendIntent("BULK", { kind: "USER", user: staffUser }, { ...business(STAFF_A), recipients: [{ to: STAFF_A }, { to: STAFF_B }] }));
  await refuse("API entry point for a user", "FORBIDDEN", () => intent.createSendIntent("API", { kind: "USER", user: adminA }, business(STAFF_A)));
  await refuse("API key without the workspace's API access", "FORBIDDEN", () => intent.createSendIntent("API", { kind: "API_KEY", tenantId: A.tenantId, apiKeyId: "key_1" }, business(STAFF_A)));
  await refuse("campaign feature off (P3 hook)", "FEATURE_DISABLED", () => intent.createSendIntent("CAMPAIGN", { kind: "WORKFLOW", tenantId: A.tenantId }, business(STAFF_A)));
  await db.query(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL_WORKFLOW'`, [A.tenantId]);
  await refuse("workflow feature off", "FEATURE_DISABLED", () => intent.enqueueWorkflowSendIntent(A.tenantId, business(STAFF_A)));
  await db.query(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL_WORKFLOW'`, [A.tenantId]);
  await db.query(`update "TenantModuleEntitlement" set status = 'TRIAL', "trialEndsAt" = now() - interval '1 hour' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [A.tenantId]).catch(async () => {
    await db.query(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [A.tenantId]);
  });
  const trialCode = await codeOf(send(A, business(STAFF_A)));
  assert.ok(trialCode === "TRIAL_EXPIRED" || trialCode === "FEATURE_DISABLED", tag(`trial ended / feature off: ${trialCode}`));
  await db.query(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [A.tenantId]);
  await db.query(`update "CommunicationEmergencyStop" set active = true, reason = 'WP-J check', "startedBy" = 'wpj', "startedAt" = now(), version = version + 1 where id = 'singleton'`);
  await refuse("platform emergency stop", "COMMUNICATIONS_PAUSED", () => send(A, business(STAFF_A)));
  await db.query(`update "CommunicationEmergencyStop" set active = false, "liftedBy" = 'wpj', "liftedAt" = now(), "liftReason" = 'WP-J check done', version = version + 1 where id = 'singleton'`);
  await db.query(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [A.tenantId]);
  await refuse("suspended workspace", "TENANT_INACTIVE", () => send(A, business(STAFF_A)));
  await db.query(`update "Tenant" set status = 'ACTIVE' where id = $1`, [A.tenantId]);
  await db.query(`update "CommunicationConfigurationSet" set state = 'DRIFTED', "driftCodes" = '{DESTINATION_DISABLED}' where "tenantId" = $1 and profile = 'TX'`, [A.tenantId]);
  await refuse("configuration set not READY", "CONFIGURATION_SET_NOT_READY", () => send(A, business(STAFF_A)));
  await db.query(`update "CommunicationConfigurationSet" set state = 'READY', "driftCodes" = '{}' where "tenantId" = $1 and profile = 'TX'`, [A.tenantId]);
  await db.query(`update "CommunicationDomain" set state = 'DRIFTED', "driftCodes" = '{DKIM_FAILED}' where id = $1`, [A.domainId]);
  await refuse("drifted domain at intent", "DOMAIN_UNVERIFIED", () => send(A, business(STAFF_A)));
  await db.query(`update "CommunicationDomain" set state = 'VERIFIED', "driftCodes" = '{}' where id = $1`, [A.domainId]);
  await db.query(`delete from "CommunicationSenderDefault" where "tenantId" = $1 and category = 'TRANSACTIONAL'`, [A.tenantId]);
  await refuse("no permitted default sender", "SENDER_REQUIRED", () => send(A, { ...business(STAFF_A), category: "TRANSACTIONAL", purposeKey: "transactional" }));
  await db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', 'TRANSACTIONAL', $2)`, [A.tenantId, A.senderId]);
  // Snapshot storage failing: no message, nothing reserved.
  await refuse("snapshot storage failure", "SNAPSHOT_STORAGE_FAILED", () => send(A, business(STAFF_A), "INDIVIDUAL", {
    writeSnapshot: async () => { throw new fmt.SnapshotError("SNAPSHOT_STORAGE_FAILED"); },
  }));
  ok(tag("intent refusals: entry point, strict body, recipient count, attachments, HTML, unknown field, record/sender of another workspace, Do not Email (lead flag and the person's unsubscribe), suppression, bulk/API permission, campaign feature off, workflow feature off, trial ended, emergency stop, suspension, set not READY, drifted domain, no default sender, snapshot storage; each with no outbox row, reservation or live snapshot"));

  // P3 WP-3K reputation (enforced state) and the Q13 warm-up cap, through the real gate and allowance.
  const sendingState = (t: SendableTenant, scope: "TENANT" | "DOMAIN", state: string, extra: { capOverride?: number } = {}) => db.query(
    `insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", state, "observedState", "capOverride", "stateChangedAt", "stateChangedBy")
     values ($1, $2, $3, $4, $4, $5, now(), 'wpj-check')
     on conflict ("tenantId", scope, "scopeKey") do update set state = excluded.state, "observedState" = excluded."observedState", "capOverride" = excluded."capOverride"`,
    [t.tenantId, scope, scope === "TENANT" ? "TENANT" : t.domainId, state, extra.capOverride ?? null]);
  const clearStates = (t: SendableTenant) => db.query(`delete from "CommunicationSendingState" where "tenantId" = $1`, [t.tenantId]);
  await sendingState(A, "TENANT", "RESTRICTED");
  const restrictedOk = await send(A, business(STAFF_A));
  assert.equal(restrictedOk.messages.length, 1, tag("RESTRICTED workspace: business mail accepted"));
  await refuse("RESTRICTED workspace refuses marketing", "REPUTATION_RESTRICTED", () => send(A, marketing(STAFF_A)));
  const restrictedClaim = (await claim("interactive")).find(c => c.intentRef === restrictedOk.messages[0].messageRef);
  assert.ok(restrictedClaim, tag("RESTRICTED workspace: the business row is claimed (category passed to the claim gate)"));
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED', "leaseExpiresAt" = null where id = $1`, [restrictedOk.messages[0].messageRef]);
  await sendingState(A, "TENANT", "PAUSED");
  await refuse("PAUSED workspace refuses business mail", "REPUTATION_PAUSED", () => send(A, business(STAFF_A)));
  await refuse("PAUSED workspace refuses marketing", "REPUTATION_PAUSED", () => send(A, marketing(STAFF_A)));
  await refuse("PAUSED workspace refuses transactional mail", "REPUTATION_PAUSED", () => send(A, { ...business(STAFF_A), category: "TRANSACTIONAL", purposeKey: "transactional" }));
  // A queued business row of a workspace paused after intent is held at claim, not sent.
  await clearStates(A);
  const beforePause = await send(A, business(STAFF_A));
  await sendingState(A, "TENANT", "PAUSED");
  assert.equal((await claim("interactive")).filter(c => c.intentRef === beforePause.messages[0].messageRef).length, 0, tag("paused after intent: held at claim"));
  assert.equal((await outbox(beforePause.messages[0].messageRef)).status, "QUEUED");
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [beforePause.messages[0].messageRef]);
  await clearStates(A);
  await sendingState(A, "DOMAIN", "RESTRICTED");
  assert.equal((await send(A, business(STAFF_A))).messages.length, 1, tag("RESTRICTED domain: business mail accepted"));
  await refuse("RESTRICTED sending domain refuses marketing", "DOMAIN_REPUTATION_RESTRICTED", () => send(A, marketing(STAFF_A)));
  await sendingState(A, "DOMAIN", "PAUSED");
  await refuse("PAUSED sending domain refuses business mail", "DOMAIN_REPUTATION_PAUSED", () => send(A, business(STAFF_A)));
  await clearStates(A);
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where "tenantId" = $1 and dispatcher = 'COMM_SERVICE' and status = 'QUEUED'`, [A.tenantId]);
  // Warm-up cap: a fresh workspace with a cap of 1 marketing intent per rolling 24 hours.
  const D = await seedSendableTenant(db, { tenantId: `wpjd_${suffix}`, domain: `delta-${suffix}.example`, account: TEST_ACCOUNT });
  await consent(D, STAFF_A, "OPTED_IN");
  await consent(D, STAFF_B, "OPTED_IN");
  await sendingState(D, "TENANT", "NORMAL", { capOverride: 1 });
  assert.equal((await send(D, marketing(STAFF_A))).messages.length, 1, tag("within the warm-up cap"));
  const beforeCap = await counts(D);
  assert.equal(await codeOf(send(D, marketing(STAFF_B))), "DAILY_CAP_EXCEEDED", tag("warm-up cap reached"));
  assert.deepEqual(await counts(D), beforeCap, tag("cap refusal: no outbox row, no credit reservation, no live snapshot"));
  assert.equal((await send(D, business(STAFF_B))).messages.length, 1, tag("the cap counts marketing only"));
  await sendingState(D, "DOMAIN", "NORMAL", { capOverride: 1 });
  await sendingState(D, "TENANT", "NORMAL");
  assert.equal(await codeOf(send(D, marketing(STAFF_B))), "DOMAIN_DAILY_CAP_EXCEEDED", tag("domain warm-up cap reached"));
  ok(tag("reputation: RESTRICTED lets business mail through (intent and claim) and refuses marketing; PAUSED refuses every category and holds queued rows at claim; domain states apply to the sender's own domain; the warm-up cap (workspace and domain) is refused before any credit reservation, with nothing written"));

  // Credits refused in phase C: the snapshot written in phase B is expired at once (no half-write).
  const C = await seedSendableTenant(db, { tenantId: `wpjc_${suffix}`, domain: `gamma-${suffix}.example`, account: TEST_ACCOUNT, includedQuota: 1 });
  const first = await send(C, business(STAFF_A));
  assert.equal(first.messages.length, 1);
  const beforeQuota = await counts(C);
  assert.equal(await codeOf(send(C, business(STAFF_B))), "QUOTA_EXCEEDED", tag("included quota used up"));
  assert.deepEqual(await counts(C), beforeQuota, tag("credit refusal: no outbox, no reservation, no live snapshot"));
  const expired = (await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where "tenantId" = $1 and "expiresAt" <= now()`, [C.tenantId])).rows[0].n;
  assert.equal(expired, 1, tag("the phase-B snapshot of the refused message was expired (retention deletes it)"));
  ok(tag("QUOTA_EXCEEDED in the write transaction rolls back the reservation and the row and expires the sealed snapshot"));

  // Idempotency: a repeat answers the same message; a different body with the same key is refused.
  const keyed = await send(A, business(STAFF_A, { idempotencyKey: `idem-${suffix}` }));
  const again = await send(A, business(STAFF_A, { idempotencyKey: `idem-${suffix}` }));
  assert.deepEqual(again.messages.map(m => [m.messageRef, m.duplicate]), [[keyed.messages[0].messageRef, true]]);
  await refuse("idempotency key reused for another request", "IDEMPOTENCY_KEY_REUSED", () => send(A, business(STAFF_B, { idempotencyKey: `idem-${suffix}` })));
  ok(tag("idempotent repeat answers the existing message; a different request with the same key is refused"));
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [keyed.messages[0].messageRef]);

  // Template with a permitted field: rendered from the record, version marked used.
  const templateId = `tpl_${suffix}`;
  await db.query(
    `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "textBody", purpose, "variableSchema", "sanitizerVersion")
     values ($1, $2, 'EMAIL', 'Welcome', 'Welcome {{name}}', 'Hi {{name}}, welcome.', 'APPROVED', 'plain', 'Hi {{name}}, welcome.', 'BUSINESS_COMMUNICATION', $3::jsonb, null)`,
    [templateId, A.tenantId, JSON.stringify([{ key: "name", source: "lead", fieldId: "lead_name", required: true }])]);
  const templated = await send(A, { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", templateId, recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] });
  const used = (await db.query(`select "usedAt" is not null as used from "CommunicationTemplate" where id = $1`, [templateId])).rows[0].used;
  assert.equal(used, true, tag("markTemplateVersionUsed"));
  const snapshots = await import("../src/lib/server/comm-sent-snapshots");
  const stored = await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: templated.messages[0].messageRef });
  assert.equal(stored.document.subject, "Welcome Asha Rao");
  assert.equal(stored.document.text, "Hi Asha Rao, welcome.");
  // A hidden field for a user without access: no default -> refused.
  const hiddenUser = { ...staffUser, role: { permissions: { modules: { leads: "write" }, fieldPermissions: { leads: { name: "hidden" } } } } };
  await refuse("a field the user can't read and no default", "TEMPLATE_VARIABLE_INVALID", () => intent.createSendIntent("INDIVIDUAL", { kind: "USER", user: hiddenUser }, { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", templateId, recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] }));
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [templated.messages[0].messageRef]);
  ok(tag("template send renders permitted fields from the record (snapshot holds the rendered text), marks the version used; a hidden field without default is refused"));

  // P3 WP-3C: a block template carries its own compliance footer; WP-J renders it through the WP-3C
  // pipeline and adds no second footer (the List-Unsubscribe headers still apply to marketing).
  const templates = await import("../src/lib/communication-templates/content");
  const fields = await import("../src/lib/communication-templates/fields");
  const pipeline = await import("../src/lib/communication-html/template-pipeline");
  const validated = templates.validateTemplateContent({ editorType: "blocks", purpose: "MARKETING", subject: "Hello {{name}}",
    variables: [{ key: "name", source: "lead", fieldId: "lead_name", required: false, default: "there" }],
    designJson: { schemaVersion: 1, type: "email", blocks: [
      { type: "text", id: "t1", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "name" } }] }] } },
      { type: "footer", id: "f1" }] } } as never, { channel: "EMAIL", catalogue: fields.STANDARD_TEMPLATE_FIELDS, access: { leads: {}, opportunities: {} } });
  assert.ok(validated.ok, "block template validates");
  const storedBlock = pipeline.prepareTemplateContentForStorage(validated.ok ? validated.content : (null as never));
  assert.ok(storedBlock.ok, "block template renders for storage");
  const block = storedBlock.ok ? storedBlock.content : (null as never);
  const blockId = `tplb_${suffix}`;
  await db.query(
    `insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "approvalStatus", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody", purpose, "variableSchema", "sanitizerVersion")
     values ($1, $2, 'EMAIL', 'Newsletter', $3, $4, 'APPROVED', 'blocks', $5::jsonb, $6, $7, $4, 'MARKETING', $8::jsonb, $9)`,
    [blockId, A.tenantId, block.subject, block.textBody, JSON.stringify(block.designJson), block.designSchemaVersion, block.htmlBody, JSON.stringify(block.variables), block.sanitizerVersion]);
  const blockBody = { category: "MARKETING", purposeKey: "newsletter", templateId: blockId, recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] };
  await refuse("block footer without a workspace postal address", "POSTAL_ADDRESS_REQUIRED", () => send(A, blockBody));
  // The default dependency reads the workspace setting (Settings > Messaging > Email preferences, migration 0197).
  await db.query(`insert into "CommunicationPreferenceSettings" ("tenantId", "postalAddress") values ($1, $2) on conflict ("tenantId") do update set "postalAddress" = excluded."postalAddress"`, [A.tenantId, "Acme Ltd, 2 Settings Road, Pune 411002"]);
  const fromSetting = await send(A, blockBody);
  const settingSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: fromSetting.messages[0].messageRef })).document;
  assert.equal(settingSnap.compliance.postalAddress, "Acme Ltd, 2 Settings Road, Pune 411002", tag("postal address read from the workspace setting"));
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [fromSetting.messages[0].messageRef]);
  await db.query(`update "CommunicationPreferenceSettings" set "postalAddress" = null where "tenantId" = $1`, [A.tenantId]);
  const blockSent = await send(A, blockBody, "INDIVIDUAL", { postalAddress: async () => "Acme Ltd, 1 Main Road, Pune 411001" });
  const blockSnap = (await snapshots.readSentSnapshotForDispatch({ tenantId: A.tenantId, messageRef: blockSent.messages[0].messageRef })).document;
  const count = (text: string | null, needle: string) => (text ?? "").split(needle).length - 1;
  assert.equal(count(blockSnap.html, "/api/public/comm/unsubscribe/pt1."), 1, tag("exactly one unsubscribe link in the HTML (the template's footer)"));
  assert.equal(count(blockSnap.html, "/preferences/pt1."), 1, tag("exactly one preference link in the HTML"));
  assert.equal(count(blockSnap.html, "Acme Ltd, 1 Main Road"), 1, tag("one postal address"));
  assert.equal(count(blockSnap.html, "Unsubscribe or change your email preferences"), 0, tag("no WP-J footer added to a block template"));
  assert.equal(count(blockSnap.text, "/api/public/comm/unsubscribe/pt1."), 1, tag("exactly one unsubscribe link in the text part"));
  assert.equal(count(blockSnap.text, "To stop these emails"), 0, tag("no WP-J text footer added"));
  assert.ok(/ses:no-track/.test(blockSnap.html ?? ""), tag("WP-3C link policy applied (no-track on the compliance links)"));
  assert.ok((blockSnap.html ?? "").includes("Hi Asha Rao") && blockSnap.subject === "Hello Asha Rao", tag("variables filled in send mode"));
  assert.deepEqual([blockSnap.compliance.footerHtml, blockSnap.compliance.footerText, blockSnap.compliance.postalAddress], [null, null, "Acme Ltd, 1 Main Road, Pune 411001"]);
  assert.match(blockSnap.headers.listUnsubscribe ?? "", /^<https:\/\/crm\.example\.test\/api\/public\/comm\/unsubscribe\/pt1\./, tag("List-Unsubscribe header still set for marketing"));
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = $1`, [blockSent.messages[0].messageRef]);
  ok(tag("block template: rendered through the WP-3C pipeline with exactly one footer (no WP-J footer), List-Unsubscribe headers kept; refused POSTAL_ADDRESS_REQUIRED without a postal address"));

  // ---- 2. Unsubscribed between intent and claim: refused at claim, credits released ----
  const revoked = await send(A, marketing(STAFF_C));
  const revokedId = revoked.messages[0].messageRef;
  assert.equal((await reservation(A, revokedId)).state, "RESERVED");
  await consent(A, STAFF_C, "OPTED_OUT");
  assert.equal((await claim("campaign")).filter(c => c.intentRef === revokedId).length, 0);
  const revokedRow = await outbox(revokedId);
  // Owner decision 14 Dec 2026: the person's opt-out is Do not Email -> SUPPRESSED at claim (was CANCELLED CONSENT_REQUIRED).
  assert.deepEqual([revokedRow.status, revokedRow.error], ["SUPPRESSED", "SUPPRESSED"]);
  assert.deepEqual(await reservation(A, revokedId), { state: "RELEASED", captured: 0, released: 1 });
  ok(tag("unsubscribed after intent: refused at claim (SUPPRESSED, Do not Email), credits released"));

  // ---- 3. Drifted domain at claim: held, not claimed; continues once repaired ----
  const drift = await send(A, business(STAFF_A));
  const driftId = drift.messages[0].messageRef;
  await db.query(`update "CommunicationDomain" set state = 'DRIFTED', "driftCodes" = '{ASSOCIATION_MISSING}' where id = $1`, [A.domainId]);
  assert.equal((await claim("interactive")).filter(c => c.intentRef === driftId).length, 0);
  const held = await outbox(driftId);
  assert.deepEqual([held.status, held.error], ["QUEUED", "DOMAIN_UNVERIFIED"]);
  assert.ok(new Date(held.nextAttemptAt).getTime() > Date.now() + 30_000, tag("held a minute, not re-locked every tick"));
  assert.equal((await reservation(A, driftId)).state, "RESERVED");
  await db.query(`update "CommunicationDomain" set state = 'VERIFIED', "driftCodes" = '{}' where id = $1`, [A.domainId]);
  await db.query(`update "CommunicationOutbox" set "nextAttemptAt" = now() where id = $1`, [driftId]);
  const resumed = (await claim("interactive")).find(c => c.intentRef === driftId);
  assert.ok(resumed, tag("claimed after repair"));
  ok(tag("drifted domain: held at claim (QUEUED DOMAIN_UNVERIFIED, credits still reserved), claimed once repaired"));

  // ---- 4. UNKNOWN_ACCEPTANCE: hold; ageing flag; a later event resolves and captures ----
  const unknownAttempt = await attempt(resumed!);
  await result(unknownAttempt, "UNKNOWN_ACCEPTANCE", null);
  const reported = await outcomes.reportCommOutcome({ contractVersion: 1, claimId: resumed!.claimId, generation: resumed!.generation, attemptId: unknownAttempt, outcome: "UNKNOWN_ACCEPTANCE" }, { settings });
  assert.ok(reported.ok && reported.value.status === "UNKNOWN_ACCEPTANCE");
  assert.equal((await reservation(A, driftId)).state, "HELD");
  await jobs.reconcileCommAttempts({ settings, now: new Date(Date.now() + 25 * 3600_000) });
  assert.equal((await outbox(driftId)).needsManualDecision, true, tag("tenant UNKNOWN ageing flag"));
  await inbox({ providerMessageId: `0109019a-unknown-${suffix}`, set: resumed!.configurationSet, type: "DELIVERY", recipient: STAFF_A, tags: { crm_scope: "T", crm_intent: driftId, crm_attempt: unknownAttempt } });
  await project();
  const resolvedRow = await outbox(driftId);
  assert.deepEqual([resolvedRow.status, resolvedRow.deliveryState, resolvedRow.needsManualDecision], ["SENT", "DELIVERED", false]);
  assert.deepEqual(await reservation(A, driftId), { state: "CAPTURED", captured: 1, released: 0 });
  ok(tag("UNKNOWN_ACCEPTANCE holds the credits, ages into needsManualDecision, and a provider DELIVERY event resolves it (SENT, captured)"));

  // ---- 4b. Review P2-P3 fixes through the real code paths (no comm reader grant on the runtime login) ----
  // I-2: a recipient that names a record must be that record's own email (P1 recipient-hash normalisation).
  await refuse("recipient is not the record's email (review I-2)", "RECIPIENT_RECORD_MISMATCH", () => send(A, business(STAFF_B, { recipients: [{ to: STAFF_B, record: { entityType: "LEAD", entityId: leadId } }] })));
  // I-2 coordinator ruling: Do not Email on ANY lead with the address blocks a send naming an unflagged duplicate.
  const dupLead = `lead_dup_${suffix}`;
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "ownerId", "doNotEmail", "updatedAt") values ($1, $2, $3, 'Asha R', $4, $5, true, now())`, [dupLead, A.tenantId, leadObject, STAFF_A.toUpperCase(), A.adminUserId]);
  await refuse("Do not Email on a duplicate lead with the same address (review I-2)", "DO_NOT_EMAIL", () => send(A, business(STAFF_A, { recipients: [{ to: STAFF_A, record: { entityType: "LEAD", entityId: leadId } }] })));
  await db.query(`delete from "Lead" where id = $1`, [dupLead]);
  // M-4: the same caller key on two entry points: two messages (own namespaces), stored as ui:/wf:.
  const sharedKey = `shared-${suffix}`;
  const asUser = await send(A, business("namespace@example.org", { idempotencyKey: sharedKey }));
  const asWorkflow = await intent.enqueueWorkflowSendIntent(A.tenantId, business("namespace@example.org", { idempotencyKey: sharedKey }));
  assert.notEqual(asUser.messages[0].messageRef, asWorkflow.messages[0].messageRef, tag("separate key namespaces"));
  assert.equal(asWorkflow.messages[0].duplicate, false);
  assert.deepEqual((await db.query(`select "idempotencyKey" from "CommunicationOutbox" where id = any($1) order by "idempotencyKey"`, [[asUser.messages[0].messageRef, asWorkflow.messages[0].messageRef]])).rows.map(r => r.idempotencyKey), [`ui:${sharedKey}`, `wf:${sharedKey}`]);
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where id = any($1)`, [[asUser.messages[0].messageRef, asWorkflow.messages[0].messageRef]]);
  // I-3: a system producer's not-before: nextAttemptAt = notBefore, expiry counted from it, not claimable before.
  const later = new Date(Date.now() + 2 * 3600_000);
  const scheduled = await intent.enqueueWorkflowSendIntent(A.tenantId, business("later@example.org", { notBefore: later.toISOString() }));
  const scheduledId = scheduled.messages[0].messageRef;
  const scheduledRow = await outbox(scheduledId);
  assert.equal(new Date(scheduledRow.nextAttemptAt).getTime(), later.getTime(), tag("nextAttemptAt = notBefore"));
  assert.equal(new Date(scheduledRow.notBefore).getTime(), later.getTime());
  assert.equal(new Date(scheduledRow.expiresAt).getTime() - later.getTime(), 3 * 86_400_000, tag("expiry counted from notBefore"));
  assert.equal((await claim("interactive")).filter(c => c.intentRef === scheduledId).length, 0, tag("not claimed before notBefore"));
  await db.query(`update "CommunicationOutbox" set "nextAttemptAt" = now() where id = $1`, [scheduledId]);
  const scheduledClaim = (await claim("interactive")).find(c => c.intentRef === scheduledId);
  assert.ok(scheduledClaim, tag("claimed once due"));
  // M-1: once the snapshot was handed out, a tenant release is refused (lease kept).
  const handed = await claims.fetchCommPayload({ contractVersion: 1, claimId: scheduledClaim!.claimId, generation: scheduledClaim!.generation }, { settings });
  assert.ok(handed.ok, tag("tenant payload handed out"));
  assert.ok((await outbox(scheduledId)).payloadHandedOutAt, tag("payloadHandedOutAt set"));
  const refusedRelease = await claims.releaseCommClaim({ contractVersion: 1, claimId: scheduledClaim!.claimId, generation: scheduledClaim!.generation, reason: "RATE_LIMITED" }, { settings });
  assert.deepEqual([refusedRelease.ok, refusedRelease.ok ? null : refusedRelease.code], [false, "PAYLOAD_CONSUMED"], tag("release after payload refused"));
  assert.equal((await outbox(scheduledId)).status, "SENDING", tag("lease kept"));
  // M-2: the attempt ends UNKNOWN, the message expires UNKNOWN (credits HELD), then a DELIVERY event proves acceptance: captured.
  const lateAttempt = await attempt(scheduledClaim!);
  await result(lateAttempt, "UNKNOWN_ACCEPTANCE", null);
  const lateReport = await outcomes.reportCommOutcome({ contractVersion: 1, claimId: scheduledClaim!.claimId, generation: scheduledClaim!.generation, attemptId: lateAttempt, outcome: "UNKNOWN_ACCEPTANCE" }, { settings });
  assert.ok(lateReport.ok && lateReport.value.status === "UNKNOWN_ACCEPTANCE");
  await db.query(`update "CommunicationOutbox" set "notBefore" = now() - interval '2 hours', "expiresAt" = now() - interval '1 minute' where id = $1`, [scheduledId]);
  await jobs.expireCommIntents({ settings });
  const expiredUnknown = await outbox(scheduledId);
  assert.deepEqual([expiredUnknown.status, expiredUnknown.error, expiredUnknown.needsManualDecision], ["EXPIRED", "UNKNOWN_ACCEPTANCE_EXPIRED", true]);
  assert.equal((await reservation(A, scheduledId)).state, "HELD");
  await inbox({ providerMessageId: `0109019a-late-${suffix}`, set: scheduledClaim!.configurationSet, type: "DELIVERY", recipient: "later@example.org", tags: { crm_scope: "T", crm_intent: scheduledId, crm_attempt: lateAttempt } });
  await project();
  const lateRow = await outbox(scheduledId);
  assert.deepEqual([lateRow.status, lateRow.needsManualDecision], ["EXPIRED", false], tag("late evidence recorded, never reopened"));
  assert.deepEqual(await reservation(A, scheduledId), { state: "CAPTURED", captured: 1, released: 0 }, tag("held credits resolved as accepted"));
  ok(tag("review fixes: recipient bound to its record (I-2), Do not Email across every lead with the address (I-2), per-entry-point key namespaces (M-4), notBefore waits and counts the expiry (I-3), tenant release refused after the payload (M-1), late acceptance of an expired UNKNOWN message captures its held credits (M-2)"));

  // ---- 5. The happy path through the real communications service, two workspaces at once ----
  await db.query(`update "CommunicationOutbox" set status = 'CANCELLED' where dispatcher = 'COMM_SERVICE' and status = 'QUEUED' and "tenantId" = any($1)`, [[A.tenantId, B.tenantId, C.tenantId]]);
  const happyA = await send(A, marketing(STAFF_A));
  const happyB = await send(B, marketing(STAFF_A));
  const idA = happyA.messages[0].messageRef;
  const idB = happyB.messages[0].messageRef;
  const snapRow = (await db.query(`select state, "contentEncryption", "storageKey" from "CommunicationSentSnapshot" where "tenantId" = $1 and "messageRef" = $2`, [A.tenantId, idA])).rows[0];
  assert.deepEqual([snapRow.state, snapRow.contentEncryption], ["STORED", "G5_V2"]);
  const onDisk = readFileSync(join(storageRoot(), snapRow.storageKey)).toString("utf8");
  assert.match(onDisk, /^v2:wpja:/, tag("sealed snapshot on disk"));
  assert.ok(!onDisk.includes("Admissions") && !onDisk.includes(STAFF_A), tag("no plaintext in the stored object"));
  assert.equal((await reservation(A, idA)).state, "RESERVED");
  const rowA = await outbox(idA);
  assert.deepEqual([rowA.dispatcher, rowA.entryPoint, rowA.actorKind, rowA.consentPurposeKey, rowA.consentBasis, rowA.status], ["COMM_SERVICE", "INDIVIDUAL", "USER", "newsletter", "OPT_OUT_BASIS", "QUEUED"]);
  ok(tag("intent 202: COMM_SERVICE row with the 0188 links, sealed snapshot stored, credits reserved"));

  const sentBefore = stand.sent.length;
  const service = await startCommService(stand.endpoint, rUrl, svcUrl, cleanups);
  try {
    for (let i = 0; i < 400; i++) {
      const rows = (await db.query(`select status from "CommunicationOutbox" where id = any($1)`, [[idA, idB]])).rows;
      if (rows.length === 2 && rows.every(r => r.status === "SENT")) break;
      await new Promise(done => setTimeout(done, 50));
    }
    const finalA = await outbox(idA);
    const finalB = await outbox(idB);
    assert.equal(finalA.status, "SENT", tag(`A sent (service log: ${service.lines.filter(l => /warn|error/.test(l)).slice(-5).join(" | ")})`));
    assert.equal(finalB.status, "SENT", tag("B sent"));
    const sends = stand.sent.slice(sentBefore);
    assert.equal(sends.length, 2, tag("exactly one SendEmail per message"));
    const byIntent = (id: string) => sends.find(s => s.body.EmailTags.some((t: { Name: string; Value: string }) => t.Name === "crm_intent" && t.Value === id))!;
    const sA = byIntent(idA);
    const sB = byIntent(idB);
    assert.equal(sA.body.ConfigurationSetName, `unnatify-prod-tenant-${A.opaqueId}-mkt`);
    assert.equal(sA.body.TenantName, `unnatify-prod-tenant-${A.opaqueId}`);
    assert.equal(sA.body.FromEmailAddress, `Acme News <${A.senderAddress}>`);
    assert.equal(sB.body.ConfigurationSetName, `unnatify-prod-tenant-${B.opaqueId}-mkt`);
    assert.equal(sB.body.TenantName, `unnatify-prod-tenant-${B.opaqueId}`);
    assert.ok(sB.body.FromEmailAddress.endsWith(`<${B.senderAddress}>`), tag("B sent from B's own verified domain"));
    const headersA = sA.body.Content.Simple.Headers as Array<{ Name: string; Value: string }>;
    assert.equal(headersA.find(h => h.Name === "List-Unsubscribe-Post")?.Value, "List-Unsubscribe=One-Click");
    assert.match(headersA.find(h => h.Name === "List-Unsubscribe")!.Value, /^<https:\/\/crm\.example\.test\/api\/public\/comm\/unsubscribe\/pt1\./);
    assert.ok(sA.body.Content.Simple.Body.Text.Data.includes("https://crm.example.test/preferences/pt1."), tag("visible preference link (footer)"));
    assert.ok(!JSON.stringify(sA.body).includes(B.tenantId) && !JSON.stringify(sA.body).includes(A.tenantId), tag("no CRM tenant id in the SES request"));
    const attemptsA = (await db.query(`select a.scope, a."tenantId", a."dbRole", r.outcome, r."providerMessageId" from comm.attempt a join comm.attempt_result r on r."attemptId" = a.id where a."outboxId" = $1`, [idA])).rows;
    assert.equal(attemptsA.length, 1);
    assert.deepEqual([attemptsA[0].scope, attemptsA[0].tenantId, attemptsA[0].dbRole, attemptsA[0].outcome], ["TENANT", A.tenantId, names.svc, "ACCEPTED"]);
    assert.equal(finalA.providerMessageId, sA.messageId);
    assert.deepEqual(await reservation(A, idA), { state: "CAPTURED", captured: 1, released: 0 });
    assert.deepEqual(await reservation(B, idB), { state: "CAPTURED", captured: 1, released: 0 });
    ok(tag("service: claim -> eligibility -> payload (snapshot) -> TENANT attempt as the service login through the 0183 fence -> stand-in SendEmail with each workspace's own set, TenantName, From domain and the List-Unsubscribe pair -> result -> outcome SENT -> credits captured; two workspaces, each with only its own binding"));
  } finally {
    const drained = await service.running.shutdown.shutdown("test");
    assert.equal(drained.abandoned, 0);
    service.cleanup();
  }

  // DELIVERY event projected; then a hard bounce suppresses the address in A only.
  const providerA = (await outbox(idA)).providerMessageId as string;
  const attemptA = (await db.query(`select id from comm.attempt where "outboxId" = $1`, [idA])).rows[0].id as string;
  const setA = `unnatify-prod-tenant-${A.opaqueId}-mkt`;
  await inbox({ providerMessageId: providerA, set: setA, type: "DELIVERY", recipient: STAFF_A, tags: { crm_scope: "T", crm_intent: idA, crm_attempt: attemptA } });
  await project();
  assert.equal((await outbox(idA)).deliveryState, "DELIVERED", tag("DELIVERY projected onto the outbox row"));
  // Another workspace's set on A's message: quarantined, never applied.
  const foreign = await inbox({ providerMessageId: providerA, set: `unnatify-prod-tenant-${B.opaqueId}-mkt`, type: "COMPLAINT", recipient: STAFF_A, tags: { crm_scope: "T", crm_intent: idA, crm_attempt: attemptA } });
  await project();
  const foreignRow = (await db.query(`select status, "lastErrorCode" from "CommunicationEventProjection" where "inboxId" = $1`, [foreign])).rows[0];
  assert.deepEqual([foreignRow.status, foreignRow.lastErrorCode], ["QUARANTINED", "PROVIDER_CONTEXT_MISMATCH"]);
  await inbox({ providerMessageId: providerA, set: setA, type: "BOUNCE", bounce: "PERMANENT", recipient: STAFF_A, tags: { crm_scope: "T", crm_intent: idA, crm_attempt: attemptA } });
  await project();
  const hash = suppression.normalizeRecipientForHash(STAFF_A)!.hash;
  const suppressed = (await db.query(`select "tenantId", reason, source from "CommunicationSuppressionEntry" where "addressHash" = $1 and "revokedAt" is null and "tenantId" = any($2) order by 1`, [hash, [A.tenantId, B.tenantId]])).rows;
  assert.deepEqual(suppressed, [{ tenantId: A.tenantId, reason: "HARD_BOUNCE", source: "PROVIDER_EVENT" }], tag("tenant suppression in A only"));
  assert.equal(await codeOf(send(A, marketing(STAFF_A))), "SUPPRESSED");
  assert.notEqual(await codeOf(send(B, business(STAFF_A))), "SUPPRESSED", tag("B is unaffected by A's suppression"));
  ok(tag("events: DELIVERY projected; another workspace's set quarantined (PROVIDER_CONTEXT_MISMATCH); a hard bounce adds a WP-H tenant suppression in that workspace only and blocks the next intent there"));

  // Restricted-login isolation of the new rows.
  const rt = new Client({ connectionString: urlFor(names.rt, pw.rt) });
  await rt.connect();
  try {
    await rt.query("begin");
    await rt.query("select set_config('app.tenant_id', $1, true)", [B.tenantId]);
    const visible = (await rt.query(`select count(*)::int as n from "CommunicationOutbox" where id = $1`, [idA])).rows[0].n;
    const reservations = (await rt.query(`select count(*)::int as n from "CommunicationCreditReservation" where "tenantId" = $1`, [A.tenantId])).rows[0].n;
    await rt.query("rollback");
    assert.deepEqual([visible, reservations], [0, 0], tag("B's runtime context sees none of A's messages or reservations"));
  } finally {
    await rt.end();
  }
  ok(tag("two-tenant isolation through the non-bypass runtime login"));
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
  // The real CRM operations behind the real signed client (signatures verified, strict request schemas).
  const crmFetch = (async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    const text = String(init?.body ?? "");
    const verified = await contracts.verifyCommRequest(new Headers(init?.headers).get("x-comm-signature"), { method: "POST", path: url.pathname, body: text }, { current: key }, async () => true, Math.floor(Date.now() / 1000));
    if (!verified.ok) return new Response("{}", { status: 404 });
    const op = url.pathname.replace("/api/internal/communications/", "");
    const body = JSON.parse(text);
    const reply = (result: { ok: true; value: unknown } | { ok: false; code: string; httpStatus: number }) =>
      result.ok ? new Response(JSON.stringify(result.value), { status: 200, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify({ error: result.code }), { status: result.httpStatus });
    if (op === "ping") return new Response(JSON.stringify({ ok: true, version: "wpj", contractVersion: 1, serverTime: new Date().toISOString() }), { status: 200 });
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
    COMM_QUEUE_PREFIX: `wpj${hex}`, COMM_LIMITS_KEY_PREFIX: `wpj${hex}`,
    ...fixtures.sesEnv({ COMM_SES_ENDPOINT: endpoint, COMM_SES_SEND_MODE: "allowlist", COMM_SES_TEST_RECIPIENTS: [STAFF_A, STAFF_B, STAFF_C].join(","), COMM_SES_EXPECTED_ACCOUNT_ID: TEST_ACCOUNT }),
  } as Record<string, string>, { uid: 10010 });
  const { log, lines } = helpers.silentLog();
  const running = await startService({ ...config, port: 0 }, { log, heartbeatFile: null, host: "127.0.0.1", crmFetch, dispatch: { runtimeOptions: { idleMs: { campaign: 50, interactive: 50, transactional: 50 } }, heartbeatIntervalMs: 500 } });
  assert.ok(running.dispatch, "dispatcher started");
  assert.ok(running.tenantSes, "tenant adapter built (COMM_TENANT_SEND_ENABLED + usable tenant credential)");
  return { running, lines, cleanup: secrets.cleanup };
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
