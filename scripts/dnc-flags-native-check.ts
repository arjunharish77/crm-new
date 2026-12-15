// Owner decision 14 December 2026 (do-not-contact flags; docs/communications-p2/reports/DNC-FLAGS-REPORT.md):
// migration 0197 and the flags on every send path, on a DISPOSABLE PostgreSQL 16 cluster and a THROWAWAY
// Redis. Never the dev database, never production, no AWS: nothing is sent (no communications service runs;
// provider events are written straight into the inbox as the service would).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55731/postgres PSQL_PATH=.../psql \
//   DNC_TEST_REDIS_URL=redis://127.0.0.1:6399/0 DNC_STORAGE_ROOT=<scratch>/dnc-files \
//   npx tsx scripts/dnc-flags-native-check.ts
//
// 1. The chain below 0197 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH + db-migrate-local.js,
//    URLs explicit and asserted); today's opt-outs are written in every legacy shape; the database is hardened
//    (deploy/vps/sql/harden-db-roles.sql); 0197 is applied by db-migrate-local.js --upgrade as the NON-superuser
//    migration owner: still HARDENED including check 20; the runner skips it on a rerun; running the file again
//    changes nothing (also after a user cleared a migrated flag).
// 2. The data migration: every legacy opt-out became the matching flag (lossless), with one MIGRATION history
//    row naming its source; nothing crosses workspaces; Do not Call isn't migrated (the phone list stays).
// 3. Schema: four NOT NULL default-false columns; the append-only history (owner and app login refused),
//    explicit grants (app login SELECT/INSERT only, PUBLIC none), tenant row security through a non-bypass login.
// 4. The CRM in BOTH ENFORCE_TENANT_RLS modes (false: the hardened app login; true: the restricted runtime
//    login), fresh workspaces each time:
//    - WP-J: a send to a Do not Email lead is refused DO_NOT_EMAIL at intent (nothing written); a message
//      accepted before the flag was set is refused at claim (SUPPRESSED, credits released);
//    - a HARD BOUNCE provider event (through the real projection) sets Do not Email on two duplicate leads
//      (same normalised address); a soft bounce on another address sets nothing;
//    - the RFC 8058 one-click route sets it on every matching lead; the page's "I unsubscribed by mistake"
//      clears it (only the leads that unsubscribe set);
//    - bulk update from Manage Opportunities: the linked leads change (deduped), records of another workspace
//      are skipped and reported, a read-only field skips every record; audited;
//    - a lead created with a suppressed address starts with Do not Email;
//    - the legacy B10 path (DO_NOT_EMAIL / DO_NOT_SMS), Do not Call on the telephony compliance check, and the
//      workspace postal address WP-J reads.
// Everything generated is dropped at the end and the leftover count is printed.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import Redis from "ioredis";
import { seedSendableTenant, fixtureAdmin, type SendableTenant } from "./lib/comm-tenant-send-fixture";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0197_lead_do_not_contact_flags.sql";
const SKIP = new Set((process.env.DNC_SKIP_MIGRATIONS ?? "").split(",").map(s => s.trim()).filter(Boolean));
const hex = randomBytes(4).toString("hex");
const P = `dnc_${hex}`;
const APP_URL = "https://crm.example.test";
const ACCOUNT = "111122223333";
let step = 0;
const ok = (label: string) => console.log(`ok ${++step} ${label}`);

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser of a disposable cluster.");
  const url = new URL(source);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL.");
  const port = Number(url.port);
  if (!(port >= 55730 && port <= 55739)) throw new Error("Only the disposable DNC cluster ports 55730-55739.");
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
function redisUrl() {
  const value = process.env.DNC_TEST_REDIS_URL ?? "";
  const url = new URL(value);
  assert.equal(url.hostname, "127.0.0.1", "loopback Redis");
  assert.equal(url.port, "6399", "the throwaway Redis on 6399");
  return value;
}
function storageRoot() {
  const root = process.env.DNC_STORAGE_ROOT;
  if (!root) throw new Error("Set DNC_STORAGE_ROOT to a scratch folder.");
  return resolve(root);
}
const names = { db: `${P}_db`, other: `${P}_other`, app: `${P}_app`, owner: `${P}_owner`, boot: `${P}_boot`, admin: `${P}_admin`, runtime: `${P}_rt`, svc: `${P}_svc` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex"), svc: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
const trees: string[] = [];

function buildTree(upgrade: boolean | "all") {
  const dir = mkdtempSync(join(storageRoot(), "..", `dnc-tree-${upgrade === "all" ? "all" : upgrade ? "up" : "pre"}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || SKIP.has(file)) continue;
    if (upgrade === "all" || (upgrade ? file <= MIGRATION : file < MIGRATION)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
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
async function rejectsWith(promise: Promise<unknown>, pattern: RegExp, label: string) {
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error)), label);
}
const n = async (db: Client, sql: string, values: unknown[] = []) => Number((await db.query(sql, values)).rows[0].n);

// ---------------------------------------------------------------------------------------------
// 1-2. Today's opt-outs in every legacy shape (written before 0197 exists)
// ---------------------------------------------------------------------------------------------
const T = { a: `${P}_ta`, b: `${P}_tb` };
const L = (name: string) => `${P}_${name}`;
async function seedLegacy(db: Client) {
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Workspace A', now()), ($2, 'Workspace B', now())`, [T.a, T.b]);
  for (const tenant of [T.a, T.b]) {
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now()), ($3, $2, 'opportunity', 'Opportunity', now())`, [`obj_l_${tenant}`, tenant, `obj_o_${tenant}`]);
    await db.query(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [`type_${tenant}`, tenant, `obj_o_${tenant}`]);
    await db.query(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [`stage_${tenant}`, tenant, `type_${tenant}`]);
  }
  const lead = (tenant: string, id: string, email: string | null, phone: string | null = null) =>
    db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, "updatedAt") values ($1, $2, $3, $1, $4, $5, now())`, [id, tenant, `obj_l_${tenant}`, email, phone]);
  const opportunity = (tenant: string, id: string, leadId: string) =>
    db.query(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "updatedAt") values ($1, $2, $3, $4, $5, $6, $1, now())`, [id, tenant, `obj_o_${tenant}`, leadId, `type_${tenant}`, `stage_${tenant}`]);
  const consent = (tenant: string, entityType: string, entityId: string, channel: string, status = "OPTED_OUT") =>
    db.query(`insert into "CommunicationConsent" (id, "tenantId", "entityType", "entityId", channel, status, source, "capturedAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'MANUAL', '2026-05-01 08:00:00', '2026-05-02 09:30:00')`,
      [`lc_${randomBytes(5).toString("hex")}`, tenant, entityType, entityId, channel, status]);
  await lead(T.a, L("card"), "card@pupil.example");                 // consent card opt-out (EMAIL, LEAD)
  await lead(T.a, L("opp"), "opp.lead@pupil.example");              // consent card opt-out on its opportunity
  await opportunity(T.a, L("o_opp"), L("opp"));
  await lead(T.a, L("mp"), "mp@pupil.example");                     // old unsubscribe link (MarketingPreference)
  await lead(T.a, L("sms"), null, "+919800000101");                 // SMS opt-out (consent)
  await lead(T.a, L("wa"), null, "+919800000102");                  // WhatsApp opt-out (consent)
  await lead(T.a, L("stop"), null, "+91 98000 00103");              // STOP reply: legacy SMS suppression
  await lead(T.a, L("bounced"), "Bounced@Pupil.Example");           // WP-H hard-bounce suppression (by address)
  await lead(T.a, L("bounced2"), " bounced@pupil.example ");        // ... a duplicate with the same address
  await lead(T.a, L("unsub"), "unsub@pupil.example");               // WP-H one-click opt-out (recipient)
  await lead(T.a, L("revoked"), "lifted@pupil.example");            // suppression that was lifted: stays false
  await lead(T.a, L("call"), null, "+919800000104");                // PHONE opt-out: Do not Call NOT migrated
  await lead(T.a, L("clean"), "clean@pupil.example");
  await lead(T.b, L("b_bounced"), "bounced@pupil.example");         // same address in B: A's suppression doesn't apply
  await consent(T.a, "LEAD", L("card"), "EMAIL");
  await consent(T.a, "OPPORTUNITY", L("o_opp"), "EMAIL");
  await consent(T.a, "LEAD", L("sms"), "SMS");
  await consent(T.a, "LEAD", L("wa"), "WHATSAPP");
  await consent(T.a, "LEAD", L("call"), "PHONE");
  await consent(T.a, "LEAD", L("clean"), "EMAIL", "OPTED_IN");
  await db.query(`insert into "MarketingPreference" (id, "tenantId", "recordType", "recordId", topic, "isOptedIn", source) values ($1, $2, 'LEAD', $3, 'GENERAL', false, 'UNSUBSCRIBE_LINK')`, [`mp_${hex}`, T.a, L("mp")]);
  await db.query(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'SMS', '+919800000103', 'PROVIDER_STOP', now())`, [`ls_${hex}`, T.a]);
  // WP-H rows (0181 exists): a hard-bounce suppression, a recipient one-click opt-out, a lifted suppression.
  const recipient = async (tenant: string, address: string) => {
    const id = randomUUID();
    await db.query(`insert into "CommunicationRecipient" (id, "tenantId", channel, "addressHash", address, "addressDomain") values ($1, $2, 'EMAIL', $3, $4, $5)`,
      [id, tenant, createHash("sha256").update(address).digest("hex"), address, address.split("@")[1]]);
    return id;
  };
  const bouncedRid = await recipient(T.a, "bounced@pupil.example");
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", "recipientId", reason, source) values ($1, $2, 'EMAIL', $3, $4, 'HARD_BOUNCE', 'PROVIDER_EVENT')`,
    [randomUUID(), T.a, createHash("sha256").update("bounced@pupil.example").digest("hex"), bouncedRid]);
  const unsubRid = await recipient(T.a, "unsub@pupil.example");
  await db.query(`insert into "CommunicationConsentEvent" (id, "tenantId", "subjectKey", "recipientId", channel, "scopeKey", status, source, "actorKind", "occurredAt") values ($1, $2, $3, $4, 'EMAIL', 'category:MARKETING', 'OPTED_OUT', 'ONE_CLICK', 'RECIPIENT', now())`,
    [randomUUID(), T.a, `r:${unsubRid}`, unsubRid]);
  const liftedRid = await recipient(T.a, "lifted@pupil.example");
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", "recipientId", reason, source, "revokedAt", "revokedBy", "revokeReason") values ($1, $2, 'EMAIL', $3, $4, 'MANUAL', 'ADMIN', now(), 'admin', 'Lifted by admin')`,
    [randomUUID(), T.a, createHash("sha256").update("lifted@pupil.example").digest("hex"), liftedRid]);
}

