// Communications P2 WP-M: the basic email reports, the Email setup checklist and the Super Admin email
// health on a DISPOSABLE PostgreSQL 16 cluster (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser, port
// 55760-55769; never the dev database, never production). Nothing is sent and nothing calls AWS: the
// rows are synthetic and written with SQL (and the real WP-I ledger functions for credits).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:55761/postgres PSQL_PATH=.../psql \
//   WPM_STORAGE_ROOT=<scratch>/wpm-files npx tsx scripts/comm-wpm-reports-native-check.ts
//
// 1. The migration chain (through WPM_MIGRATIONS_THROUGH, default 0198) is bootstrapped by a superuser app
//    login (BASE_SCHEMA_SQL_PATH + db-migrate-local.js, URLs explicit and asserted) and hardened with
//    deploy/vps/sql/harden-db-roles.sql: HARDENED. WP-M adds no migration: an --upgrade run as the
//    NON-superuser owner applies nothing and the database stays HARDENED.
// 2. Synthetic data for two workspaces (A fully set up, B bare) with known answers.
// 3. In BOTH ENFORCE_TENANT_RLS modes (false: owner pool; true: a generated restricted runtime login):
//    every report aggregate equals the hand-computed value, workspace B never sees A's rows (and a forged
//    tenant parameter is ignored), the access rules hold, the checklist states are right for A and B.
// 4. The Super Admin health read (owner pool): not readable before the comm reader grant, then the
//    heartbeat (FRESH), queues, SES quota headroom, quarantine and stuck counts.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { seedSendableTenant, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const THROUGH = process.env.WPM_MIGRATIONS_THROUGH || "0198_tenant_branding_domains.sql";
const SKIP = new Set((process.env.WPM_SKIP_MIGRATIONS ?? "").split(",").map(s => s.trim()).filter(Boolean));
const hex = randomBytes(4).toString("hex");
const P = `wpm_${hex}`;
const APP_URL = "https://crm.example.test";
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55760 && port <= 55769)) throw new Error("Only the disposable WP-M cluster ports 55760-55769.");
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
const trees: string[] = [];

function storageRoot() {
  const root = process.env.WPM_STORAGE_ROOT;
  if (!root) throw new Error("Set WPM_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}
function buildTree() {
  const dir = mkdtempSync(join(storageRoot(), "..", "wpm-tree-"));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || SKIP.has(file) || file > THROUGH) continue;
    copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}
function assertTarget(url: string) {
  const parsed = new URL(url);
  const admin = adminBaseUrl();
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname), "target must be loopback");
  assert.equal(parsed.port, admin.port, "target must be the disposable cluster's port");
  assert.equal(parsed.pathname, `/${names.db}`, "target must be the generated database");
}
function migrate(cwd: string, appPassword: string, direct: string, upgrade: boolean) {
  const databaseUrl = urlFor(names.app, appPassword, names.db);
  assertTarget(databaseUrl);
  assertTarget(direct);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), check20: lines.find(line => line.includes("owner keeps SELECT and UPDATE")) ?? null };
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
async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

// ---------------------------------------------------------------------------------------------
// 2. Synthetic data
// ---------------------------------------------------------------------------------------------
type Seed = { A: SendableTenant; B: string; bAdmin: string; aMember: string; aOwnMember: string };
const id = () => randomBytes(12).toString("hex");

