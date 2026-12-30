// Communications P3 WP-3J: migration 0201 and the routing rules on a generated PostgreSQL 16 database
// (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production, never
// DATABASE_URL's database, never the cluster's own databases).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55771/postgres PSQL_PATH=... \
//   P3J_SCRATCH=/path/to/scratch npx tsx scripts/comm-routing-rules-smoke.ts
//
// 1. The chain below 0201 is bootstrapped by a superuser app login (BASE_SCHEMA_SQL_PATH +
//    db-migrate-local.js, DATABASE_URL/DIRECT_DATABASE_URL explicit and asserted), hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0201 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser migration owner. The database stays HARDENED (check-db-roles.sql, incl. check 20); a
//    rerun skips 0201; the file's body re-runs as the owner without error.
// 2. Database rules as a generated restricted runtime login (NOBYPASSRLS) with app.tenant_id set: forced
//    row security across two workspaces, the version trigger (client can't choose it; +1 per change; a
//    version row per version), the append-only history, archive-only rules, ARCHIVED final, live SHARED
//    sender only (no personal / other workspace's sender), the P3 email-only and no-fallback hooks, the
//    DEFERRABLE priority key (swap ok, duplicate refused), the outbox routing check, the app login's privileges.
// 3. The CRM service, once with ENFORCE_TENANT_RLS=false (owner pool) and once with =true (restricted
//    runtime pool), with the real WP-A gate and audit writer: rules created / updated / reordered /
//    archived (versions, audit), the guarded send intent (createSendIntent) storing the chosen rule,
//    version and reason on the outbox row; explicit choice wins; a refused explicit choice never falls back;
//    a rule's sender the user may not use blocks; a drifted domain on the rule's sender blocks; no rule and
//    no default -> SENDER_REQUIRED; a workflow routed by its automation id; archiving a sender turns its
//    rules off; the preview; two-workspace isolation.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { fixtureAdmin, seedSendableTenant, type SendableTenant } from "./lib/comm-tenant-send-fixture";
import { ciDisposablePortAllowed } from "./lib/ci-disposable-port";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0201_communication_routing_rules.sql";
const hex = randomBytes(4).toString("hex");
const P = `p3j_${hex}`;
const APP_URL = "https://crm.example.test";

function scratch() {
  const dir = process.env.P3J_SCRATCH;
  if (!dir) throw new Error("Set P3J_SCRATCH to a scratch folder.");
  return resolve(dir);
}
function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55770 && port <= 55779) && !ciDisposablePortAllowed(port)) throw new Error("Only the disposable cluster on ports 55770-55779 is allowed.");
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