async function migrationChecks(db: Client) {
  const flags = async (tenant: string) => Object.fromEntries((await db.query(`select id, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 order by id`, [tenant])).rows
    .map(r => [String(r.id).slice(P.length + 1), `${r.doNotEmail ? "E" : "-"}${r.doNotCall ? "C" : "-"}${r.doNotSms ? "S" : "-"}${r.doNotWhatsapp ? "W" : "-"}`]));
  assert.deepEqual(await flags(T.a), {
    bounced: "E---", bounced2: "E---", call: "----", card: "E---", clean: "----", mp: "E---", opp: "E---", revoked: "----", sms: "--S-", stop: "--S-", unsub: "E---", wa: "---W",
  }, "every legacy opt-out became its flag; Do not Call isn't migrated; a lifted suppression and a recorded opt-in stay off");
  assert.deepEqual(await flags(T.b), { b_bounced: "----" }, "workspace B: A's suppression doesn't cross over");
  const report = (await db.query(
    `select split_part("sourceRef", ':', 1) as source, flag, count(*)::int as n from "LeadContactFlagChange"
      where source = 'MIGRATION' and "actorKind" = 'MIGRATION' and "batchId" = 'migration-0197' group by 1, 2`)).rows.map(r => `${r.source}|${r.flag}|${r.n}`).sort();
  assert.deepEqual(report, [
    "CommunicationConsent|doNotEmail|2", "CommunicationConsent|doNotSms|1", "CommunicationConsent|doNotWhatsapp|1", "CommunicationSuppression|doNotSms|1",
    "MarketingPreference|doNotEmail|1", "consent-state|doNotEmail|1", "suppression|doNotEmail|2",
  ].sort(), "one history row per flag set, naming its first source (the migration report)");
  assert.equal(await n(db, `select count(*)::int as n from "LeadContactFlagChange" where source = 'MIGRATION'`), 9);
  console.log(`migration report: ${JSON.stringify(report)}`);
}

