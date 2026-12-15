// Communications P2 WP-H: migration 0181 and the consent/preference service on a generated database in
// a DISPOSABLE PostgreSQL 16 cluster (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser; never
// production, never DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55551/postgres PSQL_PATH=.../psql \
//     npx tsx scripts/comm-wph-preferences-native-check.ts
//
// 1. The chain BEFORE 0181 is bootstrapped by a superuser app login with BASE_SCHEMA_SQL_PATH and
//    scripts/db-migrate-local.js (a copy of the tree with migrations < 0181 only: later files belong
//    to other in-flight packages), legacy opt-out data is written for two workspaces, the database is
//    hardened with deploy/vps/sql/harden-db-roles.sql, and 0181 is applied with db-migrate-local.js
//    --upgrade as the NON-superuser migration owner. The file is then run a second time (idempotency).
// 2. The data migration: every legacy opt-out is in the new model, collisions and unnormalizable rows
//    are reported, nothing crosses workspaces, the SQL normalizer agrees with the P1 JS normalizer.
// 3. Append-only and revoke-only triggers hold for the owner and the app login.
// 4. Row security through a generated NON-BYPASSRLS runtime login: one workspace at a time, cross
//    writes refused, no context = nothing.
// 5. Migration 0197 (owner decision 14 Dec 2026, do-not-contact flags) is applied on top (only 0181's
//    chain + 0197: other packages' files are left out), so the service runs with the flags.
// 6. The CRM service in BOTH ENFORCE_TENANT_RLS modes (false: the hardened app login; true: the
//    restricted login): the do-not-contact eligibility rule on migrated data (it superseded Q8 for
//    sending: suppression or Do not Email refuses, nothing else), two-workspace isolation, the token flow
//    (page, idempotent one-click, the undo of the person's own unsubscribe), the audited lawful-basis
//    override (API kept), suppression add/revoke, expiry as a recorded revoke, the JS finish of the
//    migration, platform-scope suppression.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0181_communication_recipient_consent.sql";
// Owner decision 14 Dec 2026: the do-not-contact flags migration the service now needs.
const DNC_MIGRATION = "0197_lead_do_not_contact_flags.sql";
const SCRATCH = process.env.WPH_TREE_DIR || resolve(ROOT, "..", "tmp");
const hex = randomBytes(4).toString("hex");
const P = `wph_${hex}`;
// The DATABASE_URL the caller started with (the check sets its own later, to the generated database).
const CALLER_DATABASE_URL = process.env.DATABASE_URL;

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a loopback superuser on a disposable cluster.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55550 && port <= 55559)) throw new Error("This check only runs against the disposable cluster on ports 55550-55559.");
  if (CALLER_DATABASE_URL && new URL(CALLER_DATABASE_URL).port === url.port) throw new Error("The caller's DATABASE_URL points at this cluster; refusing.");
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

function buildTree(include: (file: string) => boolean) {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, "wph-tree-"));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) if (file.endsWith(".sql") && include(file)) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appUrl: string, directUrl: string, upgrade: boolean) {
  // Explicit, asserted URLs: both point at the generated database on the disposable cluster.
  for (const url of [appUrl, directUrl]) assert.equal(new URL(url).pathname, `/${names.db}`, "migration target is the generated database");
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: appUrl, DIRECT_DATABASE_URL: directUrl, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "", PSQL_PATH: PSQL },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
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
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? error.message : String(error)), label);
}
const n = async (db: Client, sql: string, values: unknown[] = []) => Number((await db.query(sql, values)).rows[0].n);

const T = { a: `${P}_ta`, b: `${P}_tb` };
const U = { a: randomUUID(), b: randomUUID() };