async function seed(db: Client): Promise<Seed> {
  const A = await seedSendableTenant(db, { tenantId: `wpma_${hex}`, domain: `alpha-${hex}.example` });
  await db.query(`insert into "CommunicationDomainSettings" ("tenantId", enabled, "domainLimit") values ($1, true, 3)`, [A.tenantId]);
  await db.query(`insert into "CommunicationPreferenceSettings" ("tenantId", "postalAddress") values ($1, '12 Market Road, Pune 411001')`, [A.tenantId]);
  const B = `wpmb_${hex}`;
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Workspace B', now())`, [B]);
  const bRole = `role_${B}`, bAdmin = `admin_${B}`;
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now())`, [bRole, B]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'B Admin', 'not-a-login', $4, now())`, [bAdmin, B, `admin@${B}.invalid`, bRole]);
  const memberRole = `member_${A.tenantId}`, ownRole = `own_${A.tenantId}`;
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $3, 'All records', '{"recordAccess":"ALL","modules":{"reports":"read"}}', now()), ($2, $3, 'Own records', '{"recordAccess":"OWN","modules":{"reports":"read"}}', now())`, [memberRole, ownRole, A.tenantId]);
  const aMember = `member_${hex}`, aOwnMember = `own_${hex}`;
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $3, $4, 'All', 'x', $5, now()), ($2, $3, $6, 'Own', 'x', $7, now())`,
    [aMember, aOwnMember, A.tenantId, `all@${hex}.invalid`, memberRole, `own@${hex}.invalid`, ownRole]);

  const outbox = async (tenantId: string, row: { id: string; dispatcher: "LEGACY" | "COMM_SERVICE"; status: string; at: string; category?: string | null; channel?: string; recipient?: string; error?: string | null; deliveryState?: string | null; manual?: boolean; withSender?: boolean }) => {
    const comm = row.dispatcher === "COMM_SERVICE";
    await db.query(
      `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, status, dispatcher, category, "senderIdentityId", "sendingDomainId", error,
         "createdAt", "updatedAt", "nextAttemptAt", "acceptedAt", "sentAt", "deliveryState", "needsManualDecision")
       values ($1, $2, $3, $4, 'synthetic', $5, $6, $7, $8, $9, $10, now() - $11::interval, now() - $11::interval, now() - $11::interval,
         case when $5 = 'SENT' and $6 = 'COMM_SERVICE' then now() - $11::interval end, case when $5 = 'SENT' then now() - $11::interval end, $12, $13)`,
      [row.id, tenantId, row.channel ?? "EMAIL", row.recipient ?? "person@customer.example", row.status, row.dispatcher, row.category ?? null,
        comm || row.withSender ? A.senderId : null, comm ? A.domainId : null, row.error ?? null, row.at, row.deliveryState ?? (comm ? "NONE" : null), row.manual ?? false]);
  };
  const event = (tenantId: string, outboxId: string, eventType: string, bounceType: string | null = null, isSimulator = false) => db.query(
    `insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "bounceType", "occurredAt", "inboxId", "isSimulator") values ($1, $2, $3, 'PROVIDER', $4, $5, now() - interval '20 hours', $6, $7)`,
    [id(), tenantId, outboxId, eventType, bounceType, id(), isSimulator]);
  const t = A.tenantId;
  const d1 = "1 day", d2 = "2 days";
  // Unnatify email (COMM_SERVICE): six accepted in the cohort.
  await outbox(t, { id: `m1_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "TRANSACTIONAL", deliveryState: "DELIVERED" });
  await outbox(t, { id: `m2_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "TRANSACTIONAL", deliveryState: "DELIVERED" });
  await outbox(t, { id: `m3_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "MARKETING", deliveryState: "COMPLAINED" });
  await outbox(t, { id: `m4_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "MARKETING", deliveryState: "BOUNCED" });
  await outbox(t, { id: `m5_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "MARKETING", deliveryState: "BOUNCED" });
  await outbox(t, { id: `m6_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "MARKETING", deliveryState: "NONE" });
  await event(t, `m1_${hex}`, "DELIVERY");
  await event(t, `m2_${hex}`, "DELIVERY");
  await event(t, `m3_${hex}`, "DELIVERY");
  await event(t, `m3_${hex}`, "COMPLAINT");
  await event(t, `m4_${hex}`, "BOUNCE", "PERMANENT");
  await event(t, `m5_${hex}`, "BOUNCE", "TRANSIENT");
  await event(t, `m6_${hex}`, "DELIVERY", null, true); // a simulator event never counts
  await outbox(t, { id: `m7_${hex}`, dispatcher: "COMM_SERVICE", status: "UNKNOWN_ACCEPTANCE", at: d2, category: "MARKETING", manual: true });
  await outbox(t, { id: `m8_${hex}`, dispatcher: "COMM_SERVICE", status: "FAILED", at: d2, category: "MARKETING", error: "SES_MESSAGE_REJECTED" });
  await outbox(t, { id: `m9_${hex}`, dispatcher: "COMM_SERVICE", status: "SUPPRESSED", at: d2, category: "MARKETING", error: "DO_NOT_EMAIL" });
  await outbox(t, { id: `m10_${hex}`, dispatcher: "COMM_SERVICE", status: "QUEUED", at: d1, category: "BUSINESS_COMMUNICATION" });
  await outbox(t, { id: `m11_${hex}`, dispatcher: "COMM_SERVICE", status: "SENT", at: d1, category: "MARKETING", recipient: "success@simulator.amazonses.com" }); // excluded
  // Own connector (LEGACY).
  await outbox(t, { id: `l1_${hex}`, dispatcher: "LEGACY", status: "SENT", at: d1 });
  await outbox(t, { id: `l2_${hex}`, dispatcher: "LEGACY", status: "FAILED", at: d2, error: "550 mailbox bob@customer.example unknown" }); // free text -> UNCLASSIFIED
  await outbox(t, { id: `l3_${hex}`, dispatcher: "LEGACY", status: "CANCELLED", at: d2 });
  await outbox(t, { id: `l4_${hex}`, dispatcher: "LEGACY", status: "SENT", at: d1, channel: "WHATSAPP", recipient: "+919800000000" }); // not email
  await outbox(t, { id: `l5_${hex}`, dispatcher: "LEGACY", status: "SENT", at: "40 days" }); // outside the window
  // Workspace B: four legacy emails.
  for (let i = 1; i <= 4; i += 1) await outbox(B, { id: `b${i}_${hex}`, dispatcher: "LEGACY", status: "SENT", at: d1 });

  // Suppressions (A) and an older legacy list.
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", reason, source) values ($1, $2, 'EMAIL', $3, 'HARD_BOUNCE', 'PROVIDER_EVENT'), ($4, $2, 'EMAIL', $5, 'UNSUBSCRIBE', 'ONE_CLICK')`,
    [id(), t, randomBytes(32).toString("hex"), id(), randomBytes(32).toString("hex")]);
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", reason, source, "revokedAt", "revokedBy", "revokeReason") values ($1, $2, 'EMAIL', $3, 'COMPLAINT', 'PROVIDER_EVENT', now(), $4, 'Confirmed by the person')`,
    [id(), t, randomBytes(32).toString("hex"), A.adminUserId]);
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", reason, source) values ($1, $2, 'EMAIL', $3, 'MANUAL', 'ADMIN')`, [id(), B, randomBytes(32).toString("hex")]);
  await db.query(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason) values ($1, $3, 'EMAIL', 'old1@customer.example', 'bounce'), ($2, $3, 'EMAIL', 'old2@customer.example', null)`, [id(), id(), t]);

  // Leads and Do not Email (A: 2 visible flagged, 1 deleted flagged, 2 not flagged; B: 2 flagged).
  for (const tenantId of [t, B]) {
    const objectId = randomUUID();
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const leads = tenantId === t ? [[true, false], [true, false], [true, true], [false, false], [false, false]] : [[true, false], [true, false]];
    for (const [flag, deleted] of leads) {
      await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, "doNotEmail", "deletedAt", "updatedAt") values ($1, $2, $3, 'Synthetic lead', $4, case when $5 then now() end, now())`, [id(), tenantId, objectId, flag, deleted]);
    }
  }
  const lead = (await db.query(`select id from "Lead" where "tenantId" = $1 limit 1`, [t])).rows[0].id;
  await db.query(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind") values ($1, $3, $4, 'doNotEmail', false, true, 'UNSUBSCRIBE', 'RECIPIENT'), ($2, $3, $4, 'doNotEmail', false, true, 'UNSUBSCRIBE', 'RECIPIENT')`, [id(), id(), t, lead]);
  await db.query(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind", "actorUserId") values ($1, $2, $3, 'doNotEmail', true, false, 'USER', 'USER', $4)`, [id(), t, lead, A.adminUserId]);
  return { A, B, bAdmin, aMember, aOwnMember };
}

// ---------------------------------------------------------------------------------------------
// 3. Reports and checklist in one ENFORCE_TENANT_RLS mode
// ---------------------------------------------------------------------------------------------
async function modeChecks(db: Client, s: Seed, mode: "false" | "true", dayKeys: { d1: string; d2: string; today: string; from: string }) {
  process.env.ENFORCE_TENANT_RLS = mode;
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const reports = await import("../src/lib/server/comm-email-reports");
  const setup = await import("../src/lib/server/comm-email-setup");
  const t = s.A.tenantId;
  const adminA = { id: s.A.adminUserId, tenantId: t, roleId: s.A.adminRoleId, isTenantAdmin: true };
  const adminB = { id: s.bAdmin, tenantId: s.B, roleId: `role_${s.B}`, isTenantAdmin: true };
  const memberA = { id: s.aMember, tenantId: t, roleId: `member_${t}`, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { reports: "read" } } } };
  const ownA = { id: s.aOwnMember, tenantId: t, roleId: `own_${t}`, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { reports: "read" } } } };
  const window = new URLSearchParams({ from: dayKeys.from, to: dayKeys.today });
  const withParams = (extra: Record<string, string>) => new URLSearchParams({ from: dayKeys.from, to: dayKeys.today, ...extra });
  const byKey = (rows: Array<Record<string, unknown>>) => Object.fromEntries(rows.map(row => [String(row.key), row]));

  // email_messages by status
  const status = await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "status", tenantId: s.B }));
  const total = status.rows[0];
  assert.deepEqual({ total: total.total, queued: total.queued, accepted: total.accepted, unknownAcceptance: total.unknownAcceptance, failed: total.failed, blocked: total.blocked, expired: total.expired, needsManualDecision: total.needsManualDecision },
    { total: 13, queued: 1, accepted: 7, unknownAcceptance: 1, failed: 2, blocked: 2, expired: 0, needsManualDecision: 1 }, tag("message totals"));
  const st = byKey(status.rows);
  assert.deepEqual([st.SENT?.total, st.QUEUED?.total, st.UNKNOWN_ACCEPTANCE?.total, st.FAILED?.total, st.SUPPRESSED?.total, st.CANCELLED?.total], [7, 1, 1, 2, 1, 1], tag("by status"));
  assert.equal(status.rows.slice(1).reduce((sum, row) => sum + Number(row.total), 0), 13, tag("groups add up to the total"));
  ok(tag("email_messages: 13 emails (simulator, WhatsApp and out-of-window rows excluded), buckets reconcile, by status exact; forged tenant parameter ignored"));

  const category = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "category" }))).rows);
  assert.deepEqual([category.TRANSACTIONAL?.total, category.MARKETING?.total, category.BUSINESS_COMMUNICATION?.total, category.UNCLASSIFIED?.total], [2, 7, 1, 3], tag("by category"));
  const route = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "route" }))).rows);
  assert.deepEqual([route.COMM_SERVICE?.total, route.LEGACY?.total, route.COMM_SERVICE?.label], [10, 3, "Unnatify email"], tag("by route"));
  const sender = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "sender" }))).rows);
  assert.deepEqual([sender[s.A.senderId]?.total, sender[""]?.total, sender[s.A.senderId]?.label], [10, 3, `Acme News <${s.A.senderAddress}>`], tag("by sender"));
  const domain = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "domain" }))).rows);
  assert.deepEqual([domain[s.A.domainId]?.total, domain[s.A.domainId]?.label, domain.LEGACY?.total], [10, s.A.domain, 3], tag("by domain"));
  const reason = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "reason" }))).rows);
  assert.deepEqual([reason.UNCLASSIFIED?.total, reason.SES_MESSAGE_REJECTED?.total, reason.DO_NOT_EMAIL?.total, reason.NONE?.total], [1, 1, 1, 10], tag("by reason"));
  assert.ok(!JSON.stringify(reason).includes("bob@customer.example"), tag("legacy free-text error never output"));
  const day = byKey((await reports.getEmailReportForTenant(adminA, "email_messages", withParams({ groupBy: "day" }))).rows);
  assert.equal(day[dayKeys.d1]?.total, 8, tag("day d1"));
  assert.equal(day[dayKeys.d2]?.total, 5, tag("day d2"));
  assert.equal(day[dayKeys.today]?.total, 0, tag("today zero-filled"));
  ok(tag("email_messages by category, route, sender, domain, reason (stable codes only) and day (zero-filled) exact"));

  // email_delivery
  const delivery = await reports.getEmailReportForTenant(adminA, "email_delivery", window);
  assert.deepEqual(
    { ...Object.fromEntries(["accepted", "delivered", "pending", "hardBounced", "softBounced", "complained", "rejected", "legacySent", "deliveryRatePct", "bounceRatePct", "complaintRatePct", "legacyDeliveryRatePct"].map(k => [k, delivery.rows[0][k]])) },
    { accepted: 6, delivered: 3, pending: 1, hardBounced: 1, softBounced: 1, complained: 1, rejected: 0, legacySent: 1, deliveryRatePct: 50, bounceRatePct: 16.67, complaintRatePct: 16.67, legacyDeliveryRatePct: "N/A" },
    tag("delivery totals"));
  assert.ok(delivery.freshness.latestProviderEventAt, tag("latest provider event shown"));
  const deliveryByDay = byKey(delivery.rows);
  assert.equal(deliveryByDay[dayKeys.today]?.deliveryRatePct, null, tag("no accepted email that day: no data, not zero"));
  ok(tag("email_delivery: accepted 6, delivered 3 (simulator event ignored), hard 1, soft 1, complaint 1, pending 1; 50 % / 16.67 % / 16.67 %; legacy rate N/A; empty day null"));

  // email_credits
  const credits = await reports.getEmailReportForTenant(adminA, "email_credits", window);
  assert.deepEqual([credits.rows[0].reserved, credits.rows[0].used, credits.rows[0].released], [3, 2, 1], tag("credits reserved/used/released"));
  const available = credits.summary?.find(item => item.label === "Available now")?.value;
  assert.equal(available, 998, tag("available now = included 1000 - 2 used"));
  ok(tag("email_credits: reserved 3, used 2, released 1 in the period; 998 available now"));

  // email_suppressions
  const suppression = byKey((await reports.getEmailReportForTenant(adminA, "email_suppressions", window)).rows);
  assert.deepEqual([suppression["SUPPRESSION:HARD_BOUNCE"]?.active, suppression["SUPPRESSION:COMPLAINT"]?.active, suppression["SUPPRESSION:COMPLAINT"]?.removedInPeriod, suppression["SUPPRESSION:UNSUBSCRIBE"]?.addedInPeriod, suppression["SUPPRESSION:MANUAL"]?.active],
    [1, 0, 1, 1, 0], tag("suppression list (B's manual entry not counted)"));
  assert.deepEqual([suppression["LEGACY_SUPPRESSION:EMAIL"]?.active, suppression["LEGACY_SUPPRESSION:EMAIL"]?.removedInPeriod], [2, "N/A"], tag("older list"));
  assert.deepEqual([suppression["DO_NOT_EMAIL:LEADS"]?.active, suppression["DO_NOT_EMAIL:LEADS"]?.addedInPeriod, suppression["DO_NOT_EMAIL:LEADS"]?.removedInPeriod], [2, 2, 1], tag("Do not Email"));
  ok(tag("email_suppressions: by reason, older list (removals N/A), Do not Email 2 leads (deleted lead excluded), +2/-1 in the period"));

  // Isolation and access
  const bStatus = await reports.getEmailReportForTenant(adminB, "email_messages", withParams({ groupBy: "status", tenantId: t }));
  assert.equal(bStatus.rows[0].total, 4, tag("B sees only its 4 emails"));
  const bSuppression = byKey((await reports.getEmailReportForTenant(adminB, "email_suppressions", window)).rows);
  assert.deepEqual([bSuppression["SUPPRESSION:MANUAL"]?.active, bSuppression["SUPPRESSION:HARD_BOUNCE"]?.active, bSuppression["DO_NOT_EMAIL:LEADS"]?.active], [1, 0, 2], tag("B's own suppressions and leads"));
  const bCredits = await reports.getEmailReportForTenant(adminB, "email_credits", window);
  assert.deepEqual(bCredits.rows, [], tag("B has no credit account: no rows"));
  assert.equal((await reports.getEmailReportForTenant(memberA, "email_messages", window)).rows[0].total, 13, tag("all-records member reads messages"));
  await assert.rejects(reports.getEmailReportForTenant(memberA, "email_credits", window), /FORBIDDEN/, tag("all-records member can't read credits"));
  await assert.rejects(reports.getEmailReportForTenant(ownA, "email_messages", window), /FORBIDDEN/, tag("own-records member can't read workspace aggregates"));
  ok(tag("isolation: B sees only B (4 emails, its own suppressions/leads, no credits); all-records member reads messages but not credits; own-records member refused"));

  // Checklist
  const a = await setup.getEmailSetupForTenant(adminA);
  const status_ = (view: typeof a, key: string) => view.items.find(item => item.key === key)?.status;
  assert.deepEqual(a.items.map(item => [item.key, item.status]), [
    ["features", "DONE"], ["domain", "DONE"], ["configurationSets", "DONE"], ["sender", "DONE"], ["replyTo", "INFO"], ["postalAddress", "DONE"], ["credits", "DONE"], ["reputation", "DONE"], ["routing", "INFO"],
  ], tag("A checklist"));
  assert.equal(a.readyToSend, true);
  assert.equal(a.routingReadiness.ready, true, tag("WP-N readiness agrees"));
  const b = await setup.getEmailSetupForTenant(adminB);
  assert.equal(b.readyToSend, false);
  assert.deepEqual([status_(b, "features"), status_(b, "domain"), status_(b, "sender"), status_(b, "postalAddress"), status_(b, "credits")], ["ACTION", "ACTION", "ACTION", "ACTION", "ACTION"], tag("B checklist"));
  assert.equal(b.items.find(item => item.key === "domain")?.fixedBy, "PLATFORM", tag("B: Email domains off -> Unnatify"));
  assert.equal(b.items.find(item => item.key === "postalAddress")?.fixedBy, "CLIENT_ADMIN");
  assert.deepEqual(b.routingReadiness.blockers.slice(0, 3), ["FEATURE_DISABLED_EMAIL", "FEATURE_DISABLED_WORKFLOW", "DOMAIN_UNVERIFIED"]);
  // Reputation and Reply-To states read live.
  await db.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey", state, "observedState") values ($1, 'TENANT', 'TENANT', 'WARNED', 'WARNED')`, [t]);
  await db.query(`update "SenderIdentity" set "replyToAddress" = $2 where id = $1`, [s.A.senderId, "replies@outside-mailbox.example"]);
  const warned = await setup.getEmailSetupForTenant(adminA);
  assert.deepEqual([status_(warned, "reputation"), status_(warned, "replyTo"), status_(warned, "sender")], ["ACTION", "ACTION", "ACTION"], tag("warned + unconfirmed Reply-To (sender then unusable)"));
  await db.query(`delete from "CommunicationSendingState" where "tenantId" = $1`, [t]);
  await db.query(`update "SenderIdentity" set "replyToAddress" = null where id = $1`, [s.A.senderId]);
  await assert.rejects(setup.getEmailSetupForTenant({ ...memberA }), /FORBIDDEN/);
  ok(tag("checklist: A all done and ready (agrees with WP-N readiness); B needs features (Unnatify), domain, sender, postal address (client), credits; reputation and Reply-To read live; non-admin refused"));
}