function buildTree(upgrade: boolean) {
  const dir = mkdtempSync(join(scratch(), `p3j-tree-${upgrade ? "up" : "pre"}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // Final gate 2026-12-15: the upgrade tree carries every migration from 0201 to the latest (as in
    // comm-domain-registry-smoke.ts); the send intent under test writes 0205's outbox "notBefore".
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
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  return { last: lines.at(-1), failures: lines.filter(line => line.startsWith("FAIL")), check20: lines.find(line => /owner keeps SELECT and UPDATE on every public table it owns/.test(line)) ?? null };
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

/** A second shared sender, a staff role/user/team ("Admissions"), and two leads (one owned by staff). */
async function extend(db: Client, t: SendableTenant, tag: string) {
  const ids = { admissions: randomUUID(), staffRole: `staffrole_${tag}`, staff: `staff_${tag}`, team: randomUUID(), lead1: `lead1_${tag}`, lead2: `lead2_${tag}`, object: randomUUID() };
  await db.query(`insert into "Team" (id, "tenantId", name, department) values ($1, $2, 'North', 'Admissions')`, [ids.team, t.tenantId]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Staff', '{"modules":{"leads":"write","opportunities":"write"}}', now())`, [ids.staffRole, t.tenantId]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "updatedAt") values ($1, $2, $3, 'Staff', 'x', $4, $5, now())`, [ids.staff, t.tenantId, `staff@${tag}.invalid`, ids.staffRole, ids.team]);
  await db.query(
    `insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", status, categories, "updatedAt")
     values ($1, $2, 'EMAIL', 'Admissions', $3, 'SHARED', $4, 'ACTIVE', '{BUSINESS_COMMUNICATION,MARKETING}', now())`, [ids.admissions, t.tenantId, `admissions@${t.domain}`, t.domainId]);
  await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'ROLE', $4)`, [randomUUID(), t.tenantId, ids.admissions, ids.staffRole]);
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [ids.object, t.tenantId]);
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, source, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha', 'asha@example.org', 'Website', $4, now())`, [ids.lead1, t.tenantId, ids.object, ids.staff]);
  await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, email, source, "ownerId", "updatedAt") values ($1, $2, $3, 'Ravi', 'ravi@example.org', 'Referral', $4, now())`, [ids.lead2, t.tenantId, ids.object, t.adminUserId]);
  return ids;
}

// ---------------------------------------------------------------------------------------------
// 2. Database rules as the restricted runtime login.
// ---------------------------------------------------------------------------------------------
async function databaseChecks(db: Client) {
  const A = await seedSendableTenant(db, { tenantId: `${P}_sql_a`, domain: `a-${hex}.example` });
  const B = await seedSendableTenant(db, { tenantId: `${P}_sql_b`, domain: `b-${hex}.example` });
  const personalUser = `pu_${hex}`;
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'P', 'x', $4, now())`, [personalUser, A.tenantId, `pat@${A.domain}`, A.adminRoleId]);
  const personal = randomUUID();
  await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", "ownerUserId", status, categories, "updatedAt") values ($1, $2, 'EMAIL', 'Pat', $3, 'PERSONAL', $4, $5, 'ACTIVE', '{BUSINESS_COMMUNICATION}', now())`,
    [personal, A.tenantId, `pat@${A.domain}`, A.domainId, personalUser]);

  await withClient(urlFor(names.runtime, pw.runtime, names.db), async rt => {
    assert.equal((await rt.query("select current_user as u")).rows[0].u, names.runtime);
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    let sp = 0;
    const refuse = async (sql: string, params: unknown[], pattern: RegExp, label: string) => {
      const name = `s${sp++}`;
      await rt.query(`savepoint ${name}`);
      await rejectsWith(rt.query(sql, params), pattern, label);
      await rt.query(`rollback to savepoint ${name}`);
    };
    const insertRule = (id: string, priority: number, over: { sender?: string; tenant?: string; channel?: string; fallback?: string; version?: number } = {}) => rt.query(
      `insert into "CommunicationRoutingRule" (id, "tenantId", channel, name, priority, categories, "senderId", "fallbackPolicy", version, "createdBy")
       values ($1, $2, $3, 'R', $4, '{BUSINESS_COMMUNICATION}', $5, $6, $7, 'rt') returning version`,
      [id, over.tenant ?? A.tenantId, over.channel ?? "EMAIL", priority, over.sender ?? A.senderId, over.fallback ?? "NONE", over.version ?? 1]);
    const r1 = randomUUID();
    assert.equal((await insertRule(r1, 10, { version: 5 })).rows[0].version, 1, "the client can't choose the version");
    const versions = async (id: string) => (await rt.query(`select version from "CommunicationRoutingRuleVersion" where "ruleId" = $1 order by version`, [id])).rows.map(r => r.version);
    assert.deepEqual(await versions(r1), [1], "version 1 recorded in the same statement");
    assert.equal((await rt.query(`update "CommunicationRoutingRule" set name = 'R2', "updatedBy" = 'rt' where id = $1 returning version`, [r1])).rows[0].version, 2, "+1 per change");
    assert.equal((await rt.query(`update "CommunicationRoutingRule" set name = 'R2' where id = $1 returning version`, [r1])).rows[0].version, 2, "no change, no new version");
    assert.equal((await rt.query(`update "CommunicationRoutingRule" set version = 99 where id = $1 returning version`, [r1])).rows[0].version, 2, "version can't be set");
    assert.deepEqual(await versions(r1), [1, 2]);
    await refuse(`update "CommunicationRoutingRuleVersion" set name = 'x' where "ruleId" = $1`, [r1], /ROUTING_RULE_VERSION_IMMUTABLE/, "history is append-only (update)");
    await refuse(`delete from "CommunicationRoutingRuleVersion" where "ruleId" = $1`, [r1], /ROUTING_RULE_VERSION_IMMUTABLE/, "history is append-only (delete)");
    await refuse(`delete from "CommunicationRoutingRule" where id = $1`, [r1], /ROUTING_RULE_ARCHIVE_ONLY/, "rules are archived, never deleted");
    await refuse(`update "CommunicationRoutingRule" set "tenantId" = $2 where id = $1`, [r1, B.tenantId], /ROUTING_RULE_IMMUTABLE|row-level security/, "workspace immutable");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", name, priority, categories, "senderId") values ($1, $2, 'P', 20, '{BUSINESS_COMMUNICATION}', $3)`, [randomUUID(), A.tenantId, personal], /ROUTING_SENDER_NOT_SHARED/, "a personal sender can't be a rule's sender");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", name, priority, categories, "senderId") values ($1, $2, 'X', 21, '{BUSINESS_COMMUNICATION}', $3)`, [randomUUID(), A.tenantId, B.senderId], /ROUTING_SENDER_NOT_SHARED|foreign key/, "another workspace's sender");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", name, priority, categories, "senderId") values ($1, $2, 'X', 22, '{BUSINESS_COMMUNICATION}', $3)`, [randomUUID(), B.tenantId, B.senderId], /row-level security|ROUTING_SENDER_NOT_SHARED/, "another workspace's rule (its sender is invisible under RLS, and RLS refuses the row)");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", channel, name, priority, categories, "senderId") values ($1, $2, 'WHATSAPP', 'W', 23, '{BUSINESS_COMMUNICATION}', $3)`, [randomUUID(), A.tenantId, A.senderId], /p3_email_only/, "WhatsApp is a hook only");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", "fallbackPolicy", name, priority, categories, "senderId") values ($1, $2, 'CONFIRMED_FAILURE', 'F', 24, '{BUSINESS_COMMUNICATION}', $3)`, [randomUUID(), A.tenantId, A.senderId], /p3_no_fallback/, "fallback is a hook only");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", name, priority, categories, "senderId") values ($1, $2, 'C', 25, '{AUTHENTICATION}', $3)`, [randomUUID(), A.tenantId, A.senderId], /categories_check/, "tenant categories only");
    await refuse(`insert into "CommunicationRoutingRule" (id, "tenantId", name, priority, categories, "senderId", conditions) values ($1, $2, 'C', 26, '{BUSINESS_COMMUNICATION}', $3, '{"conditions": "x", "conditionLogic": "AND"}')`, [randomUUID(), A.tenantId, A.senderId], /conditions_check/, "conditions shape");
    // The priority key: a swap inside one transaction is fine; a duplicate fails when checked.
    const r2 = randomUUID();
    await insertRule(r2, 20);
    await rt.query(`update "CommunicationRoutingRule" set priority = 20 where id = $1`, [r1]);
    await rt.query(`update "CommunicationRoutingRule" set priority = 10 where id = $1`, [r2]);
    await rt.query(`set constraints "CommunicationRoutingRule_priority_key" immediate`);
    await rt.query(`set constraints "CommunicationRoutingRule_priority_key" deferred`);
    await rt.query("savepoint dup");
    await insertRule(randomUUID(), 10);
    await rejectsWith(rt.query(`set constraints "CommunicationRoutingRule_priority_key" immediate`), /priority_key|duplicate key/, "two live rules can't share a priority");
    await rt.query("rollback to savepoint dup");
    // Archive is final; an archived rule frees its priority.
    await rt.query(`update "CommunicationRoutingRule" set status = 'ARCHIVED', priority = null, "archivedAt" = now() where id = $1`, [r2]);
    await refuse(`update "CommunicationRoutingRule" set status = 'ACTIVE', priority = 10, "archivedAt" = null where id = $1`, [r2], /ROUTING_RULE_ARCHIVED/, "ARCHIVED is final");
    assert.deepEqual(await versions(r2), [1, 2, 3], "every change of the second rule recorded (insert, priority move, archive)");
    // Row security: another workspace sees nothing; no context sees nothing.
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [B.tenantId]);
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationRoutingRule"`)).rows[0].n, 0, "RLS hides A's rules from B");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationRoutingRuleVersion"`)).rows[0].n, 0, "RLS hides A's history from B");
    assert.equal((await rt.query(`update "CommunicationRoutingRule" set name = 'hijack' where id = $1`, [r1])).rowCount, 0, "B can't change A's rule");
    await rt.query(`select set_config('app.tenant_id', '', true)`);
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationRoutingRule"`)).rows[0].n, 0, "no workspace context, no rows");
    await rt.query("rollback");
  });
  // The outbox routing check (NOT VALID for old rows, enforced for new ones).
  const outbox = (reason: string | null, ruleId: string | null, version: number | null) => db.query(
    `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body, dispatcher, category, status, "acceptedAt", "updatedAt", "routingReason", "routingRuleId", "routingRuleVersion")
     values ($1, $2, 'EMAIL', 'x@example.org', 'x', 'COMM_SERVICE', 'MARKETING', 'SENT', now(), now(), $3, $4, $5)`, [randomUUID(), A.tenantId, reason, ruleId, version]);
  await db.query("begin");
  await outbox("RULE_MATCHED", "r", 1);
  await outbox("DEFAULT_NO_MATCH", null, null);
  await outbox(null, null, null);
  for (const [reason, rule, version] of [["RULE_MATCHED", null, null], ["EXPLICIT_CHOICE", "r", 1], ["RULE_MATCHED", "r", null], ["SOMETHING", null, null]] as const) {
    await db.query("savepoint o");
    await rejectsWith(outbox(reason, rule, version), /CommunicationOutbox_routing_check/, `outbox routing check refuses ${reason}/${rule}/${version}`);
    await db.query("rollback to savepoint o");
  }
  await db.query("rollback");
  const strategy = (await db.query(`select conname from pg_constraint where conrelid = 'public."MarketingCampaignVersion"'::regclass and conname like 'MarketingCampaignVersion_channel_strategy%' order by 1`)).rows.map(r => r.conname);
  assert.deepEqual(strategy, ["MarketingCampaignVersion_channel_strategy_p3", "MarketingCampaignVersion_channel_strategy_values"], "campaign channel strategy hook (EMAIL only in P3)");
  // Privileges: the app login reads and writes rules, only inserts and reads history.
  const can = async (table: string, privilege: string) => (await db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, privilege])).rows[0].ok;
  assert.deepEqual([await can("CommunicationRoutingRule", "UPDATE"), await can("CommunicationRoutingRuleVersion", "INSERT"), await can("CommunicationRoutingRuleVersion", "UPDATE"), await can("CommunicationRoutingRuleVersion", "DELETE")],
    [true, true, false, false], "app login: rules DML, history insert + read only");
  const rls = (await db.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('CommunicationRoutingRule', 'CommunicationRoutingRuleVersion') order by 1`)).rows;
  assert.deepEqual(rls.map(r => [r.relrowsecurity, r.relforcerowsecurity]), [[true, true], [true, true]], "row security enabled and forced");
  assert.equal((await db.query(`select count(*)::int as n from information_schema.role_table_grants where table_name in ('CommunicationRoutingRule', 'CommunicationRoutingRuleVersion') and grantee = 'PUBLIC'`)).rows[0].n, 0, "nothing for PUBLIC");
  console.log("database rules passed (restricted runtime login: version trigger, append-only history, archive-only, sender checks, hooks, priority key, RLS forced; outbox routing check; privileges)");
}

// ---------------------------------------------------------------------------------------------
// 3. The service in both ENFORCE_TENANT_RLS modes.
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "owner" | "restricted") {
  const label = `[${mode}]`;
  const tag = `${mode === "owner" ? "o" : "r"}${hex}`;
  const senders = await import("../src/lib/server/comm-senders");
  const routing = await import("../src/lib/server/comm-routing-rules");
  const intent = await import("../src/lib/server/comm-send-intent");
  const { withTransaction } = await import("../src/lib/db/transaction");
  senders.setSenderGate(null); // the real WP-A gate
  const A = await seedSendableTenant(db, { tenantId: `${P}_${tag}_a`, domain: `acme-${tag}.example` });
  const B = await seedSendableTenant(db, { tenantId: `${P}_${tag}_b`, domain: `beta-${tag}.example` });
  const x = await extend(db, A, tag);
  const adminA = fixtureAdmin(A);
  const adminB = fixtureAdmin(B);
  const staff = { id: x.staff, tenantId: A.tenantId, teamId: x.team, isTenantAdmin: false, isPlatformAdmin: false, isPartner: false, role: { permissions: { modules: { leads: "write", opportunities: "write" } } }, permissionTemplates: [] };
  const code = (pattern: string) => (error: unknown) => (error as { code?: string })?.code === pattern;
  const deps = { baseUrl: () => APP_URL, postalAddress: async () => "Acme Ltd, Pune" };
  const business = (lead: string | null, extra: Record<string, unknown> = {}) => ({
    category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Your enquiry", text: "Thanks for your enquiry.",
    // Final gate 2026-12-15: since review fix I-2 a send naming a record must go to that record's own email.
    recipients: [{ to: lead === x.lead1 ? "asha@example.org" : lead === x.lead2 ? "ravi@example.org" : "staff.tester@example.org", ...(lead ? { record: { entityType: "LEAD", entityId: lead } } : {}) }], ...extra,
  });
  const send = (user: typeof staff | ReturnType<typeof fixtureAdmin>, body: unknown) => intent.createSendIntent("INDIVIDUAL", { kind: "USER", user }, body, deps);
  const codeOf = (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error instanceof intent.SendIntentError ? error.code : `other:${error instanceof Error ? error.message : String(error)}`));
  const outboxOf = async (ref: string) => (await db.query(`select "senderIdentityId", "routingRuleId", "routingRuleVersion", "routingReason", "entryPoint" from "CommunicationOutbox" where id = $1`, [ref])).rows[0];
  const outboxCount = async () => (await db.query(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and dispatcher = 'COMM_SERVICE'`, [A.tenantId])).rows[0].n as number;

  // --- Rules through the service (audited, versioned).
  const r1 = await routing.createRoutingRule(adminA, { name: "Admissions team", categories: ["BUSINESS_COMMUNICATION"], conditions: [{ field: "owner.department", operator: "equals", value: "Admissions" }], senderId: x.admissions });
  assert.deepEqual([r1!.version, r1!.priority], [1, 10], `${label} rule 1 created`);
  const r2 = await routing.createRoutingRule(adminA, { name: "Workflow 1", categories: ["BUSINESS_COMMUNICATION", "MARKETING"], conditions: [{ field: "message.automationId", operator: "in", value: ["wf-1"] }], senderId: A.senderId });
  await assert.rejects(routing.createRoutingRule(staff, { name: "x", categories: ["BUSINESS_COMMUNICATION"], senderId: x.admissions }), code("FORBIDDEN"), "the WP-A gate refuses non-admins");
  await assert.rejects(routing.createRoutingRule(adminA, { name: "x", categories: ["TRANSACTIONAL"], senderId: x.admissions }), code("SENDER_CATEGORY_NOT_ALLOWED"));
  await assert.rejects(routing.createRoutingRule(adminA, { name: "x", categories: ["BUSINESS_COMMUNICATION"], senderId: B.senderId }), code("SENDER_NOT_FOUND"), "another workspace's sender");

  // --- The guarded send intent stores the decision.
  const routed = await send(staff, business(x.lead1));
  assert.deepEqual(await outboxOf(routed.messages[0].messageRef), { senderIdentityId: x.admissions, routingRuleId: r1!.id, routingRuleVersion: 1, routingReason: "RULE_MATCHED", entryPoint: "INDIVIDUAL" }, `${label} rule chose the sender; rule, version and reason stored`);
  // Explicit authorised choice wins over the rule; a refused explicit choice never falls back.
  const explicit = await send(adminA, business(x.lead1, { senderId: A.senderId }));
  assert.deepEqual(await outboxOf(explicit.messages[0].messageRef), { senderIdentityId: A.senderId, routingRuleId: null, routingRuleVersion: null, routingReason: "EXPLICIT_CHOICE", entryPoint: "INDIVIDUAL" }, `${label} explicit choice wins`);
  const before = await outboxCount();
  assert.equal(await codeOf(send(staff, business(x.lead1, { senderId: A.senderId }))), "SENDER_NOT_PERMITTED", `${label} refused explicit choice: no fallback to the rule or the default`);
  // No rule matches -> the permitted default (stored as DEFAULT_NO_MATCH); for staff the default isn't permitted -> SENDER_REQUIRED.
  const fallback = await send(adminA, business(x.lead2));
  assert.equal((await outboxOf(fallback.messages[0].messageRef)).routingReason, "DEFAULT_NO_MATCH", `${label} default when no rule matches`);
  assert.equal(await codeOf(send({ ...staff }, business(null))), "SENDER_REQUIRED", `${label} default not permitted for staff -> SENDER_REQUIRED`);
  // Rule version: an update bumps it and the next message names the new version.
  const updated = await routing.updateRoutingRule(adminA, r1!.id, { name: "Admissions (North)", expectedVersion: 1 });
  assert.equal(updated!.version, 2);
  await assert.rejects(routing.updateRoutingRule(adminA, r1!.id, { name: "stale", expectedVersion: 1 }), code("RULE_CHANGED"));
  const v2 = await send(staff, business(x.lead1));
  assert.equal((await outboxOf(v2.messages[0].messageRef)).routingRuleVersion, 2, `${label} the message names the rule version that chose it`);
  // A workflow routed by its automation id (the workflow may use that sender).
  const wf = await intent.createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: A.tenantId, automationId: "wf-1" }, business(null), deps);
  assert.deepEqual(await outboxOf(wf.messages[0].messageRef), { senderIdentityId: A.senderId, routingRuleId: r2!.id, routingRuleVersion: 1, routingReason: "RULE_MATCHED", entryPoint: "WORKFLOW" }, `${label} workflow routed by automation id`);
  // A drifted domain on the rule's sender blocks at resolve time (no other sender is tried).
  await db.query(`update "CommunicationDomain" set state = 'DRIFTED', "driftCodes" = '{DKIM_NOT_SUCCESS}' where id = $1`, [A.domainId]);
  const beforeDrift = await outboxCount();
  assert.equal(await codeOf(send(staff, business(x.lead1))), "DOMAIN_UNVERIFIED", `${label} drifted domain on the rule's sender blocks`);
  assert.equal(await outboxCount(), beforeDrift, "nothing written");
  await db.query(`update "CommunicationDomain" set state = 'VERIFIED', "driftCodes" = '{}' where id = $1`, [A.domainId]);
  // A rule whose sender the person may not use blocks (never the default): put rule 2's sender on rule 1.
  const swapped = await routing.updateRoutingRule(adminA, r1!.id, { senderId: A.senderId, expectedVersion: 2 });
  assert.equal(await codeOf(send(staff, business(x.lead1))), "SENDER_REQUIRED", `${label} rule sender not permitted -> SENDER_REQUIRED, no default`);
  await routing.updateRoutingRule(adminA, r1!.id, { senderId: x.admissions, expectedVersion: swapped!.version });
  assert.equal(await outboxCount(), before + 3, `${label} exactly the accepted sends wrote rows (default, version 2, workflow)`);

  // --- A portal's sign-in code (owner, 30 Dec 2026): Do not Email doesn't hold it back, at the intent or at claim.
  const rows = await import("../src/lib/server/comm-rows");
  const workflow = (key: string, options = {}) => intent.createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: A.tenantId, automationId: "wf-1" }, business(null, { recipients: [{ to: "asha@example.org" }], idempotencyKey: key }), deps, options);
  const atClaim = (ref: string) => withTransaction({ id: "", tenantId: A.tenantId }, async tx => {
    const row = await rows.lockTenantRow(tx, ref, A.tenantId, { skipLocked: false });
    const answer = await rows.tenantEligibility(tx, row!, {} as never);
    return answer.ok ? "OK" : answer.code;
  });
  const news = (await workflow(`portal.${tag}-news`)).messages[0].messageRef;
  assert.equal(await atClaim(news), "OK", `${label} other mail may go before the switch is on`);
  await db.query(`update "Lead" set "doNotEmail" = true where id = $1`, [x.lead1]);
  assert.equal(await codeOf(workflow(`portal.${tag}-more`)), "DO_NOT_EMAIL", `${label} other mail is refused`);
  assert.equal(await atClaim(news), "SUPPRESSED", `${label} and what waited is refused at claim`);
  const signIn = (await workflow(`portal-code.${tag}`, { signInCode: true })).messages[0].messageRef;
  assert.equal(await atClaim(signIn), "OK", `${label} the code goes out`);
  await db.query(`update "Lead" set "doNotEmail" = false where id = $1`, [x.lead1]);

  // --- Order, preview, history, isolation.
  const order = await routing.reorderRoutingRules(adminA, { order: [r2!.id, r1!.id] });
  assert.deepEqual(order!.order.map(o => o.id), [r2!.id, r1!.id]);
  const preview = await routing.previewRouting(adminA, { category: "BUSINESS_COMMUNICATION", entryPoint: "INDIVIDUAL", record: { entityType: "LEAD", entityId: x.lead1 }, actor: { type: "USER", userId: x.staff } });
  assert.equal(preview.result.ok && preview.result.sender.id, x.admissions, `${label} preview: staff on lead 1 -> admissions`);
  assert.deepEqual(preview.trace.map(t => [t.name, t.matched]), [["Workflow 1", false], ["Admissions (North)", true]]);
  const history = await routing.listRoutingRuleVersions(adminA, r1!.id);
  assert.deepEqual(history.versions.map(v => v.version), [5, 4, 3, 2, 1], `${label} every version kept (create, rename, sender, sender back, reorder)`);
  await assert.rejects(routing.updateRoutingRule(adminB, r1!.id, { name: "x", expectedVersion: 5 }), code("RULE_NOT_FOUND"), "B can't change A's rule");
  await assert.rejects(routing.archiveRoutingRule(adminB, r1!.id), code("RULE_NOT_FOUND"));
  assert.equal((await routing.listRoutingRulesForAdmin(adminB)).rules.length, 0, "B sees none of A's rules");
  // --- Archiving a sender turns its rules off (audited); no rules + no default -> SENDER_REQUIRED.
  await senders.archiveSender(adminA, x.admissions);
  assert.equal((await db.query(`select status from "CommunicationRoutingRule" where id = $1`, [r1!.id])).rows[0].status, "DISABLED", `${label} rule turned off with its sender`);
  await routing.archiveRoutingRule(adminA, r2!.id);
  await db.query(`delete from "CommunicationSenderDefault" where "tenantId" = $1 and category = 'BUSINESS_COMMUNICATION'`, [A.tenantId]);
  assert.equal(await codeOf(send(adminA, business(x.lead2))), "SENDER_REQUIRED", `${label} no rule and no default -> SENDER_REQUIRED`);
  const resolution = await withTransaction({ id: A.adminUserId, tenantId: A.tenantId }, tx => senders.resolveSenderWithRoutingNow(tx, { tenantId: A.tenantId, channel: "EMAIL", category: "BUSINESS_COMMUNICATION", actor: { kind: "USER", userId: A.adminUserId, isTenantAdmin: true } }));
  assert.deepEqual([resolution.resolution, resolution.decision.reason], [{ ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" }, "DEFAULT_NO_RULES"]);
  // Audit: one row per write, in the workspace's log.
  const audit = (await db.query(`select action, count(*)::int as n from "AuditLog" where "tenantId" = $1 and action like 'COMMUNICATION_ROUTING%' group by action order by action collate "C"`, [A.tenantId])).rows;
  assert.deepEqual(audit, [
    { action: "COMMUNICATION_ROUTING_RULES_DISABLED", n: 1 },
    { action: "COMMUNICATION_ROUTING_RULES_REORDERED", n: 1 },
    { action: "COMMUNICATION_ROUTING_RULE_ARCHIVED", n: 1 },
    { action: "COMMUNICATION_ROUTING_RULE_CREATED", n: 2 },
    { action: "COMMUNICATION_ROUTING_RULE_UPDATED", n: 3 },
  ], `${label} audited`);
  console.log(`service checks passed (${mode === "owner" ? "ENFORCE_TENANT_RLS=false, owner pool" : "ENFORCE_TENANT_RLS=true, restricted runtime pool"})`);
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  const storage = mkdtempSync(join(scratch(), "p3j-storage-"));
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

    const pre = buildTree(false);
    const boot = migrate(pre, pw.old, urlFor(names.app, pw.old, names.db), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: names.other, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    const up = buildTree(true);
    const upgrade = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(upgrade.status, 0, `0201 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0201 keeps the database HARDENED");
    assert.ok(after.check20 && after.check20.startsWith("ok"), `check 20 present and passing: ${after.check20}`);
    const again = migrate(up, pw.app, urlFor(names.owner, pw.owner, names.db), true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    assert.equal(hardened().last, "HARDENED", "still HARDENED after the rerun");
    console.log(`migration 0201: applied by the non-superuser owner, HARDENED kept (check-db-roles.sql incl. check 20: "${after.check20}"), rerun skipped`);

    await withClient(urlFor(null, null, names.db), async db => {
      for (const table of ["CommunicationRoutingRule", "CommunicationRoutingRuleVersion"]) {
        assert.equal((await db.query(`select pg_get_userbyid(relowner) as o from pg_class where relname = $1`, [table])).rows[0].o, names.owner, `${table} owned by the migration owner`);
      }
      const body = readFileSync(join(ROOT, "migrations", MIGRATION), "utf8");
      await db.query("begin");
      await db.query(`set local role "${names.owner}"`);
      await db.query(body);
      await db.query("rollback");
      console.log("0201 body re-runs as the owner without error (idempotent)");
      await createRuntimeLogin(db);
      await databaseChecks(db);
    });

    process.env.DATABASE_URL = urlFor(names.app, pw.app, names.db);
    assertTarget(process.env.DATABASE_URL);
    process.env.ENFORCE_TENANT_RLS = "false";
    delete process.env.TENANT_DATABASE_URL;
    delete process.env.REDIS_URL;
    Object.assign(process.env, { FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: storage, APP_URL, NEXT_PUBLIC_APP_URL: APP_URL, JWT_SECRET: process.env.JWT_SECRET || randomBytes(32).toString("hex"), COMM_CLICK_TRACKING: "off" });
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "p3j", keys: { p3j: randomBytes(32) } }));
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
    console.log("PASS: 0201 applied by the non-superuser owner after hardening (HARDENED incl. check 20, rerun skipped, body re-runnable); database rules as a restricted login; service and guarded send intent in both ENFORCE_TENANT_RLS modes (rule / explicit / default / SENDER_REQUIRED, rule id + version + reason on the outbox, drifted domain and unpermitted rule sender block, workflow routed by automation id, versions, reorder, preview, audit, isolation). Nothing sent. No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like $1)::int as dbs, (select count(*) from pg_roles where rolname like $1)::int as roles`, [`${P}%`]).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