// ---------------------------------------------------------------------------------------------
// Legacy data, written before 0181 exists.
// ---------------------------------------------------------------------------------------------
async function seedLegacy(db: Client) {
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Workspace A', now()), ($2, 'Workspace B', now())`, [T.a, T.b]);
  const role = randomUUID();
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [role]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'A', 'x', $5, now()), ($4, $6, $7, 'B', 'x', $5, now())`,
    [U.a, T.a, `${U.a}@test.invalid`, U.b, role, T.b, `${U.b}@test.invalid`]);
  const sup = (tenant: string, channel: string, address: string, reason: string | null, expiresAt: string | null = null) =>
    db.query(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, '2026-06-01 10:00:00')`,
      [`ls_${randomBytes(4).toString("hex")}`, tenant, channel, address, reason, expiresAt]);
  await sup(T.a, "EMAIL", "Parent@Example.COM", "UNSUBSCRIBE_LINK");
  await sup(T.a, "EMAIL", "Dup@Example.com", "PROVIDER_HARD_BOUNCE");
  await sup(T.a, "EMAIL", " dup@example.com", "PROVIDER_BOUNCED");
  await sup(T.a, "EMAIL", "Ravi Kumar <Ravi.K+fees@School.Edu.>", "PROVIDER_COMPLAINED");
  await sup(T.a, "EMAIL", "temp@example.com", "MANUAL", "2030-01-01T00:00:00Z");
  await sup(T.a, "EMAIL", "user@пример.рф", "MANUAL");
  await sup(T.a, "EMAIL", "not-an-address", null);
  await sup(T.a, "PHONE", "+919800000001", "MANUAL");
  await sup(T.b, "EMAIL", "parent@example.com", "PROVIDER_COMPLAINT");
  const consent = (tenant: string, entityId: string, channel: string, status: string, lawfulBasis: string | null) =>
    db.query(`insert into "CommunicationConsent" (id, "tenantId", "entityType", "entityId", channel, status, source, "lawfulBasis", "capturedAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, $5, 'MANUAL', $6, '2026-05-01 08:00:00', '2026-05-02 09:30:00')`,
      [`lc_${randomBytes(4).toString("hex")}`, tenant, entityId, channel, status, lawfulBasis]);
  await consent(T.a, "l1", "EMAIL", "OPTED_OUT", null);
  await consent(T.a, "l2", "EMAIL", "OPTED_IN", "CONSENT");
  await consent(T.a, "l3", "EMAIL", "OPTED_IN", null);
  await consent(T.a, "l1", "PHONE", "OPTED_OUT", null);
  await consent(T.b, "b1", "EMAIL", "OPTED_OUT", null);
  await db.query(`insert into "MarketingPreference" (id, "tenantId", "recordType", "recordId", topic, "isOptedIn", source) values ($1, $2, 'LEAD', 'l4', 'GENERAL', false, 'UNSUBSCRIBE_LINK')`, [`mp_${hex}`, T.a]);
  // The leads those legacy records belong to (0197 turns their opt-outs into the do-not-contact flags).
  const objectId = `obj_${hex}`;
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, T.a]);
  for (const id of ["l1", "l2", "l3", "l4"]) {
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, "updatedAt") values ($1, $2, $3, $4, $5, now())`, [id, T.a, objectId, `Lead ${id}`, `${id}@pupil.example`]);
  }
}

async function migrationChecks(db: Client) {
  const { normalizeRecipientForHash } = await import("../src/lib/server/comm-suppression");
  const { normalizeEmailAddress } = await import("../packages/communication-contracts/src/recipient-hash");
  // Starter purposes for both workspaces.
  for (const tenant of [T.a, T.b]) {
    const rows = (await db.query(`select key, category, "consentMode" from "CommunicationConsentPurpose" where "tenantId" = $1 order by "sortOrder"`, [tenant])).rows.map(r => `${r.key}:${r.category}:${r.consentMode}`);
    assert.deepEqual(rows, ["transactional:TRANSACTIONAL:OPT_OUT", "business_updates:BUSINESS:OPT_OUT", "newsletter:MARKETING:OPT_IN", "events:MARKETING:OPT_IN", "admissions_offers:MARKETING:OPT_IN"]);
  }
  // Suppressions.
  const sup = (await db.query(`select r.address, s.reason, s."legacyReason", s."expiresAt", s."addressHash", s.source from "CommunicationSuppressionEntry" s join "CommunicationRecipient" r on r.id = s."recipientId" where s."tenantId" = $1 order by r.address, s.reason`, [T.a])).rows;
  assert.deepEqual(sup.map(r => `${r.address}|${r.reason}`), ["dup@example.com|HARD_BOUNCE", "parent@example.com|UNSUBSCRIBE", "ravi.k+fees@school.edu|COMPLAINT", "temp@example.com|MANUAL"]);
  assert.ok(sup.every(r => r.source === "LEGACY_MIGRATION"));
  assert.equal(new Date(sup.find(r => r.address === "temp@example.com").expiresAt).toISOString(), "2030-01-01T00:00:00.000Z", "legacy expiry kept");
  // Hash parity with P1 for every migrated legacy address.
  const legacy = (await db.query(`select address from "CommunicationSuppression" where "tenantId" = $1 and channel = 'EMAIL'`, [T.a])).rows.map(r => String(r.address));
  for (const raw of legacy) {
    const js = normalizeRecipientForHash(raw);
    const sqlValue = (await db.query(`select public.comm_normalize_email_ascii_v1($1) as v`, [raw])).rows[0].v;
    if (sqlValue !== null) {
      assert.ok(js, `JS normalizes what SQL normalized: ${raw}`);
      assert.equal(sqlValue, js!.normalized, "SQL twin = P1 normalizer");
      assert.ok(sup.some(r => r.addressHash === js!.hash), "the stored hash is the P1 hash");
    }
  }
  // A wider ASCII parity sweep: whatever SQL normalizes, JS normalizes to the same string.
  const sweep = ["A@B.CO", "a.b+c@sub.example.org", " x@y.com ", "Name <Q@W.io>", "x@y.com.", "x@@y.com", "a@b@c.com", "@x.com", "x@", "x@nodot", "x y@z.com", "x@y_z.com", "<x@y.com>", "\"q\"@y.com", `${"l".repeat(65)}@x.com`, `x@${"d".repeat(250)}.com`, "x@y.com..", "UPPER.LOCAL@Example.Com", "tab\t@x.com"];
  let normalizedBySql = 0;
  for (const raw of sweep) {
    const sqlValue = (await db.query(`select public.comm_normalize_email_ascii_v1($1) as v`, [raw])).rows[0].v;
    const js = normalizeEmailAddress(raw);
    if (sqlValue === null) continue;
    normalizedBySql += 1;
    assert.equal(sqlValue, js?.normalized, `parity for ${JSON.stringify(raw)}`);
  }
  assert.ok(normalizedBySql >= 8, "the sweep exercised the SQL normalizer");
  // Issues: one collision, two unnormalized (IDN, not an address); PHONE not migrated.
  const issues = (await db.query(`select code, status from "CommunicationPreferenceMigrationIssue" where "tenantId" = $1 order by code, status`, [T.a])).rows.map(r => `${r.code}:${r.status}`);
  assert.deepEqual(issues, ["COLLISION:RESOLVED", "UNNORMALIZED:OPEN", "UNNORMALIZED:OPEN"]);
  // Consent.
  const events = (await db.query(`select "subjectKey", channel, "scopeKey", status, "lawfulBasis", "occurredAt" from "CommunicationConsentEvent" where "tenantId" = $1 order by "subjectKey", channel`, [T.a])).rows;
  assert.deepEqual(events.map(r => `${r.subjectKey}|${r.channel}|${r.scopeKey}|${r.status}`), [
    "e:LEAD:l1|EMAIL|channel|OPTED_OUT", "e:LEAD:l2|EMAIL|channel|OPTED_IN",
    "e:LEAD:l4|EMAIL|category:MARKETING|OPTED_OUT", "e:LEAD:l4|SMS|category:MARKETING|OPTED_OUT", "e:LEAD:l4|WHATSAPP|category:MARKETING|OPTED_OUT",
  ]);
  assert.equal(new Date(events[0].occurredAt).toISOString(), "2026-05-02T09:30:00.000Z", "naive legacy time read as UTC");
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationConsentState" where "tenantId" = $1`, [T.a]), 5, "projection built by the trigger");
  // Workspace B: its own rows only.
  assert.deepEqual((await db.query(`select s.reason from "CommunicationSuppressionEntry" s where s."tenantId" = $1`, [T.b])).rows.map(r => r.reason), ["COMPLAINT"]);
  assert.deepEqual((await db.query(`select "subjectKey" from "CommunicationConsentEvent" where "tenantId" = $1`, [T.b])).rows.map(r => r.subjectKey), ["e:LEAD:b1"]);
  // The legacy tables are untouched.
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationSuppression" where "tenantId" in ($1, $2)`, [T.a, T.b]), 9);
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationConsent" where "tenantId" in ($1, $2)`, [T.a, T.b]), 5);
}