// ---------------------------------------------------------------------------------------------
// 4. Super Admin health
// ---------------------------------------------------------------------------------------------
async function healthChecks(admin: Client, s: Seed) {
  const health = await import("../src/lib/server/comm-platform-health");
  const before = await health.getCommunicationsPlatformHealth();
  const appCanRead = (await admin.query(`select has_schema_privilege($1, 'comm', 'USAGE') as ok`, [names.app])).rows[0].ok;
  assert.equal(before.service.readable, appCanRead, "readable follows the comm grant");
  if (!appCanRead) {
    assert.equal(before.service.heartbeats, null, "not readable: null, not an empty list");
    assert.equal(before.queues.find(q => q.key === "eventIntake")?.count, null, "event intake not available without the grant");
  }
  await admin.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
  await admin.query(`insert into comm.service_heartbeat (worker, "queueAgesMs", version) values ('comm-sender', '{"interactive": 1500, "bulk": 0}', 'contract-1')`);
  const view = await health.getCommunicationsPlatformHealth();
  assert.equal(view.service.readable, true);
  assert.deepEqual(view.service.heartbeats?.map(b => [b.worker, b.status, b.queueAgesMs.interactive]), [["comm-sender", "FRESH", 1500]]);
  const tenantQueue = view.queues.find(q => q.key === "tenantIntents");
  assert.equal(tenantQueue?.count, 1, "one due Unnatify email queued (A's m10)");
  assert.ok((tenantQueue?.oldestAgeMs ?? 0) > 23 * 3_600_000, "its age");
  assert.ok(view.quota && view.quota.configuredDailyQuota === 50000 && view.quota.accepted24h === 0 && view.quota.headroom === 50000, "quota headroom from the WP-3K setting");
  assert.deepEqual([view.stuck.tenant?.unknownAcceptance, view.stuck.tenant?.needsManualDecision, view.stuck.tenant?.unknownAcceptanceOverAnHour], [1, 1, 1], "stuck outcomes");
  assert.equal(view.quarantine.projectionQuarantined, 0);
  assert.equal(view.quarantine.sqsDeadLetterDepth, null, "SQS DLQ depth: not visible, never zero");
  const a = view.tenants.find(row => row.tenantId === s.A.tenantId);
  assert.ok(a, "A listed");
  assert.deepEqual([a!.route, a!.domains.verified, a!.domains.total, a!.configurationSetsReady, a!.queued, a!.unknownAcceptance, a!.needsManualDecision, a!.reputation?.state], ["LEGACY", 1, 1, 2, 1, 1, 1, "NORMAL"]);
  // 22 Dec 2026: domain setup jobs count only when due. The next daily check, created 23 h ago for an hour
  // from now, isn't waiting; an overdue job and a claim whose lease ran out are, aged from then.
  const jobs = async () => (await health.getCommunicationsPlatformHealth()).queues.find(q => q.key === "provisioning")!;
  await admin.query(`delete from "CommunicationProvisioningJob"`);
  const jobId = `job_${hex}`;
  await admin.query(`insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "nextRunAt", "idempotencyKey", "createdAt") values ($1, $2, $3, 'CHECK', now() + interval '1 hour', $4, now() - interval '23 hours')`, [jobId, s.A.tenantId, s.A.domainId, `health-${hex}`]);
  assert.deepEqual([(await jobs()).count, (await jobs()).oldestAgeMs], [0, null], "a scheduled daily check isn't waiting");
  await admin.query(`update "CommunicationProvisioningJob" set "nextRunAt" = now() - interval '40 minutes' where id = $1`, [jobId]);
  const overdue = await jobs();
  assert.equal(overdue.count, 1, "an overdue job is waiting");
  assert.equal(Math.round(overdue.oldestAgeMs! / 60_000), 40, "aged from when it became due, not from its creation");
  await admin.query(`update "CommunicationProvisioningJob" set state = 'CLAIMED', "claimId" = $2, "claimGeneration" = 1, "leaseExpiresAt" = now() - interval '10 minutes' where id = $1`, [jobId, randomBytes(18).toString("hex")]);
  const abandoned = await jobs();
  assert.deepEqual([abandoned.count, Math.round(abandoned.oldestAgeMs! / 60_000)], [1, 10], "a claim whose lease ran out is waiting again");
  await admin.query(`delete from "CommunicationProvisioningJob" where id = $1`, [jobId]);
  ok("Super Admin health: domain setup jobs count only when due (scheduled daily check 0; overdue 40 min; expired lease 10 min)");
  ok(`Super Admin health: readable=${before.service.readable} before the comm reader grant${appCanRead ? "" : " (null, not zero)"}, then heartbeat FRESH with queue ages; tenant queue 1 (age > 23 h); quota headroom 50,000; stuck 1/1; SQS DLQ N/A; A's route LEGACY, 1/1 domain, 2 sets READY`);
}