// ---------------------------------------------------------------------------------------------
// 3. Schema, append-only, grants, row security
// ---------------------------------------------------------------------------------------------
async function schemaChecks(db: Client) {
  const columns = (await db.query(`select column_name, is_nullable, column_default from information_schema.columns where table_name = 'Lead' and column_name like 'doNot%' order by 1`)).rows;
  assert.deepEqual(columns.map(c => `${c.column_name}:${c.is_nullable}:${c.column_default}`), ["doNotCall:NO:false", "doNotEmail:NO:false", "doNotSms:NO:false", "doNotWhatsapp:NO:false"]);
  const table = (await db.query(`select pg_get_userbyid(relowner) as owner, relrowsecurity from pg_class where relname = 'LeadContactFlagChange'`)).rows[0];
  assert.deepEqual(table, { owner: names.owner, relrowsecurity: true }, "owned by the non-superuser owner; row security on (not forced, like Lead)");
  assert.deepEqual((await db.query(`select privilege_type from information_schema.role_table_grants where table_name = 'LeadContactFlagChange' and grantee = $1 order by 1`, [names.app])).rows.map(r => r.privilege_type), ["INSERT", "SELECT"], "the app login can only read and append");
  assert.equal(await n(db, `select count(*)::int as n from information_schema.role_table_grants where table_name = 'LeadContactFlagChange' and grantee = 'PUBLIC'`), 0, "nothing for PUBLIC");
  assert.ok((await db.query(`select 1 from information_schema.columns where table_name = 'CommunicationPreferenceSettings' and column_name = 'postalAddress'`)).rowCount === 1);
  await rejectsWith(db.query(`insert into "CommunicationPreferenceSettings" ("tenantId", "postalAddress") values ($1, '<b>x</b>')`, [T.b]), /postal_address/, "postal address check");
  for (const login of [urlFor(names.owner, pw.owner, names.db), urlFor(names.app, pw.app, names.db)]) {
    await withClient(login, async c => {
      await rejectsWith(c.query(`update "LeadContactFlagChange" set "newValue" = false where source = 'MIGRATION'`), /COMM_APPEND_ONLY|permission denied/, "no UPDATE");
      await rejectsWith(c.query(`delete from "LeadContactFlagChange" where source = 'MIGRATION'`), /COMM_APPEND_ONLY|permission denied/, "no DELETE");
    });
  }
}

async function createLogins(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  await admin.query(`create role "${names.svc}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit noreplication password '${pw.svc}'`);
  createdRoles.push(names.svc);
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  // The append-only history: SELECT and INSERT only, as the restricted-login release grants it.
  await admin.query(`revoke update, delete, truncate on public."LeadContactFlagChange" from "${names.runtime}"`);
  await admin.query(`grant connect on database "${names.db}" to "${names.svc}"`);
}