async function counts(db: Client) {
  const tables = ["CommunicationConsentPurpose", "CommunicationRecipient", "CommunicationConsentEvent", "CommunicationConsentState", "CommunicationSuppressionEntry", "CommunicationPreferenceMigrationIssue"];
  const out: Record<string, number> = {};
  for (const table of tables) out[table] = await n(db, `select count(*)::int as n from "${table}"`);
  return out;
}

async function triggerChecks(connectionString: string, label: string) {
  await withClient(connectionString, async db => {
    await db.query(`select set_config('app.tenant_id', $1, false)`, [T.a]);
    const eventId = (await db.query(`select id from "CommunicationConsentEvent" where "tenantId" = $1 limit 1`, [T.a])).rows[0].id;
    await rejectsWith(db.query(`update "CommunicationConsentEvent" set status = 'RESET' where id = $1`, [eventId]), /COMM_APPEND_ONLY|permission denied/, `${label}: consent events can't change`);
    await rejectsWith(db.query(`delete from "CommunicationConsentEvent" where id = $1`, [eventId]), /COMM_APPEND_ONLY|permission denied/, `${label}: consent events can't be deleted`);
    await rejectsWith(db.query(`truncate "CommunicationConsentEvent"`), /COMM_APPEND_ONLY|permission denied|must be owner/, `${label}: no truncate`);
    const supId = (await db.query(`select id from "CommunicationSuppressionEntry" where "tenantId" = $1 and reason = 'COMPLAINT' and "revokedAt" is null`, [T.a])).rows[0].id;
    await rejectsWith(db.query(`delete from "CommunicationSuppressionEntry" where id = $1`, [supId]), /COMM_SUPPRESSION_NO_DELETE/, `${label}: suppressions are never deleted`);
    await rejectsWith(db.query(`update "CommunicationSuppressionEntry" set reason = 'MANUAL' where id = $1`, [supId]), /COMM_SUPPRESSION_IMMUTABLE/, `${label}: the reason can't change`);
    await db.query("begin");
    await db.query(`update "CommunicationSuppressionEntry" set "revokedAt" = now(), "revokedBy" = 'check', "revokeReason" = 'trigger check' where id = $1`, [supId]);
    await rejectsWith(db.query(`update "CommunicationSuppressionEntry" set "revokedAt" = now(), "revokedBy" = 'check2', "revokeReason" = 'again' where id = $1`, [supId]), /COMM_SUPPRESSION_ALREADY_REVOKED/, `${label}: revoked once`);
    await db.query("rollback");
    // Q8 in the schema: marketing on opt-out without a basis is refused.
    await rejectsWith(db.query(`update "CommunicationConsentPurpose" set "consentMode" = 'OPT_OUT' where "tenantId" = $1 and key = 'newsletter'`, [T.a]), /marketing_opt_out_basis/, `${label}: Q8 check constraint`);
  });
}