async function main() {
  const root = storageRoot();
  mkdirSync(root, { recursive: true });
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

    const tree = buildTree();
    const boot = migrate(tree, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const before = hardened();
    assert.deepEqual(before.failures, []);
    assert.equal(before.last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    const upgrade = migrate(tree, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `--upgrade as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.doesNotMatch(upgrade.stdout, /^Applied /m, "WP-M adds no migration: nothing pending");
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED");
    assert.match(after.check20 ?? "", /^ok\s+owner keeps SELECT and UPDATE/, "check 20 passes");
    ok(`chain through ${THROUGH} bootstrapped (asserted URLs${SKIP.size ? `; skipped ${[...SKIP].join(", ")}` : ""}), hardened: HARDENED; --upgrade as the non-superuser owner applies nothing (WP-M has no migration); still HARDENED (check 20 ok)`);

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL;
    assertTarget(process.env.DATABASE_URL);
    Object.assign(process.env, {
      DATABASE_POOL_MAX: "8", REDIS_URL: "", FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL,
      JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), ENFORCE_TENANT_RLS: "false",
    });
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const { getPool, getRuntimePool, closePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), async db => {
        await createRuntimeLogin(db);
        const s = await seed(db);
        // Credits through the real WP-I ledger (owner path, app.tenant_id = A): 3 reserved, 2 captured, 1 released.
        const { withTransaction } = await import("../src/lib/db/transaction");
        const ledger = await import("../src/lib/server/comm-credits");
        await withTransaction({ id: "", tenantId: s.A.tenantId }, async tx => {
          for (const ref of ["wpm-ref-1", "wpm-ref-2", "wpm-ref-3"]) {
            const reserved = await ledger.reserveCredits(tx, { tenantId: s.A.tenantId, intentRef: ref, recipients: 1, category: "MARKETING" });
            assert.ok(reserved.ok, `reserve ${ref}`);
          }
          await ledger.captureCredits(tx, { tenantId: s.A.tenantId, intentRef: "wpm-ref-1", acceptedCount: 1 });
          await ledger.captureCredits(tx, { tenantId: s.A.tenantId, intentRef: "wpm-ref-2", acceptedCount: 1 });
          await ledger.releaseCredits(tx, { tenantId: s.A.tenantId, intentRef: "wpm-ref-3" });
        });
        const { getTenantTimeZone } = await import("../src/lib/server/date-format");
        const tz = await getTenantTimeZone(s.A.tenantId);
        const keys = (await db.query(`select to_char((now() - interval '1 day') at time zone $1, 'YYYY-MM-DD') as d1, to_char((now() - interval '2 days') at time zone $1, 'YYYY-MM-DD') as d2,
            to_char(now() at time zone $1, 'YYYY-MM-DD') as today, to_char((now() at time zone $1) - interval '5 days', 'YYYY-MM-DD') as "from"`, [tz])).rows[0];
        ok(`synthetic data seeded for two workspaces (time zone ${tz}); credits via the real ledger`);

        await modeChecks(db, s, "false", keys);
        process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
        assertTarget(process.env.TENANT_DATABASE_URL);
        process.env.ENFORCE_TENANT_RLS = "true";
        getRuntimePool().on("error", () => undefined);
        await modeChecks(db, s, "true", keys);
        process.env.ENFORCE_TENANT_RLS = "false";
        await healthChecks(db, s);
        const final = hardened();
        assert.equal(final.last, "HARDENED", "still HARDENED after the run");
      });
    } finally {
      await closePool().catch(() => undefined);
    }
    console.log(`PASS: WP-M reports/setup/health native check, ${step} checks, both ENFORCE_TENANT_RLS modes. Nothing sent; no AWS; no secret printed.`);
  } finally {
    for (const database of [...createdDatabases].reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