async function rlsChecks(db: Client) {
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    for (const [tenant, other] of [[T.a, T.b], [T.b, T.a]]) {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      const seen = (await rt.query(`select distinct "tenantId" from "LeadContactFlagChange"`)).rows.map(r => r.tenantId);
      assert.ok(seen.every(t => t === tenant), "only its own history");
      await rejectsWith(rt.query(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind") values ($1, $2, 'x', 'doNotEmail', false, true, 'USER', 'SYSTEM')`, [randomUUID(), other]), /row-level security/, "no cross-workspace insert");
      await rt.query("rollback");
    }
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "LeadContactFlagChange"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  assert.ok(await n(db, `select count(*)::int as n from "LeadContactFlagChange"`) >= 9);
}

// ---------------------------------------------------------------------------------------------
// 4. The CRM in one ENFORCE_TENANT_RLS mode
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const tag = (label: string) => `[RLS=${mode}] ${label}`;
  const suffix = `${mode === "true" ? "t" : "f"}${hex}`;
  const intent = await import("../src/lib/server/comm-send-intent");
  const claims = await import("../src/lib/server/comm-claims");
  const outcomes = await import("../src/lib/server/comm-outcomes");
  const projection = await import("../src/lib/server/comm-projection");
  const prefs = await import("../src/lib/server/comm-preferences");
  const support = await import("../src/lib/server/comm-operation-support");
  const suppression = await import("../src/lib/server/comm-suppression");
  const comms = await import("../src/lib/server/communications");
  const service = await import("../src/lib/server/contact-flags-service");
  const leadsRepo = await import("../src/lib/repositories/leads-postgres");
  const telephony = await import("../src/lib/server/telephony-webhook");
  const oneClick = await import("../src/app/api/public/comm/unsubscribe/[token]/route");
  const page = await import("../src/app/preferences/[token]/route");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const settings = support.readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true" });

  const S: SendableTenant = await seedSendableTenant(db, { tenantId: `dncs_${suffix}`, domain: `acme-${suffix}.example`, account: ACCOUNT });
  const objectId = `obj_${suffix}`;
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now()), ($3, $2, 'opportunity', 'Opportunity', now())`, [objectId, S.tenantId, `objo_${suffix}`]);
  await db.query(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [`type_${suffix}`, S.tenantId, `objo_${suffix}`]);
  await db.query(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "updatedAt") values ($1, $2, $3, 'New', 1, now())`, [`stage_${suffix}`, S.tenantId, `type_${suffix}`]);
  const lead = async (id: string, email: string | null, phone: string | null = null) => {
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, "ownerId", "updatedAt") values ($1, $2, $3, $1, $4, $5, $6, now())`, [id, S.tenantId, objectId, email, phone, S.adminUserId]);
    return id;
  };
  const opportunity = (id: string, leadId: string) => db.query(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $1, $7, now())`,
    [id, S.tenantId, `objo_${suffix}`, leadId, `type_${suffix}`, `stage_${suffix}`, S.adminUserId]);
  const flagsOf = async (ids: string[]) => (await db.query(`select id, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where id = any($1) order by id`, [ids])).rows;
  const history = async (leadIds: string[]) => (await db.query(`select "leadId", flag, "newValue", source, "actorKind" from "LeadContactFlagChange" where "tenantId" = $1 and "leadId" = any($2) order by "createdAt", id`, [S.tenantId, leadIds])).rows;
  const user = fixtureAdmin(S);
  const asTenant = <T>(userId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId: S.tenantId, userId, roleId: null, requestId: null }, work);
  const send = (body: unknown) => intent.createSendIntent("INDIVIDUAL", { kind: "USER", user }, body);
  const codeOf = async (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => error instanceof intent.SendIntentError ? error.code : `other:${error instanceof Error ? error.message : String(error)}`);
  const business = (to: string, leadId: string) => ({ category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Your enquiry", text: "Thanks for your enquiry.", recipients: [{ to, record: { entityType: "LEAD", entityId: leadId } }] });
  const outboxCount = async () => n(db, `select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE'`, [S.tenantId]);
  const who = await withTransaction({ id: S.adminUserId, tenantId: S.tenantId, roleId: S.adminRoleId }, async tx => (await tx.query<{ u: string }>("select current_user as u")).rows[0].u);
  assert.equal(who, mode === "true" ? names.runtime : names.app, tag("tenant transactions use the expected login"));

  // ---- WP-J: refused at intent, and at claim when the flag arrives after the intent ----
  const asha = await lead(`asha_${suffix}`, "asha@pupil.example");
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [asha]);
  const before = await outboxCount();
  assert.equal(await codeOf(send(business("asha@pupil.example", asha))), "DO_NOT_EMAIL", tag("WP-J intent refused for a Do not Email lead"));
  assert.equal(await codeOf(send({ ...business("asha@pupil.example", asha), category: "TRANSACTIONAL", purposeKey: "transactional" })), "DO_NOT_EMAIL", tag("transactional too (all email)"));
  assert.equal(await outboxCount(), before, tag("nothing written"));
  await db.query(`update "Lead" set "doNotEmail" = false where id = $1`, [asha]);
  const accepted = await send(business("asha@pupil.example", asha));
  const acceptedId = accepted.messages[0].messageRef;
  assert.equal((await db.query(`select "consentBasis" from "CommunicationOutbox" where id = $1`, [acceptedId])).rows[0].consentBasis, "OPT_OUT_BASIS");
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [asha]);
  const claimed = await claims.claimCommWork({ contractVersion: 1, workload: "interactive", batchSize: 25, includeTenant: true }, { settings });
  assert.ok(claimed.ok && !claimed.value.claims.some(c => c.intentRef === acceptedId), tag("not claimed"));
  const refusedRow = (await db.query(`select status, error from "CommunicationOutbox" where id = $1`, [acceptedId])).rows[0];
  assert.deepEqual([refusedRow.status, refusedRow.error], ["SUPPRESSED", "SUPPRESSED"], tag("refused at claim"));
  assert.equal((await db.query(`select state from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`, [S.tenantId, acceptedId])).rows[0].state, "RELEASED", tag("credits released"));
  ok(tag("WP-J: Do not Email refused at intent (every category, nothing written) and at claim (SUPPRESSED, credits released)"));

  // ---- A hard bounce event (real projection) sets the flag on two duplicate leads; a soft bounce doesn't ----
  const dupA = await lead(`dupa_${suffix}`, "Twin.Parent@Pupil.Example");
  const dupB = await lead(`dupb_${suffix}`, " twin.parent@pupil.example ");
  const other = await lead(`other_${suffix}`, "other.parent@pupil.example");
  const other2 = await lead(`other2_${suffix}`, "OTHER.parent@pupil.example");
  const bounce = async (to: string, leadId: string, bounceType: "PERMANENT" | "TRANSIENT") => {
    const sent = await send(business(to, leadId));
    const ref = sent.messages[0].messageRef;
    const claim = await claims.claimCommWork({ contractVersion: 1, workload: "interactive", batchSize: 25, includeTenant: true }, { settings });
    assert.ok(claim.ok);
    const mine = claim.value.claims.find(c => c.intentRef === ref)!;
    assert.ok(mine, tag("the message is claimed"));
    const attemptId = randomBytes(18).toString("base64url");
    await withClient(urlFor(names.svc, pw.svc, names.db), async svc => {
      await svc.query(
        `insert into comm.attempt (id, scope, "tenantId", "outboxId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "configurationSet", "correlationId", "startedAt")
         values ($1, 'TENANT', $2, $3, $4, $5, 1, $6, 'ap-south-1', $7, $8, now())`, [attemptId, S.tenantId, ref, mine.claimId, mine.generation, ACCOUNT, mine.configurationSet, `att.${attemptId}`]);
      await svc.query(`insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "errorCode", "finishedAt") values ($1, $2, 'UNKNOWN_ACCEPTANCE', null, 'SES_TIMEOUT', now())`, [randomBytes(18).toString("base64url"), attemptId]);
    });
    const reported = await outcomes.reportCommOutcome({ contractVersion: 1, claimId: mine.claimId, generation: mine.generation, attemptId, outcome: "UNKNOWN_ACCEPTANCE" }, { settings });
    assert.ok(reported.ok, tag("outcome reported"));
    const r = suppression.normalizeRecipientForHash(to)!;
    const inboxId = randomBytes(18).toString("base64url");
    await db.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId",
         "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", tags, "redactedPayload")
       values ($1, 'SES_SQS', $2, $3, $4, 'ap-south-1', $5, $6, 'BOUNCE', $7, now(), now(), $8, $9, false, $10::jsonb, '{}'::jsonb)`,
      [inboxId, `sns-${inboxId}:0`, createHash("sha256").update(inboxId).digest("hex"), ACCOUNT, mine.configurationSet, `0109019a-${inboxId}`, bounceType, r.hash, r.domain,
        JSON.stringify({ crm_scope: "T", crm_intent: ref, crm_attempt: attemptId })]);
    for (let i = 0; i < 5; i++) await projection.projectProviderEvents({ limit: 100, fullSweep: true });
    return ref;
  };
  await bounce("twin.parent@pupil.example", dupA, "PERMANENT");
  assert.deepEqual((await flagsOf([dupA, dupB])).map(r => r.doNotEmail), [true, true], tag("hard bounce: both duplicate leads flagged"));
  assert.deepEqual((await history([dupA, dupB])).map(r => `${r.flag}:${r.newValue}:${r.source}:${r.actorKind}`), ["doNotEmail:true:HARD_BOUNCE:SYSTEM", "doNotEmail:true:HARD_BOUNCE:SYSTEM"], tag("audited as a system change"));
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationSuppressionEntry" where "tenantId" = $1 and reason = 'HARD_BOUNCE' and "revokedAt" is null`, [S.tenantId]), 1, tag("and the address is suppressed"));
  await bounce("other.parent@pupil.example", other, "TRANSIENT");
  assert.deepEqual((await flagsOf([other, other2])).map(r => r.doNotEmail), [false, false], tag("soft bounce: no flag"));
  ok(tag("hard bounce (real projection) sets Do not Email on both duplicate leads (system change) and suppresses; a soft bounce sets nothing"));

  // ---- One-click unsubscribe (RFC 8058 route) sets it on every matching lead; the page's undo clears it ----
  const u1 = await lead(`unsa_${suffix}`, "Family@Pupil.Example");
  const u2 = await lead(`unsb_${suffix}`, "family@pupil.example");
  const u3 = await lead(`unsc_${suffix}`, "family@pupil.example");
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [u3]); // already flagged by a team member
  await db.query(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind", "actorUserId") values ($1, $2, $3, 'doNotEmail', false, true, 'USER', 'USER', $4)`, [randomUUID(), S.tenantId, u3, S.adminUserId]);
  const token = await withTransaction({ id: "", tenantId: S.tenantId, roleId: null }, tx => prefs.issueRecipientToken(tx, { tenantId: S.tenantId, address: "family@pupil.example", purposeKey: "newsletter", entity: { entityType: "LEAD", entityId: u1 } }));
  const post = await oneClick.POST(new Request(`${APP_URL}/api/public/comm/unsubscribe/${token}`, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.7" } }), { params: Promise.resolve({ token: token! }) });
  assert.equal(post.status, 200, tag("one-click 200"));
  assert.equal((await oneClick.POST(new Request(`${APP_URL}/x`, { method: "POST", headers: { "x-forwarded-for": "203.0.113.7" } }), { params: Promise.resolve({ token: token! }) })).status, 200, tag("repeat 200"));
  assert.deepEqual((await flagsOf([u1, u2, u3])).map(r => r.doNotEmail), [true, true, true], tag("every lead with the address flagged"));
  assert.deepEqual((await history([u1, u2])).map(r => `${r.source}:${r.actorKind}`), ["UNSUBSCRIBE:RECIPIENT", "UNSUBSCRIBE:RECIPIENT"]);
  assert.equal((await prefs.evaluateRecipientEligibility({ scope: "TENANT", tenantId: S.tenantId, address: "family@pupil.example", purposeKey: "transactional" })).allowed, false);
  const undo = await page.POST(new Request(`${APP_URL}/preferences/${token}`, { method: "POST", body: "action=undo", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.7" } }), { params: Promise.resolve({ token: token! }) });
  assert.equal(undo.status, 303);
  assert.match(undo.headers.get("location") ?? "", /n=resubscribed$/);
  assert.deepEqual((await flagsOf([u1, u2, u3])).map(r => r.doNotEmail), [false, false, true], tag("undo clears only the flags the person's unsubscribe set"));
  // Review P2-P3 I-2 (coordinator ruling): Do not Email blocks the mailbox. The team member's manual flag on u3
  // (same address) still refuses an email naming u1; once that flag is cleared, u1 can be emailed again.
  assert.equal((await prefs.evaluateRecipientEligibility({ scope: "TENANT", tenantId: S.tenantId, address: "family@pupil.example", purposeKey: "newsletter", entity: { entityType: "LEAD", entityId: u1 } })).allowed, false, tag("u3's manual flag still blocks the address"));
  await db.query(`update "Lead" set "doNotEmail" = false where id = $1`, [u3]);
  assert.equal((await prefs.evaluateRecipientEligibility({ scope: "TENANT", tenantId: S.tenantId, address: "family@pupil.example", purposeKey: "newsletter", entity: { entityType: "LEAD", entityId: u1 } })).allowed, true, tag("u1 can be emailed again"));
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [u3]);
  const probe = new Redis(redisUrl());
  const redisKeys = (await probe.keys("ratelimit:*")).length;
  await probe.quit();
  assert.ok(redisKeys > 0, tag("the public routes were rate limited through the throwaway Redis"));
  ok(tag("RFC 8058 one-click route sets Do not Email on every matching lead (idempotent); 'I unsubscribed by mistake' clears only what it set"));

  // ---- Bulk update from Manage Opportunities: the linked leads, deduped; skips reported ----
  const bl1 = await lead(`bl1_${suffix}`, "bulk1@pupil.example", "+919811100001");
  const bl2 = await lead(`bl2_${suffix}`, "bulk2@pupil.example", "+919811100002");
  await opportunity(`bo1_${suffix}`, bl1);
  await opportunity(`bo2_${suffix}`, bl1);
  await opportunity(`bo3_${suffix}`, bl2);
  const fullUser = { id: S.adminUserId, tenantId: S.tenantId, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
  const result = await asTenant(S.adminUserId, () => service.updateContactFlags(fullUser, { entityType: "OPPORTUNITY", ids: [`bo1_${suffix}`, `bo2_${suffix}`, `bo3_${suffix}`, L("o_opp")], changes: { doNotCall: true, doNotWhatsapp: true }, mode: "bulk" }));
  assert.deepEqual(result, { requested: 4, updated: 3, unchanged: 0, leadsUpdated: 2, skipped: [{ id: L("o_opp"), reason: "NOT_FOUND" }] }, tag("opportunities update their leads (deduped); another workspace's record is skipped"));
  assert.deepEqual((await flagsOf([bl1, bl2])).map(r => [r.doNotCall, r.doNotWhatsapp]), [[true, true], [true, true]]);
  assert.equal((await db.query(`select "doNotCall" from "Lead" where id = $1`, [L("opp")])).rows[0].doNotCall, false, tag("A's lead untouched"));
  assert.deepEqual((await history([bl1, bl2])).map(r => `${r.leadId.split("_")[0]}:${r.flag}:${r.source}`), ["bl1:doNotCall:BULK", "bl1:doNotWhatsapp:BULK", "bl2:doNotCall:BULK", "bl2:doNotWhatsapp:BULK"]);
  assert.equal(await n(db, `select count(*)::int as n from "AuditLog" where "tenantId" = $1 and action = 'BULK_UPDATE' and "entityType" = 'LEAD_CONTACT_FLAGS'`, [S.tenantId]), 1, tag("one audit row for the batch"));
  const readOnly = { ...fullUser, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { doNotCall: "readonly" } } } }] };
  const skipped = await asTenant(S.adminUserId, () => service.updateContactFlags(readOnly, { entityType: "LEAD", ids: [bl1, bl2], changes: { doNotCall: false }, mode: "bulk" }));
  assert.deepEqual(skipped.skipped.map(s => s.reason), ["FIELD_NOT_EDITABLE", "FIELD_NOT_EDITABLE"], tag("a read-only field skips every record"));
  assert.deepEqual((await flagsOf([bl1, bl2])).map(r => r.doNotCall), [true, true]);
  ok(tag("bulk update from opportunities: linked leads changed once each, another workspace's record skipped, read-only field skips all; audited per record and per batch"));

  // ---- Do not Call on telephony; Do not SMS on the legacy path; Do not Email on the legacy path ----
  assert.deepEqual(await asTenant(S.adminUserId, () => telephony.checkTelephonyComplianceForCall(S.tenantId, "+919811100001", { entityType: "OPPORTUNITY", entityId: `bo1_${suffix}` })), { allowed: false, reason: "DO_NOT_CALL" }, tag("Do not Call blocks a call through the opportunity"));
  await db.query(`update "Lead" set "doNotSms" = true where id = $1`, [bl2]);
  const sms = await asTenant(S.adminUserId, () => comms.queueCommunicationForTenant(user as never, { channel: "SMS", recipient: "+919811100002", body: "Hello", sourceType: "MANUAL", entityType: "LEAD", entityId: bl2 } as never));
  const smsEvent = (await db.query(`select "providerPayload" from "CommunicationDeliveryEvent" where "outboxId" = $1`, [sms.id])).rows[0];
  assert.deepEqual([sms.status, smsEvent.providerPayload], ["SUPPRESSED", { reason: "DO_NOT_SMS" }], tag("legacy SMS refused DO_NOT_SMS"));
  const mail = await asTenant(S.adminUserId, () => comms.queueCommunicationForTenant(user as never, { channel: "EMAIL", recipient: "asha@pupil.example", subject: "Hi", body: "Hello", sourceType: "MANUAL", entityType: "LEAD", entityId: asha } as never));
  const mailEvent = (await db.query(`select "providerPayload" from "CommunicationDeliveryEvent" where "outboxId" = $1`, [mail.id])).rows[0];
  assert.deepEqual([mail.dispatcher ?? "LEGACY", mail.status, mailEvent.providerPayload], ["LEGACY", "SUPPRESSED", { reason: "DO_NOT_EMAIL" }], tag("legacy B10 email refused DO_NOT_EMAIL at enqueue"));
  ok(tag("Do not Call on the telephony check; Do not SMS and Do not Email on the legacy B10 path"));

  // ---- A lead created with a suppressed address starts with Do not Email ----
  const created = await asTenant(S.adminUserId, () => leadsRepo.createLeadForTenant({ ...fullUser, bulkCreate: true } as never, { name: "Twin again", email: "TWIN.parent@pupil.example" }));
  const createdRow = (await db.query(`select "doNotEmail" from "Lead" where id = $1`, [created.id])).rows[0];
  assert.equal(createdRow.doNotEmail, true, tag("created with a suppressed address: flagged"));
  assert.deepEqual((await history([created.id])).map(r => `${r.source}:${r.actorKind}`), ["SUPPRESSED_ADDRESS:SYSTEM"]);
  const fine = await asTenant(S.adminUserId, () => leadsRepo.createLeadForTenant({ ...fullUser, bulkCreate: true } as never, { name: "New parent", email: "new.parent@pupil.example" }));
  assert.equal((await db.query(`select "doNotEmail" from "Lead" where id = $1`, [fine.id])).rows[0].doNotEmail, false);
  ok(tag("a lead created with a suppressed address starts with Do not Email (system change); others don't"));

  // ---- The workspace postal address WP-J reads ----
  const admin = { id: S.adminUserId, tenantId: S.tenantId, isTenantAdmin: true };
  await prefs.updatePreferenceSettingsForTenant(admin, { postalAddress: "Acme Ltd\n1 Main Road, Pune 411001" });
  const postal = await withTransaction({ id: "", tenantId: S.tenantId, roleId: null }, tx => prefs.getWorkspacePostalAddress(tx, S.tenantId));
  assert.equal(postal, "Acme Ltd\n1 Main Road, Pune 411001", tag("postal address stored and read"));
  ok(tag("workspace postal address saved (audited) and read for SendIntentDeps.postalAddress"));
}

async function main() {
  const root = storageRoot();
  mkdirSync(root, { recursive: true });
  const rUrl = redisUrl();
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    const who = (await admin.query("select rolsuper, current_setting('server_version_num')::int as v from pg_roles where rolname = current_user")).rows[0];
    if (!who?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    assert.ok(who.v >= 160000 && who.v < 170000, "PostgreSQL 16");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${names.other}"`);
    createdDatabases.push(names.other);
    await admin.query(`create database "${names.db}" owner "${names.app}"`);
    createdDatabases.push(names.db);

    const pre = buildTree(false);
    const boot = migrate(pre, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    await withClient(urlFor(null, null, names.db), seedLegacy);
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const before = hardened();
    assert.deepEqual([before.last, before.failures], ["HARDENED", []]);
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    ok(`chain below 0197 bootstrapped (asserted URLs${SKIP.size ? `; skipped ${[...SKIP].join(", ")}` : ""}), legacy opt-outs seeded, hardened: HARDENED`);

    const up = buildTree(true);
    const upgrade = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0197 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, [], `check-db-roles after 0197: ${after.failures.join("; ")}`);
    assert.equal(after.last, "HARDENED", "0197 keeps the database HARDENED");
    assert.match(after.check20 ?? "", /^ok\s+owner keeps SELECT and UPDATE/, "check 20 passes");
    const again = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    ok("0197 applied by the non-superuser owner; still HARDENED (check 20 ok); the runner skips it on a rerun");

    await withClient(urlFor(null, null, names.db), async db => {
      await migrationChecks(db);
      ok("data migration: every legacy opt-out became its flag (lossless), one MIGRATION history row each naming its source; B untouched; Do not Call not migrated");
      // Idempotent file: a second run as the owner changes nothing, even after a user cleared a migrated flag.
      await db.query(`update "Lead" set "doNotEmail" = false where id = $1`, [L("card")]);
      const snapshot = async () => JSON.stringify([(await db.query(`select id, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" order by id`)).rows, await n(db, `select count(*)::int as n from "LeadContactFlagChange"`)]);
      const beforeRerun = await snapshot();
      const rerun = spawnSync(PSQL, [urlFor(names.owner, pw.owner, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", join(ROOT, "migrations", MIGRATION)], { encoding: "utf8" });
      assert.equal(rerun.status, 0, `second run of the file failed: ${rerun.stderr}`);
      assert.equal(await snapshot(), beforeRerun, "a second run of 0197 changes nothing (a cleared migrated flag stays cleared)");
      await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [L("card")]);
      ok("0197 is idempotent: running the file again changes nothing, also after a user cleared a migrated flag");
      await schemaChecks(db);
      ok("schema: four NOT NULL default-false flags; history owned by the owner, row security on, app login SELECT/INSERT only, PUBLIC nothing, append-only for the owner and the app login; postal address checked");
    });
    // Review P2-P3 fixes: the service checks below run today's code (send intent, claim), which reads columns
    // of later migrations (0201 routing, 0205 payload/notBefore): the rest of the chain is applied by the owner.
    const rest = migrate(buildTree("all"), pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(rest.status, 0, `later migrations as the non-superuser owner failed: ${rest.stderr.slice(-3000)}`);
    await withClient(urlFor(null, null, names.db), async db => {
      await createLogins(db);
      await rlsChecks(db);
      // Review P2-P3 I-1 / G-W1: the comm reader grant goes to the CRM owner login only, never the runtime login.
      await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
      assert.equal((await db.query(`select has_schema_privilege($1, 'comm', 'USAGE') as u`, [names.runtime])).rows[0].u, false, "the runtime login has no USAGE on schema comm");
      await db.query(`select public.comm_admin_grant_service_role($1)`, [names.svc]);
    });
    ok("restricted runtime login: its own workspace's history only, no cross-workspace insert, nothing without a workspace");

    Object.assign(process.env, {
      DATABASE_URL: urlFor(names.app, pw.app, names.db), DATABASE_POOL_MAX: "8", REDIS_URL: rUrl, FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root,
      APP_URL, NEXT_PUBLIC_APP_URL: APP_URL, JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), ENFORCE_TENANT_RLS: "false", COMM_TENANT_DISPATCH_ENABLED: "true",
    });
    process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL;
    assertTarget(process.env.DATABASE_URL!);
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "dnca", keys: { dnca: randomBytes(32) }, legacyV1: randomBytes(32).toString("hex") }));
    const { getPool, getRuntimePool, closePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "false"));
      process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
      assertTarget(process.env.TENANT_DATABASE_URL);
      process.env.ENFORCE_TENANT_RLS = "true";
      getRuntimePool().on("error", () => undefined);
      await withClient(urlFor(null, null, names.db), db => serviceChecks(db, "true"));
    } finally {
      await closePool().catch(() => undefined);
    }
    const files = existsSync(join(root, "tenants")) ? readdirSync(join(root, "tenants")).filter(dir => dir.startsWith("dnc")) : [];
    for (const dir of files) rmSync(join(root, "tenants", dir), { recursive: true, force: true });
    console.log(`PASS: do-not-contact flags native check, ${step} checks, both ENFORCE_TENANT_RLS modes. Nothing sent; no AWS; no secret printed.`);
  } finally {
    for (const database of [...createdDatabases].reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end().catch(() => undefined);
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    const redis = new Redis(rUrl);
    await redis.flushdb().catch(() => undefined);
    await redis.quit().catch(() => undefined);
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