async function rlsChecks(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  // The restricted runtime login's grants, as scripts/db-setup-tenant-role-local.js gives them.
  await admin.query(`grant connect on database "${names.db}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  const rolled = (await admin.query(`select rolbypassrls, rolsuper from pg_roles where rolname = $1`, [names.runtime])).rows[0];
  assert.deepEqual(rolled, { rolbypassrls: false, rolsuper: false });
  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    const tables = ["CommunicationConsentPurpose", "CommunicationRecipient", "CommunicationConsentEvent", "CommunicationConsentState", "CommunicationSuppressionEntry", "CommunicationPreferenceMigrationIssue"];
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [T.a]);
    for (const table of tables) {
      const other = await n(rt, `select count(*)::int as n from "${table}" where "tenantId" <> $1`, [T.a]);
      assert.equal(other, 0, `${table}: workspace A's login sees no other workspace`);
    }
    assert.ok(await n(rt, `select count(*)::int as n from "CommunicationSuppressionEntry"`) >= 4);
    await rt.query("savepoint cross_write");
    await rejectsWith(rt.query(`insert into "CommunicationRecipient" (id, "tenantId", channel, "addressHash", address, "addressDomain") values ('x1', $1, 'EMAIL', $2, 'x@b.com', 'b.com')`, [T.b, "b".repeat(64)]), /row-level security/, "a write into workspace B is refused");
    await rt.query("rollback to savepoint cross_write");
    assert.equal((await rt.query(`update "CommunicationSuppressionEntry" set "recipientId" = "recipientId" where "tenantId" = $1`, [T.b])).rowCount, 0, "B's rows can't be touched");
    // The projection trigger works under row security (invoker = the restricted login).
    const rid = (await rt.query(`select id from "CommunicationRecipient" where address = 'temp@example.com'`)).rows[0].id;
    await rt.query(`insert into "CommunicationConsentEvent" (id, "tenantId", "subjectKey", "recipientId", channel, "scopeKey", status, source, "actorKind", "occurredAt") values ($1, $2, $3, $4, 'EMAIL', 'purpose:events', 'OPTED_IN', 'API', 'SYSTEM', now())`, [randomUUID(), T.a, `r:${rid}`, rid]);
    assert.equal(await n(rt, `select count(*)::int as n from "CommunicationConsentState" where "subjectKey" = $1`, [`r:${rid}`]), 1);
    await rt.query("rollback");
    await rt.query("begin");
    for (const table of tables) assert.equal(await n(rt, `select count(*)::int as n from "${table}"`), 0, `${table}: no workspace context, nothing`);
    await rt.query("rollback");
  });
}

