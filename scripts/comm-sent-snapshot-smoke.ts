// Communications P2 WP-K: migration 0185 and the sent-snapshot service on a generated PostgreSQL 16
// database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE cluster; never production,
// never DATABASE_URL's database, never real S3). Storage is the LOCAL filesystem driver under
// WPK_STORAGE_ROOT (a scratch folder this script empties of its own files).
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55601/postgres PSQL_PATH=.../psql \
//   WPK_STORAGE_ROOT=/scratch/wpk-files npx tsx scripts/comm-sent-snapshot-smoke.ts
//
// 1. The chain below 0185 is bootstrapped by a superuser app login (crm_app, as before the restricted
//    login release) with BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql, hardened with
//    deploy/vps/sql/harden-db-roles.sql (fresh restricted crm_app with BYPASSRLS, crm_owner without),
//    then 0185 is applied by db-migrate-local.js --upgrade as the NON-superuser owner. Still HARDENED;
//    a rerun skips 0185. Every URL handed to the runner is built here and asserted (loopback, the
//    generated database, the expected login).
// 2. Schema checks: forced RLS, ownership, explicit grants (PUBLIC none, crm_app SELECT/INSERT/UPDATE),
//    constraints (key layout, attachments = 0, no AUTHENTICATION), immutability, forward-only state,
//    expiry only earlier, delete only DELETED rows, truncate refused, functions SECURITY INVOKER.
// 3. Row security through a generated restricted runtime login (NOBYPASSRLS, DML grants like
//    scripts/db-setup-tenant-role-local.js): own workspace only, no tenant = nothing, foreign insert
//    refused; the migration owner sees nothing either (FORCE).
// 4. The service in BOTH modes (ENFORCE_TENANT_RLS=false: owner pool = hardened crm_app; true: tenant
//    work on the restricted runtime login): write, idempotent rewrite, conflict, attachment refusal,
//    audited admin read, cross-tenant NOT_FOUND, tampered file -> INTEGRITY_FAILED, expiry ->
//    UNAVAILABLE, retention batch deletes files and marks rows, rerun is a no-op, workspace erase.
// 5. G5 sealing (owner decision 13 Dec): the stored object bytes are a v2 envelope with no plaintext,
//    the row hash is over the plaintext, a flipped byte / a forged seal / another workspace's object
//    fail closed, the G5 rewrap job (rewrapSecrets, object-store location) moves every snapshot to a
//    new key, reads work with the old key removed, and the SecretAccess log holds no content.
//    WPK_EXCLUDE_FROM=0180 leaves out other agents' in-progress migrations 0180-0184.
// Everything generated is dropped at the end and the leftover count is printed.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { Client } from "pg";
import { ciDisposablePortAllowed } from "./lib/ci-disposable-port";

const PSQL = process.env.PSQL_PATH || "psql";
const ROOT = resolve(__dirname, "..");
const MIGRATION = "0185_communication_sent_snapshots.sql";
const hex = randomBytes(4).toString("hex");
const DB = `wpk_${hex}`;
const OTHER_DB = `wpk_${hex}_other`;
const names = { app: "crm_app", owner: "crm_owner", boot: "crm_bootstrap", admin: "crm_admin", runtime: `wpk_${hex}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const KEY_A = randomBytes(32);
const KEY_B = randomBytes(32);
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
const trees: string[] = [];

function scratch() {
  const root = process.env.WPK_STORAGE_ROOT;
  if (!root) throw new Error("Set WPK_STORAGE_ROOT to a scratch folder (local storage driver root).");
  return resolve(root);
}

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this smoke in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55600 && port <= 55609) && !ciDisposablePortAllowed(port)) throw new Error("Only the disposable WP-K cluster ports 55600-55609 are allowed.");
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
function assertGeneratedUrl(value: string, user: string) {
  const url = new URL(value);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "loopback only");
  assert.equal(url.port, adminBaseUrl().port, "the disposable cluster's port");
  assert.equal(url.pathname, `/${DB}`, "the generated database only");
  assert.equal(decodeURIComponent(url.username), user, `login ${user}`);
}

function buildTree(maxExclusive: string, label: string) {
  const dir = mkdtempSync(join(scratch(), `..`, `wpk-tree-${label}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    // WPK_EXCLUDE_FROM=0180 leaves out other agents' in-progress migrations (0180..0184) if they don't apply yet.
    const excluded = process.env.WPK_EXCLUDE_FROM && file >= process.env.WPK_EXCLUDE_FROM && file < "0185";
    if (file.endsWith(".sql") && file < maxExclusive && !excluded) copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appUrl: string, direct: string, upgrade: boolean) {
  assertGeneratedUrl(appUrl, names.app);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: appUrl,
      DIRECT_DATABASE_URL: direct,
      BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql",
      PSQL_PATH: PSQL,
      TENANT_DATABASE_URL: "",
      ENFORCE_TENANT_RLS: "false",
      REDIS_URL: "",
    },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}