async function serviceChecks(db: Client, mode: "owner-path" | "restricted") {
  const prefs = await import("../src/lib/server/comm-preferences");
  const { mintPreferenceToken } = await import("../src/lib/server/comm-preference-token");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const elig = (tenantId: string, address: string, purposeKey: string | null, entity?: { entityType: string; entityId: string }) =>
    prefs.evaluateRecipientEligibility({ scope: "TENANT", tenantId, address, purposeKey, entity: entity ?? null });

  // Owner decision 14 Dec 2026 (supersedes Q8 for sending): suppression or Do not Email refuses, nothing else.
  assert.deepEqual(await elig(T.a, "PARENT@example.com", "transactional"), { allowed: false, code: "SUPPRESSED", detail: "UNSUBSCRIBE", category: "TRANSACTIONAL" });
  assert.deepEqual(await elig(T.b, "parent@example.com", "transactional"), { allowed: false, code: "SUPPRESSED", detail: "COMPLAINT", category: "TRANSACTIONAL" }, "B has its own suppression");
  assert.equal((await elig(T.b, "ravi.k+fees@school.edu", "transactional")).allowed, true, "A's suppression doesn't leak into B");
  assert.equal((await elig(T.a, "Ravi Kumar <Ravi.K+fees@School.Edu>", "transactional") as { code?: string }).code, "SUPPRESSED");
  assert.equal((await elig(T.a, "dup@example.com", "newsletter") as { detail?: string }).detail, "HARD_BOUNCE", "hard bounce blocks every category");
  assert.deepEqual(await elig(T.a, `l1.${mode}@example.com`, "transactional", { entityType: "LEAD", entityId: "l1" }), { allowed: false, code: "DO_NOT_EMAIL", category: "TRANSACTIONAL" }, "legacy record opt-out kept as Do not Email (0197)");
  assert.deepEqual(await elig(T.a, `l2.${mode}@example.com`, "newsletter", { entityType: "LEAD", entityId: "l2" }), { allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" }, "legacy consent: allowed");
  assert.deepEqual(await elig(T.a, `l3.${mode}@example.com`, "newsletter", { entityType: "LEAD", entityId: "l3" }), { allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" }, "marketing needs no recorded consent any more");
  assert.equal((await elig(T.a, `l4.${mode}@example.com`, "events", { entityType: "LEAD", entityId: "l4" }) as { code?: string }).code, "DO_NOT_EMAIL", "legacy marketing opt-out kept as Do not Email");
  assert.equal((await elig(T.a, `l4.${mode}@example.com`, "business_updates", { entityType: "LEAD", entityId: "l4" }) as { code?: string }).code, "DO_NOT_EMAIL", "Do not Email blocks all email (the lossless mapping is the stricter one)");
  assert.equal((await elig(T.b, `l1.${mode}@example.com`, "transactional", { entityType: "LEAD", entityId: "l1" })).allowed, true, "A's record opt-out isn't B's");

  // Token flow: page, form, idempotent one-click.
  const fresh = `fresh.${mode}@example.com`;
  const token = await withTransaction({ id: "", tenantId: T.a, roleId: null }, tx => prefs.issueRecipientToken(tx, { tenantId: T.a, address: fresh, purposeKey: "newsletter", entity: { entityType: "LEAD", entityId: `lf-${mode}` } }));
  assert.ok(token && !token.includes(fresh) && !token.includes(T.a));
  const page = await prefs.loadPreferencePage(token!);
  assert.equal(page.state, "valid");
  if (page.state !== "valid") throw new Error("unreachable");
  assert.equal(page.displayName, "Workspace A");
  assert.ok(!JSON.stringify(page).includes(fresh), "the page view never has the address");
  assert.deepEqual([page.unsubscribed, page.canUndo], [false, false]);
  assert.deepEqual(await elig(T.a, fresh, "newsletter"), { allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" }, "marketing without recorded consent is allowed");
  const clicks = await Promise.all([prefs.applyOneClickUnsubscribe(token!), prefs.applyOneClickUnsubscribe(token!), prefs.applyOneClickUnsubscribe(token!)]);
  assert.equal(clicks.reduce((sum, r) => sum + (r.ok ? r.changed : 0), 0), 1, "concurrent one-click POSTs record exactly one opt-out");
  assert.deepEqual(await prefs.applyOneClickUnsubscribe(token!), { ok: true, changed: 0, leadsChanged: 0, expired: false }, "a repeat is a no-op");
  assert.deepEqual(await elig(T.a, fresh, "newsletter"), { allowed: false, code: "DO_NOT_EMAIL", category: "MARKETING" }, "the unsubscribe is enforced at the next (claim-time) check");
  assert.deepEqual(await elig(T.a, fresh, "transactional"), { allowed: false, code: "DO_NOT_EMAIL", category: "TRANSACTIONAL" }, "unsubscribing stops all email");
  assert.equal(await prefs.legacyPreferenceBlock(T.a, "EMAIL", fresh, "CASE_AUTO_ACK", null), "DO_NOT_EMAIL", "the unsubscribe reaches the legacy queue for every source");
  assert.deepEqual(await prefs.applyPreferenceForm(token!, { action: "unsubscribe" }).then(r => r.ok && r.changed), 0, "the page's unsubscribe is idempotent too");
  const unsubscribedPage = await prefs.loadPreferencePage(token!);
  assert.ok(unsubscribedPage.state === "valid" && unsubscribedPage.unsubscribed && unsubscribedPage.canUndo, "the page confirms and offers the undo");
  assert.equal(await prefs.applyPreferenceForm(token!, { action: "undo" }).then(r => r.ok), true);
  assert.equal((await elig(T.a, fresh, "newsletter")).allowed, true, "'I unsubscribed by mistake' undoes it");
  assert.equal(await prefs.legacyPreferenceBlock(T.a, "EMAIL", fresh, "MARKETING_CAMPAIGN", null), null);
  assert.equal(await prefs.applyPreferenceForm(token!, { action: "unsubscribe" }).then(r => r.ok && r.changed), 1, "unsubscribed again");
  // Cross-workspace: a genuine token naming workspace B with A's recipient finds nothing.
  const rid = (await db.query(`select id from "CommunicationRecipient" where "tenantId" = $1 and address = $2`, [T.a, fresh])).rows[0].id;
  const crossed = mintPreferenceToken({ tenantId: T.b, recipientId: rid, channel: "EMAIL", purposeKey: null });
  assert.deepEqual(await prefs.loadPreferencePage(crossed), { state: "invalid" });
  assert.deepEqual(await prefs.applyOneClickUnsubscribe(crossed), { ok: false });
  const eventCount = await n(db, `select count(*)::int as n from "CommunicationConsentEvent" where "subjectKey" = $1`, [`r:${rid}`]);
  assert.equal(eventCount, 3, "one-click out, undo (RESET), unsubscribe again: three events, nothing deleted");

  // Lawful-basis override: Tenant Admin only, audited, statement kept append-only.
  const admin = { id: U.a, tenantId: T.a, isTenantAdmin: true };
  const list = await prefs.listPurposesForTenant(admin);
  const newsletter = list.purposes.find(p => p.key === "newsletter")!;
  await rejectsWith(prefs.changePurposeBasisForTenant({ ...admin, isTenantAdmin: false, isPlatformAdmin: true }, newsletter.id!, { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement: "x".repeat(30) }), /FORBIDDEN/, "not a Tenant Admin");
  await rejectsWith(prefs.changePurposeBasisForTenant(admin, newsletter.id!, { consentMode: "OPT_OUT", statement: "Alumni of the last twelve months." }), /LAWFUL_BASIS_REQUIRED/, "basis required");
  const statement = `Alumni of the last twelve months (${mode}).`;
  await prefs.changePurposeBasisForTenant(admin, newsletter.id!, { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement });
  // The purpose basis no longer decides a send (owner decision 14 Dec 2026); the audited API still works.
  assert.deepEqual(await elig(T.a, `other.${mode}@example.com`, "newsletter"), { allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" });
  assert.equal((await elig(T.a, fresh, "newsletter") as { code?: string }).code, "DO_NOT_EMAIL", "the unsubscribe still wins");
  assert.equal((await elig(T.b, `other.${mode}@example.com`, "newsletter")).allowed, true, "B: allowed without consent too");
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationPurposeBasisChange" where "tenantId" = $1 and statement = $2`, [T.a, statement]), 1);
  assert.equal(await n(db, `select count(*)::int as n from "AuditLog" where "tenantId" = $1 and action = 'COMMUNICATION_PURPOSE_BASIS_CHANGED' and metadata->>'statement' = $2`, [T.a, statement]), 1, "audited with the reason");
  await prefs.changePurposeBasisForTenant(admin, newsletter.id!, { consentMode: "OPT_IN", statement: `Back to recorded consent (${mode}).` });
  const settingsBefore = await prefs.updatePreferenceSettingsForTenant(admin, { privacyPolicyUrl: "https://a.example/privacy", supportEmail: "help@a.example" });
  assert.equal(settingsBefore.privacyPolicyUrl, "https://a.example/privacy");
  await rejectsWith(prefs.updatePreferenceSettingsForTenant(admin, { privacyPolicyUrl: "http://insecure.example" }), /SETTINGS_INVALID/, "https only");

  // Suppression list: add (audited without the address), masked list, revoke (recorded).
  const manual = `manual.${mode}@example.com`;
  const added = await prefs.addSuppressionForTenant(admin, { address: manual, note: "asked by phone" });
  assert.equal(added.created, true);
  assert.equal((await prefs.addSuppressionForTenant(admin, { address: manual.toUpperCase() })).created, false, "idempotent per address and reason");
  assert.equal((await elig(T.a, manual, "transactional") as { detail?: string }).detail, "MANUAL");
  const audits = (await db.query(`select after::text as after from "AuditLog" where "tenantId" = $1 and action = 'COMMUNICATION_SUPPRESSION_ADDED'`, [T.a])).rows.map(r => r.after);
  assert.ok(audits.length >= 1 && audits.every(text => !text.includes(manual)), "audit rows never hold the address");
  const page1 = await prefs.listSuppressionsForTenant(admin, { state: "ALL", limit: 100 });
  assert.ok(page1.rows.length >= 5 && !JSON.stringify(page1).includes(manual) && !JSON.stringify(page1).includes("parent@example.com"), "the list is masked");
  const found = await prefs.listSuppressionsForTenant(admin, { state: "ACTIVE", limit: 10, address: manual });
  assert.equal(found.rows.length, 1);
  assert.equal((await prefs.listSuppressionsForTenant({ id: U.b, tenantId: T.b, isTenantAdmin: true }, { state: "ALL", limit: 100, address: manual })).rows.length, 0, "B can't find A's suppression");
  await rejectsWith(prefs.revokeSuppressionForTenant({ id: U.b, tenantId: T.b, isTenantAdmin: true }, added.id!, { reason: "not mine" }), /SUPPRESSION_NOT_FOUND/, "B can't revoke A's row");
  await prefs.revokeSuppressionForTenant(admin, added.id!, { reason: "confirmed by the parent" });
  await rejectsWith(prefs.revokeSuppressionForTenant(admin, added.id!, { reason: "again" }), /SUPPRESSION_ALREADY_REVOKED/, "once");
  assert.equal((await elig(T.a, manual, "transactional")).allowed, true);
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationSuppressionEntry" where id = $1 and "revokedBy" = $2`, [added.id, U.a]), 1, "kept, revoked by the admin");

  // Consent record with evidence and the history (no address in the answer).
  await prefs.recordConsentForTenant(admin, { address: `import.${mode}@example.com`, status: "OPTED_IN", purposeKey: "events", source: "IMPORT", evidence: { importBatchId: `batch-${mode}` } });
  assert.deepEqual(await elig(T.a, `import.${mode}@example.com`, "events"), { allowed: true, basis: "OPT_OUT_BASIS", category: "MARKETING" });
  const history = await prefs.consentHistoryForTenant(admin, { address: `import.${mode}@example.com` });
  assert.equal(history.events.length, 1);
  assert.ok(!JSON.stringify(history).includes(`import.${mode}@example.com`));

  // Platform scope: P1 platform suppression only.
  const { normalizeRecipientForHash } = await import("../src/lib/server/comm-suppression");
  const platformAddress = normalizeRecipientForHash(`bounced.${mode}@example.com`)!;
  await db.query(`insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy") values ($1, $2, $3, 'MANUAL', 'check')`, [randomUUID(), platformAddress.hash, platformAddress.normalized]);
  assert.deepEqual(await prefs.evaluateRecipientEligibility({ scope: "PLATFORM", address: `Bounced.${mode}@Example.com` }), { allowed: false, code: "SUPPRESSED", detail: "MANUAL", category: "PLATFORM" });
  assert.deepEqual(await prefs.evaluateRecipientEligibility({ scope: "PLATFORM", address: "parent@example.com" }), { allowed: true, basis: "PLATFORM", category: "PLATFORM" }, "tenant suppressions don't affect platform mail");
}

async function jobChecks(db: Client) {
  const prefs = await import("../src/lib/server/comm-preferences");
  const { normalizeRecipientForHash } = await import("../src/lib/server/comm-suppression");
  const r = normalizeRecipientForHash("expiring@example.com")!;
  const rid = randomUUID();
  await db.query(`insert into "CommunicationRecipient" (id, "tenantId", channel, "addressHash", address, "addressDomain") values ($1, $2, 'EMAIL', $3, $4, 'example.com')`, [rid, T.a, r.hash, r.normalized]);
  await db.query(`insert into "CommunicationSuppressionEntry" (id, "tenantId", channel, "addressHash", "recipientId", reason, source, "expiresAt") values ($1, $2, 'EMAIL', $3, $4, 'MANUAL', 'ADMIN', now() - interval '1 minute')`, [randomUUID(), T.a, r.hash, rid]);
  const expired = await prefs.processDueTenantSuppressionExpiry(100);
  assert.ok(expired.processed >= 1);
  assert.equal(await n(db, `select count(*)::int as n from "CommunicationSuppressionEntry" where "addressHash" = $1 and "revokedBy" = 'system:expiry'`, [r.hash]), 1, "expiry is a recorded revoke, the row stays");
  const finished = await prefs.resolveLegacyMigrationIssues(100);
  assert.deepEqual(finished, { resolved: 1, invalid: 1 });
  assert.deepEqual((await prefs.evaluateRecipientEligibility({ scope: "TENANT", tenantId: T.a, address: "user@xn--e1afmkfd.xn--p1ai", purposeKey: "transactional" })), { allowed: false, code: "SUPPRESSED", detail: "MANUAL", category: "TRANSACTIONAL" }, "the IDN legacy suppression is finished by the JS normalizer");
  assert.deepEqual(await prefs.resolveLegacyMigrationIssues(100), { resolved: 0, invalid: 0 }, "idempotent");
}

async function main() {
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

    const pre = buildTree(file => file < MIGRATION);
    const boot = migrate(pre, urlFor(names.app, pw.old, names.db), urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    console.log(`bootstrap: ${boot.stdout.split("\n").filter(l => l.startsWith("Applied")).length} migrations applied after the base schema`);
    await withClient(urlFor(null, null, names.db), seedLegacy);

    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    assert.deepEqual(hardened(), { last: "HARDENED", failures: [] }, "check-db-roles: HARDENED before 0181");

    const up = buildTree(file => file <= MIGRATION && (file < MIGRATION || file === MIGRATION));
    const applied = migrate(up, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(applied.status, 0, `0181 as the owner failed: ${applied.stderr.slice(-3000)}`);
    assert.match(applied.stdout, new RegExp(`Applied ${MIGRATION}`));
    const rerun = migrate(up, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(rerun.status, 0);
    assert.match(rerun.stdout, new RegExp(`Skipped ${MIGRATION}`));
    const afterUpgrade = hardened();
    assert.deepEqual(afterUpgrade, { last: "HARDENED", failures: [] }, `check-db-roles after the 0181 upgrade: ${afterUpgrade.failures.join("; ")}`);
    console.log("check-db-roles.sql reports HARDENED before and after the 0181 upgrade");
    console.log("0181 applied by the non-superuser owner after hardening; the runner skips it on a rerun");

    await withClient(urlFor(null, null, names.db), async db => {
      const owner = (await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = 'CommunicationConsentEvent'`)).rows[0].o;
      assert.equal(owner, names.owner, "the owner's migration owns the new tables");
      const privileges = (await db.query(`select privilege_type from information_schema.role_table_grants where table_name = 'CommunicationConsentEvent' and grantee = $1 order by 1`, [names.app])).rows.map(r => r.privilege_type);
      assert.deepEqual(privileges, ["INSERT", "SELECT"], "the app login can only read and append consent events");
      assert.equal(await n(db, `select count(*)::int as n from information_schema.role_table_grants where table_name like 'Communication%' and grantee = 'PUBLIC'`), 0, "nothing for PUBLIC");
      await migrationChecks(db);
      // Idempotency of the file itself: run it again as the owner; nothing changes.
      const before = await counts(db);
      const again = spawnSync(PSQL, [urlFor(names.owner, pw.owner, names.db), "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", join(ROOT, "migrations", MIGRATION)], { encoding: "utf8" });
      assert.equal(again.status, 0, `second run of the file failed: ${again.stderr}`);
      assert.deepEqual(await counts(db), before, "a second run of 0181 changes nothing");
      console.log("data migration checks passed; the file is idempotent", JSON.stringify(before));
    });
    await triggerChecks(urlFor(names.owner, pw.owner, names.db), "owner");
    await triggerChecks(urlFor(names.app, pw.app, names.db), "app login");
    await withClient(urlFor(null, null, names.db), rlsChecks);
    console.log("append-only / revoke-only triggers and restricted-login row security passed");

    // Owner decision 14 Dec 2026: 0197 (do-not-contact flags) on top, as the owner; the service needs it.
    const dnc = buildTree(file => file <= MIGRATION || file === DNC_MIGRATION);
    const dncApplied = migrate(dnc, urlFor(names.app, pw.app, names.db), urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(dncApplied.status, 0, `0197 as the owner failed: ${dncApplied.stderr.slice(-3000)}`);
    assert.match(dncApplied.stdout, new RegExp(`Applied ${DNC_MIGRATION}`));
    assert.deepEqual(hardened(), { last: "HARDENED", failures: [] }, "check-db-roles: HARDENED after 0197");
    await withClient(urlFor(null, null, names.db), async db => {
      const flags = (await db.query(`select id, "doNotEmail", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 order by id`, [T.a])).rows.map(r => `${r.id}:${r.doNotEmail}:${r.doNotSms}:${r.doNotWhatsapp}`);
      assert.deepEqual(flags, ["l1:true:false:false", "l2:false:false:false", "l3:false:false:false", "l4:true:true:true"], "0197 turned the legacy opt-outs into flags");
      // The restricted runtime login was granted before 0197 existed: give it the new append-only history the way
      // the restricted-login release does (SELECT and INSERT only).
      await db.query(`grant select, insert on public."LeadContactFlagChange" to "${names.runtime}"`);
    });
    console.log("0197 applied by the owner (HARDENED); legacy opt-outs became do-not-contact flags");

    const { explicitSecretKeyring, setSecretKeyringForProcess } = await import("../src/lib/server/secret-keyring");
    setSecretKeyringForProcess(explicitSecretKeyring({ current: "wphcheck", keys: { wphcheck: randomBytes(32) } }));
    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    process.env.TENANT_DATABASE_URL = urlFor(names.runtime, pw.runtime, names.db);
    process.env.REDIS_URL = "";
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, names.db), async db => {
        process.env.ENFORCE_TENANT_RLS = "false";
        await serviceChecks(db, "owner-path");
        console.log("service checks passed with ENFORCE_TENANT_RLS=false (hardened app login)");
        process.env.ENFORCE_TENANT_RLS = "true";
        getRuntimePool().on("error", () => undefined);
        await serviceChecks(db, "restricted");
        console.log("service checks passed with ENFORCE_TENANT_RLS=true (non-bypass runtime login)");
        process.env.ENFORCE_TENANT_RLS = "false";
        await jobChecks(db);
        console.log("expiry and migration-finish jobs passed");
      });
    } finally {
      await getPool().end().catch(() => undefined);
      await getRuntimePool().end().catch(() => undefined);
    }
    console.log("PASS: WP-H 0181 on PostgreSQL 16 as the non-superuser owner after hardening (idempotent), legacy opt-out migration (suppressions, record consent, marketing preferences; collisions and IDN reported and finished), SQL/JS normalization parity, append-only and revoke-only triggers, two-workspace row security through a non-bypass login, 0197 on top, service (do-not-contact rule) in both ENFORCE_TENANT_RLS modes. No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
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