function psqlFile(file: string, vars: Record<string, string>, preamble = "") {
  const args = [urlFor(null, null, DB), "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([k, v]) => ["-v", `${k}=${v}`]), "-f", "-"];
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
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${(error as { code?: string }).code ?? ""} ${error.message}` : String(error)), label);
}

const KEY = (tenant: string, id: string) => `tenants/${tenant}/comm-snapshots/2026/12/${id}.enc`;
const SHA = "a".repeat(64);
function insertRow(db: Client, row: { id: string; tenant: string; message: string; category?: string; key?: string; attachments?: number; encryption?: string }) {
  return db.query(
    `insert into "CommunicationSentSnapshot" (id, "tenantId", "messageRef", category, "storageKey", "storageDriver", sha256, "byteSize", "expiresAt", "attachmentCount", "contentEncryption", "contentKeyId")
     values ($1, $2, $3, $4, $5, 'local', $6, 10, now() + interval '2 years', $7, $8, 'kx')`,
    [row.id, row.tenant, row.message, row.category ?? "MARKETING", row.key ?? KEY(row.tenant, row.id), SHA, row.attachments ?? 0, row.encryption ?? "G5_V2"],
  );
}

async function schemaChecks(db: Client) {
  const table = (await db.query(`select pg_get_userbyid(relowner) as owner, relrowsecurity as rls, relforcerowsecurity as force from pg_class where oid = 'public."CommunicationSentSnapshot"'::regclass`)).rows[0];
  assert.deepEqual(table, { owner: names.owner, rls: true, force: true }, "owned by the migration owner, RLS enabled and forced");
  const priv = (role: string, p: string) => db.query(`select has_table_privilege($1, 'public."CommunicationSentSnapshot"', $2) as ok`, [role, p]).then(r => r.rows[0].ok as boolean);
  for (const p of ["SELECT", "INSERT", "UPDATE"]) assert.equal(await priv(names.app, p), true, `crm_app ${p}`);
  const acl = (await db.query(`select coalesce(array_to_string(relacl, ','), '') as acl from pg_class where oid = 'public."CommunicationSentSnapshot"'::regclass`)).rows[0].acl as string;
  assert.doesNotMatch(acl, /(^|,)=[a-zA-Z]/, "PUBLIC holds no privilege");
  assert.match(acl, new RegExp(`${names.app}=[a-zA-Z]*a[a-zA-Z]*r[a-zA-Z]*w`), "explicit crm_app grant (insert, select, update)");

  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ('wpk_s1', 'S1', now())`);
  const id = "Schema0000000000000001";
  await insertRow(db, { id, tenant: "wpk_s1", message: "m1" });
  await rejectsWith(insertRow(db, { id: "Schema0000000000000002", tenant: "wpk_s1", message: "m1" }), /tenant_message_key/, "one snapshot per message");
  await rejectsWith(insertRow(db, { id: "Schema0000000000000003", tenant: "wpk_s1", message: "m3", attachments: 1 }), /check constraint/, "attachments pinned to 0");
  await rejectsWith(insertRow(db, { id: "Schema0000000000000004", tenant: "wpk_s1", message: "m4", category: "AUTHENTICATION" }), /check constraint/, "no AUTHENTICATION snapshots");
  await rejectsWith(insertRow(db, { id: "Schema0000000000000008", tenant: "wpk_s1", message: "m8", encryption: "NONE" }), /check constraint/, "only G5_V2 (sealed) objects");
  await db.query(`update "CommunicationSentSnapshot" set "contentKeyId" = 'ky' where id = $1`, [id]); // the rewrap may move the key id
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set "contentEncryption" = 'NONE' where id = $1`, [id]), /check constraint|COMM_SNAPSHOT_IMMUTABLE/, "encryption format can't be dropped");
  await rejectsWith(insertRow(db, { id: "Schema0000000000000005", tenant: "wpk_s1", message: "m5", key: KEY("wpk_other", "Schema0000000000000005") }), /key_layout/, "key under the owner's prefix");
  await rejectsWith(insertRow(db, { id: "Schema0000000000000006", tenant: "wpk_s1", message: "m6", key: KEY("wpk_s1", "Schema0000000000000099") }), /key_layout/, "key named after the row");
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set sha256 = $2 where id = $1`, [id, "b".repeat(64)]), /COMM_SNAPSHOT_IMMUTABLE/, "hash immutable");
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set "tenantId" = 'x' where id = $1`, [id]), /COMM_SNAPSHOT_IMMUTABLE/, "owner immutable");
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set "expiresAt" = "expiresAt" + interval '1 day' where id = $1`, [id]), /COMM_SNAPSHOT_EXPIRY_EXTENDED/, "expiry never extended");
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set state = 'STORED' where id = $1`, [id]), /stored_has_time/, "STORED needs storedAt");
  await db.query(`update "CommunicationSentSnapshot" set state = 'STORED', "storedAt" = now() where id = $1`, [id]);
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set state = 'PENDING' where id = $1`, [id]), /COMM_SNAPSHOT_STATE_REFUSED/, "state never moves back");
  await rejectsWith(db.query(`update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now() where id = $1`, [id]), /COMM_SNAPSHOT_STATE_REFUSED/, "STORED -> DELETED skips the claim");
  await rejectsWith(db.query(`delete from "CommunicationSentSnapshot" where id = $1`, [id]), /COMM_SNAPSHOT_DELETE_REFUSED/, "a row with a live object can't be deleted");
  await rejectsWith(db.query(`truncate "CommunicationSentSnapshot"`), /COMM_SNAPSHOT_TRUNCATE_REFUSED/, "truncate refused");
  await db.query(`update "CommunicationSentSnapshot" set state = 'DELETING', "deleteClaimedAt" = now() where id = $1`, [id]);
  await db.query(`update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now() where id = $1`, [id]);
  await db.query(`delete from "CommunicationSentSnapshot" where id = $1`, [id]);
  // No foreign key to Tenant: removing the workspace keeps rows (the job must still delete objects).
  await insertRow(db, { id: "Schema0000000000000007", tenant: "wpk_s1", message: "m7" });
  await db.query(`delete from "Tenant" where id = 'wpk_s1'`);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where "tenantId" = 'wpk_s1'`)).rows[0].n, 1, "rows outlive the workspace");
  await db.query(`update "CommunicationSentSnapshot" set state = 'DELETING', "deleteClaimedAt" = now() where "tenantId" = 'wpk_s1'`);
  await db.query(`update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now() where "tenantId" = 'wpk_s1'`);
  await db.query(`delete from "CommunicationSentSnapshot" where "tenantId" = 'wpk_s1'`);

  const functions = (await db.query(`select proname, prosecdef, array_to_string(proconfig, ',') as config, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname like 'comm_sent_snapshot_%' order by 1`)).rows;
  assert.equal(functions.length, 2);
  for (const fn of functions) {
    assert.equal(fn.prosecdef, false, `${fn.proname} is SECURITY INVOKER`);
    assert.match(fn.config ?? "", /search_path=/, `${fn.proname} has a fixed search_path`);
    assert.equal(fn.public_exec, false, `${fn.proname}: EXECUTE revoked from PUBLIC`);
  }
  const triggers = (await db.query(`select tgname, tgenabled from pg_trigger where tgrelid = 'public."CommunicationSentSnapshot"'::regclass and not tgisinternal order by 1`)).rows;
  assert.deepEqual(triggers.map(t => t.tgenabled), ["A", "A"], "triggers ENABLE ALWAYS");
}

async function rlsChecks(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  // As scripts/db-setup-tenant-role-local.js does for the restricted runtime login.
  await admin.query(`grant connect on database "${DB}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
  await admin.query(`insert into "Tenant" (id, name, "updatedAt") values ('wpk_r1', 'R1', now()), ('wpk_r2', 'R2', now())`);
  await insertRow(admin, { id: "RlsCheck00000000000001", tenant: "wpk_r1", message: "r1" });
  await insertRow(admin, { id: "RlsCheck00000000000002", tenant: "wpk_r2", message: "r2" });

  const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
  assertGeneratedUrl(runtimeUrl, names.runtime);
  await withClient(runtimeUrl, async rt => {
    const role = (await rt.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`)).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
    const visible = async (tenant: string) => {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      const rows = (await rt.query(`select "tenantId" from "CommunicationSentSnapshot" where "tenantId" like 'wpk_r%' order by 1`)).rows.map(r => r.tenantId);
      await rt.query("rollback");
      return rows;
    };
    assert.deepEqual(await visible("wpk_r1"), ["wpk_r1"], "own workspace only");
    assert.deepEqual(await visible("wpk_r2"), ["wpk_r2"]);
    assert.deepEqual(await visible(""), [], "no tenant = nothing");
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', 'wpk_r1', true)`);
    await rejectsWith(insertRow(rt as unknown as Client, { id: "RlsCheck00000000000003", tenant: "wpk_r2", message: "r3" }), /row-level security/, "foreign insert refused");
    await rt.query("rollback");
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', 'wpk_r1', true)`);
    const moved = await rt.query(`update "CommunicationSentSnapshot" set "lastErrorCode" = 'X' where "tenantId" = 'wpk_r2'`);
    assert.equal(moved.rowCount, 0, "foreign update touches nothing");
    await rt.query("rollback");
  });
  await withClient(urlFor(names.owner, pw.owner, DB), async owner => {
    const n = (await owner.query(`select count(*)::int as n from "CommunicationSentSnapshot"`)).rows[0].n;
    assert.equal(n, 0, "FORCE: the migration owner sees nothing without a tenant");
  });
  await admin.query(`update "CommunicationSentSnapshot" set state = 'DELETING', "deleteClaimedAt" = now() where "tenantId" like 'wpk_r%'`);
  await admin.query(`update "CommunicationSentSnapshot" set state = 'DELETED', "deletedAt" = now() where "tenantId" like 'wpk_r%'`);
  await admin.query(`delete from "CommunicationSentSnapshot" where "tenantId" like 'wpk_r%'`);
}

function snapshotInput(tenantId: string, messageRef: string, subject = "Admissions open") {
  return {
    tenantId,
    messageRef,
    category: "MARKETING" as const,
    record: { entityType: "LEAD" as const, entityId: "lead_wpk" },
    subject,
    html: `<p>Hello</p><a href="https://crm.test/u/tok">Unsubscribe</a>`,
    text: "Hello\nhttps://crm.test/u/tok",
    headers: { from: "Acme <a@acme.test>", to: ["lead@example.test"], replyTo: ["office@acme.test"], listUnsubscribe: "<https://crm.test/u/tok>", listUnsubscribePost: "List-Unsubscribe=One-Click" },
    compliance: { unsubscribe: "ONE_CLICK" as const, footerText: "Acme, 1 Main St", consentBasis: "CONSENT" },
  };
}

async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const svc = await import("../src/lib/server/comm-sent-snapshots");
  const fmt = await import("../src/lib/communication-snapshots/format");
  const tA = `wpk_a_${mode}`;
  const tB = `wpk_b_${mode}`;
  const role = `wpk_role_${mode}`;
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'A', now()), ($2, 'B', now())`, [tA, tB]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Admin', '{"modules":{"admin":"full"}}', now())`, [role]);
  for (const [user, tenant] of [[`u_a_${mode}`, tA], [`u_b_${mode}`, tB]]) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'U', 'x', $4, now())`, [user, tenant, `${user}@test.invalid`, role]);
  }
  const adminA = { id: `u_a_${mode}`, tenantId: tA, isTenantAdmin: true };
  const adminB = { id: `u_b_${mode}`, tenantId: tB, isTenantAdmin: true };
  const code = async (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof fmt.SnapshotError ? e.code : `other:${e instanceof Error ? e.message : String(e)}`));

  if (mode === "true") {
    // Proof that tenant work really runs on the restricted runtime login in this mode.
    await db.query(`revoke insert on public."CommunicationSentSnapshot" from "${names.runtime}"`);
    assert.match(await code(svc.writeSentSnapshot(snapshotInput(tA, "msg_probe"))), /permission denied/, "ENFORCE=true writes through the runtime login");
    await db.query(`grant insert on public."CommunicationSentSnapshot" to "${names.runtime}"`);
  }
  const first = await svc.writeSentSnapshot(snapshotInput(tA, "msg_1"));
  assert.equal(first.created, true);
  const file = join(scratch(), first.storageKey);
  assert.ok(existsSync(file), "object written by the local driver under the tenant prefix");
  assert.match(first.storageKey, new RegExp(`^tenants/${tA}/comm-snapshots/\\d{4}/\\d{2}/[A-Za-z0-9_-]{24}\\.enc$`));
  // Nothing plaintext reaches storage: the object on disk is a G5 v2 envelope under the current key.
  const onDisk = readFileSync(file).toString("utf8");
  assert.match(onDisk, /^v2:wpka:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/, "stored object is a v2 envelope");
  for (const needle of ["Admissions open", "lead@example.test", "Hello", "crm.test", "Acme", tA, "msg_1", "MARKETING", "{\""]) assert.ok(!onDisk.includes(needle), `no plaintext in the stored object (${needle.length} chars)`);
  const row = (await db.query(`select state, sha256, "byteSize", "storageDriver", "contentEncryption", "contentKeyId", "expiresAt" = "createdAt" + interval '2 years' as two_years from "CommunicationSentSnapshot" where id = $1`, [first.snapshotId])).rows[0];
  assert.deepEqual(row, { state: "STORED", sha256: first.sha256, byteSize: first.byteSize, storageDriver: "local", contentEncryption: "G5_V2", contentKeyId: "wpka", two_years: true });
  assert.notEqual(fmt.sha256Hex(readFileSync(file)), first.sha256, "the row hash is over the plaintext, not the stored ciphertext");
  const again = await svc.writeSentSnapshot(snapshotInput(tA, "msg_1"));
  assert.deepEqual([again.created, again.snapshotId], [false, first.snapshotId], "idempotent per message");
  assert.equal(await code(svc.writeSentSnapshot(snapshotInput(tA, "msg_1", "Edited"))), "SNAPSHOT_CONFLICT");
  assert.equal(await code(svc.writeSentSnapshot({ ...snapshotInput(tA, "msg_att"), attachments: [{ fileId: "f" }] })), "ATTACHMENTS_DISABLED");
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where "messageRef" = 'msg_att'`)).rows[0].n, 0);
  const sameRefB = await svc.writeSentSnapshot(snapshotInput(tB, "msg_1", "B subject"));
  assert.notEqual(sameRefB.snapshotId, first.snapshotId, "same message id in another workspace is a different snapshot");

  const auditsBefore = (await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_SNAPSHOT_VIEWED' and "tenantId" = $1`, [tA])).rows[0].n;
  const read = await svc.readSentSnapshot(adminA, { snapshotId: first.snapshotId });
  assert.equal(read.available, true);
  if (read.available) {
    assert.equal(read.content.subject, "Admissions open");
    assert.ok(!JSON.stringify(read.content).includes("crm.test/u/tok"), "unsubscribe token not exposed to the viewer");
  }
  const audit = (await db.query(`select "userId", "entityId", after from "AuditLog" where action = 'COMMUNICATION_SNAPSHOT_VIEWED' and "tenantId" = $1 order by "createdAt" desc limit 1`, [tA])).rows[0];
  assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_SNAPSHOT_VIEWED' and "tenantId" = $1`, [tA])).rows[0].n, auditsBefore + 1, "read audited");
  assert.deepEqual([audit.userId, audit.entityId, audit.after.outcome], [adminA.id, first.snapshotId, "VIEWED"]);
  assert.equal(await code(svc.readSentSnapshot(adminB, { snapshotId: first.snapshotId })), "SNAPSHOT_NOT_FOUND", "cross-tenant");
  const readB = await svc.readSentSnapshot(adminB, { messageRef: "msg_1" });
  assert.ok(readB.available && readB.content.subject === "B subject", "B reads only its own");
  const dispatch = await svc.readSentSnapshotForDispatch({ tenantId: tA, messageRef: "msg_1" });
  assert.equal(dispatch.sha256, first.sha256);

  // Tamper with the stored ciphertext: decrypt fails closed, never served.
  const original = readFileSync(file);
  const flipped = Buffer.from(original);
  flipped[flipped.length - 3] = flipped[flipped.length - 3] === 0x41 ? 0x42 : 0x41;
  writeFileSync(file, flipped);
  const tampered = await svc.readSentSnapshot(adminA, { snapshotId: first.snapshotId });
  assert.deepEqual([tampered.available, !tampered.available && tampered.reason], [false, "DECRYPT_FAILED"]);
  assert.equal(await code(svc.readSentSnapshotForDispatch({ tenantId: tA, messageRef: "msg_1" })), "SNAPSHOT_INTEGRITY_FAILED");
  // A validly sealed object with different plaintext: decrypts, then the plaintext hash catches it.
  const enc = await import("../src/lib/server/secret-encryption");
  const rowIds = { id: first.snapshotId, tenantId: tA, messageRef: "msg_1" };
  const forged = fmt.serializeSnapshot(fmt.buildSnapshotDocument(snapshotInput(tA, "msg_1", "Forged"))).bytes.toString("utf8");
  writeFileSync(file, enc.sealSecretV2(forged, svc.snapshotSecretContext(rowIds)));
  const forgedRead = await svc.readSentSnapshot(adminA, { snapshotId: first.snapshotId });
  assert.deepEqual([forgedRead.available, !forgedRead.available && forgedRead.reason], [false, "INTEGRITY_FAILED"]);
  // Another workspace's object at B's key (same message id): wrong AAD, fails closed.
  const fileB = join(scratch(), sameRefB.storageKey);
  const originalB = readFileSync(fileB);
  writeFileSync(fileB, original);
  const crossed = await svc.readSentSnapshot(adminB, { messageRef: "msg_1" });
  assert.deepEqual([crossed.available, !crossed.available && crossed.reason], [false, "DECRYPT_FAILED"], "A's object can't be opened as B's");
  writeFileSync(fileB, originalB);
  writeFileSync(file, original);
  assert.equal((await svc.readSentSnapshot(adminA, { snapshotId: first.snapshotId })).available, true, "restored original opens again");

  if (mode === "true") {
    // G5 rotation: the generic rewrap job (registry object-store location) moves the objects to the new key.
    const keyrings = await import("../src/lib/server/secret-keyring");
    const rewrap = await import("../src/lib/server/secret-rewrap");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "wpkb", keys: { wpka: KEY_A, wpkb: KEY_B } }));
    const only = { audit: false, pauseMs: 0, purposes: ["comm_snapshot.content"] };
    const dry = (await rewrap.rewrapSecrets({ ...only, dryRun: true })).entries;
    assert.equal(dry.length, 1);
    assert.deepEqual([dry[0].values, dry[0].rewrapped], [{ wpka: 2 }, 2], "dry run: 2 live snapshots under the old key");
    const applied = (await rewrap.rewrapSecrets(only)).entries[0];
    assert.deepEqual([applied.rewrapped, applied.rowsUpdated, applied.raced, applied.failed.length], [2, 2, 0, 0]);
    assert.match(readFileSync(file).toString("utf8"), /^v2:wpkb:/, "object re-sealed under the new key");
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where state = 'STORED' and "contentKeyId" <> 'wpkb'`)).rows[0].n, 0);
    const clean = (await rewrap.rewrapSecrets({ ...only, dryRun: true })).entries[0];
    assert.deepEqual([clean.values, clean.rewrapped], [{ wpkb: 2 }, 0], "clean dry run after the real run");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "wpkb", keys: { wpkb: KEY_B } }));
    assert.equal((await svc.readSentSnapshot(adminA, { snapshotId: first.snapshotId })).available, true, "readable after the old key is retired");
    assert.equal((await svc.readSentSnapshot(adminB, { messageRef: "msg_1" })).available, true);
  }

  // Retention: 5 expired + 1 live in A, batch of 2.
  const expired: string[] = [];
  for (let i = 0; i < 5; i += 1) expired.push((await svc.writeSentSnapshot(snapshotInput(tA, `old_${i}`))).storageKey);
  const live = await svc.writeSentSnapshot(snapshotInput(tA, "live"));
  await db.query(`update "CommunicationSentSnapshot" set "expiresAt" = "createdAt" where "tenantId" = $1 and "messageRef" like 'old_%'`, [tA]);
  const expiredView = await svc.readSentSnapshot(adminA, { messageRef: "old_0" });
  assert.deepEqual([expiredView.available, !expiredView.available && expiredView.reason], [false, "EXPIRED"], "expired shows unavailable before the job runs");
  // The job is cross-tenant: other generated rows from the earlier mode may be due too; count only ours.
  const run = await svc.processSentSnapshotRetention({ batchSize: 2, maxBatches: 10 });
  assert.ok(run.deleted >= 5 && run.failed === 0, `retention deleted ${run.deleted}`);
  for (const key of expired) assert.ok(!existsSync(join(scratch(), key)), "expired object deleted");
  assert.ok(existsSync(join(scratch(), live.storageKey)), "live object kept");
  const states = (await db.query(`select state, count(*)::int as n from "CommunicationSentSnapshot" where "tenantId" = $1 group by 1 order by 1`, [tA])).rows;
  assert.deepEqual(states, [{ state: "DELETED", n: 5 }, { state: "STORED", n: 2 }]);
  assert.deepEqual(await svc.processSentSnapshotRetention({ batchSize: 2 }), { claimed: 0, deleted: 0, failed: 0, batches: 0 }, "rerun is a no-op");
  const gone = await svc.readSentSnapshot(adminA, { messageRef: "old_1" });
  assert.deepEqual([gone.available, !gone.available && gone.reason], [false, "EXPIRED"]);

  // Workspace erase: B only.
  assert.equal(await svc.expireTenantSentSnapshots(tB), 1);
  const erase = await svc.processSentSnapshotRetention({});
  assert.equal(erase.deleted, 1);
  assert.ok(!existsSync(join(scratch(), sameRefB.storageKey)));
  assert.ok(existsSync(join(scratch(), live.storageKey)), "A untouched by B's erase");

  // Leave nothing behind: expire and delete A's remaining snapshots too.
  await svc.expireTenantSentSnapshots(tA);
  await svc.processSentSnapshotRetention({});
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationSentSnapshot" where state <> 'DELETED'`)).rows[0].n, 0);
  console.log(`service checks passed (ENFORCE_TENANT_RLS=${mode})`);
}

async function main() {
  const storage = scratch();
  mkdirSync(storage, { recursive: true });
  // Only this script's own prefixes (generated tenant ids start with wpk_).
  if (existsSync(join(storage, "tenants"))) for (const dir of readdirSync(join(storage, "tenants"))) if (dir.startsWith("wpk_")) rmSync(join(storage, "tenants", dir), { recursive: true, force: true });
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    const existingRoles = (await admin.query(`select rolname from pg_roles where rolname = any($1)`, [Object.values(names)])).rows;
    if (existingRoles.length) throw new Error("This cluster already has crm_* roles: use a fresh disposable cluster.");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map(row => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${OTHER_DB}"`);
    createdDatabases.push(OTHER_DB);
    await admin.query(`create database "${DB}" owner "${names.app}"`);
    createdDatabases.push(DB);

    const pre = buildTree("0185", "pre");
    const boot = migrate(pre, urlFor(names.app, pw.old, DB), urlFor(names.app, pw.old, DB), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-2000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: OTHER_DB, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    assert.equal(hardened().last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");
    const appRole = (await admin.query("select rolsuper, rolbypassrls from pg_roles where rolname = $1", [names.app])).rows[0];
    assert.deepEqual(appRole, { rolsuper: false, rolbypassrls: true }, "hardened crm_app: not superuser, BYPASSRLS (D5)");

    const up = buildTree("0186", "up");
    const ownerUrl = urlFor(names.owner, pw.owner, DB);
    assertGeneratedUrl(ownerUrl, names.owner);
    const upgrade = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(upgrade.status, 0, `0185 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    if (after.failures.length) {
      const missing = await admin.query(`select 1`).then(() => withClient(urlFor(null, null, DB), db => db.query(
        `select c.relname, has_table_privilege($1, c.oid, 'SELECT') s, has_table_privilege($1, c.oid, 'INSERT') i, has_table_privilege($1, c.oid, 'UPDATE') u, has_table_privilege($1, c.oid, 'DELETE') d
           from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p')
            and not (has_table_privilege($1, c.oid, 'SELECT') and has_table_privilege($1, c.oid, 'INSERT') and has_table_privilege($1, c.oid, 'UPDATE') and has_table_privilege($1, c.oid, 'DELETE'))`, [names.app])));
      console.error(`tables without full app DML: ${JSON.stringify(missing.rows)}`);
    }
    assert.deepEqual(after.failures, []);
    assert.equal(after.last, "HARDENED", "0185 keeps the database HARDENED");
    const again = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    console.log("0185 applied by the non-superuser owner; still HARDENED; rerun skipped");

    await withClient(urlFor(null, null, DB), async db => {
      await schemaChecks(db);
      await rlsChecks(db);
    });
    console.log("schema + RLS checks passed");

    const appUrl = urlFor(names.app, pw.app, DB);
    const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
    assertGeneratedUrl(appUrl, names.app);
    assertGeneratedUrl(runtimeUrl, names.runtime);
    process.env.DATABASE_URL = appUrl;
    process.env.TENANT_DATABASE_URL = runtimeUrl;
    process.env.FILE_STORAGE_DRIVER = "local";
    process.env.FILE_STORAGE_ROOT = storage;
    delete process.env.FILE_STORAGE_S3_BUCKET;
    const keyrings = await import("../src/lib/server/secret-keyring");
    keyrings.setSecretKeyringForProcess(keyrings.explicitSecretKeyring({ current: "wpka", keys: { wpka: KEY_A } }));
    const { getPool, getRuntimePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    getRuntimePool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, DB), async db => {
        await serviceChecks(db, "false");
        await serviceChecks(db, "true");
        // The G5 access log got the snapshot opens and the failed opens (ids and key ids, no content).
        const access = await import("../src/lib/server/secret-access");
        await access.flushSecretAccess();
        const logged = (await db.query(`select action, count(*)::int as n from "SecretAccess" where purpose = 'comm_snapshot.content' group by 1 order by 1`)).rows;
        assert.ok(logged.some(r => r.action === "DECRYPT_USE" && r.n > 0) && logged.some(r => r.action === "DECRYPT_FAILED" && r.n > 0), `access log rows: ${JSON.stringify(logged)}`);
        const leak = (await db.query(`select count(*)::int as n from "SecretAccess" t where t::text like '%v2:wpk%' or t::text like '%Admissions%'`)).rows[0].n;
        assert.equal(leak, 0, "no ciphertext or content in the access log");
      });
    } finally {
      const { closePool } = await import("../src/lib/db/pool");
      await closePool().catch(() => undefined);
    }
    const leftoverFiles = existsSync(join(storage, "tenants")) ? spawnSync("find", [join(storage, "tenants"), "-type", "f"], { encoding: "utf8" }).stdout.trim() : "";
    assert.equal(leftoverFiles, "", "no snapshot file left in the scratch storage");
    console.log("PASS: 0185 as the non-superuser owner after hardening (HARDENED kept, rerun skipped); forced RLS, explicit grants, constraints, immutability, forward-only state, delete/truncate guards; restricted-login isolation; service in both ENFORCE_TENANT_RLS modes with the local storage driver: write, idempotency, conflict, attachment refusal, audited read, cross-tenant NOT_FOUND, tamper detection, expiry unavailable, batched retention, no-op rerun, workspace erase; G5 sealing: only v2 envelopes on disk (no plaintext), plaintext hash checked after decrypt, cross-workspace object refused, rewrap to a new key through the G5 job and reads after retiring the old key, access-log rows without content. No secret printed.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like 'wpk_%')::int as dbs, (select count(*) from pg_roles where rolname like 'wpk_%' or rolname like 'crm_%')::int as roles`).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
