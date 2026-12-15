// Communications P2 WP-L: migration 0194 and the timeline / history / notification services on a
// generated PostgreSQL 16 database (LOCAL_POSTGRES_ADMIN_URL: a loopback superuser on a DISPOSABLE
// cluster, ports 55700-55709; never production, never DATABASE_URL's database). Nothing sends:
// there is no provider, SMTP or SES anywhere in this check.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgresql://postgres:...@127.0.0.1:55700/postgres PSQL_PATH=.../psql \
//   [WPL_EXCLUDE=0193] npx tsx scripts/comm-wpl-timeline-native-check.ts
//
// 1. The chain below 0194 is bootstrapped by a superuser app login (crm_app, as before the restricted
//    login release) with BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql, hardened with
//    deploy/vps/sql/harden-db-roles.sql, then 0194 is applied by db-migrate-local.js --upgrade as the
//    NON-superuser owner (crm_owner). check-db-roles.sql must still say HARDENED (all checks,
//    including 20); a rerun skips 0194. Every URL handed to the runner is built here and asserted.
// 2. Schema: forced RLS, ownership, explicit grants (PUBLIC none), constraints, immutable history,
//    one LIFECYCLE row per status, one row per inbox id, the tenant-composite FK, the Activity check,
//    the feed and outbox indexes.
// 3. Row security through a generated restricted runtime login (NOBYPASSRLS): own workspace only on
//    both new tables, nothing without a workspace, foreign insert refused; FORCE: the owner sees nothing.
// 4. The services in BOTH ENFORCE_TENANT_RLS modes, two workspaces each: the sync job creates one
//    activity per message and its history, NOTIFY reaches a listener only after commit with ids only,
//    the projection hook records provider events (replay adds nothing), the sort key moves forward
//    only, the sender is notified once (and not when muted), the job backfills a missed provider
//    event, the feed (keyset, sort key, nested history, realtime ref) and the history modal (unavailable
//    state, permission filtering, no cross-workspace access) work through the real permission code,
//    the settings round-trip, the low-credit alert fires once and re-arms, retention deletes only old
//    history. In mode true a revoke probe proves the reads run on the restricted login.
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
const MIGRATION = "0194_communication_timeline.sql";
const EXCLUDE = (process.env.WPL_EXCLUDE ?? "").split(",").map((value) => value.trim()).filter(Boolean);
const hex = randomBytes(4).toString("hex");
const DB = `wpl_${hex}`;
const OTHER_DB = `wpl_${hex}_other`;
const names = { app: "crm_app", owner: "crm_owner", boot: "crm_bootstrap", admin: "crm_admin", runtime: `wpl_${hex}_rt` };
const pw = { old: randomBytes(24).toString("hex"), app: randomBytes(24).toString("hex"), owner: randomBytes(24).toString("hex"), runtime: randomBytes(24).toString("hex") };
const createdRoles: string[] = [];
const createdDatabases: string[] = [];
let preexistingDatabases: string[] = [];
const trees: string[] = [];
const TREE_ROOT = process.env.WPL_TREE_ROOT ? resolve(process.env.WPL_TREE_ROOT) : tmpdir();

function adminBaseUrl() {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("Set LOCAL_POSTGRES_ADMIN_URL to a local superuser on loopback.");
  const url = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  const port = Number(url.port);
  if (!(port >= 55700 && port <= 55709)) throw new Error("Only the disposable WP-L cluster ports 55700-55709 are allowed.");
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
  const dir = mkdtempSync(join(TREE_ROOT, `wpl-tree-${label}-`));
  trees.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "migrations"));
  for (const file of ["db-migrate-local.js", "db-utils.js", "normalize-phone-data.js"]) copyFileSync(join(ROOT, "scripts", file), join(dir, "scripts", file));
  for (const file of readdirSync(join(ROOT, "migrations"))) {
    if (!file.endsWith(".sql") || file >= maxExclusive) continue;
    if (EXCLUDE.some((prefix) => file.startsWith(prefix))) continue;
    copyFileSync(join(ROOT, "migrations", file), join(dir, "migrations", file));
  }
  for (const link of ["node_modules", "src", "db-bootstrap", "tsconfig.json", "package.json"]) symlinkSync(join(ROOT, link), join(dir, link));
  return dir;
}

function migrate(cwd: string, appUrl: string, direct: string, upgrade: boolean) {
  assertGeneratedUrl(appUrl, names.app);
  assertGeneratedUrl(direct, upgrade ? names.owner : names.app);
  return spawnSync(process.execPath, [join(cwd, "scripts/db-migrate-local.js"), ...(upgrade ? ["--upgrade"] : [])], {
    cwd,
    env: { ...process.env, DATABASE_URL: appUrl, DIRECT_DATABASE_URL: direct, BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql", PSQL_PATH: PSQL, TENANT_DATABASE_URL: "", ENFORCE_TENANT_RLS: "false", REDIS_URL: "" },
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
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter((line) => line.startsWith("FAIL")), check20: lines.find((line) => line.includes("owner keeps SELECT and UPDATE")) };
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
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------
type World = {
  tA: string; tB: string; adminA: string; memberA: string; ownA: string; senderA: string; adminB: string; memberB: string;
  roleAdminA: string; roleMemberA: string; roleOwnA: string; roleAdminB: string; roleMemberB: string;
  leadA: string; leadB: string; msgA: string; msgA2: string; msgB: string;
};
const MEMBER_PERMISSIONS = { modules: { activities: "read", leads: "read" }, recordAccess: "ALL" };
const OWN_PERMISSIONS = { modules: { activities: "read", leads: "read" }, recordAccess: "OWN" };

async function seed(db: Client, tag: string): Promise<World> {
  const w: World = {
    tA: `wpl_${tag}_a`, tB: `wpl_${tag}_b`, adminA: randomUUID(), memberA: randomUUID(), ownA: randomUUID(), senderA: randomUUID(), adminB: randomUUID(), memberB: randomUUID(),
    roleAdminA: randomUUID(), roleMemberA: randomUUID(), roleOwnA: randomUUID(), roleAdminB: randomUUID(), roleMemberB: randomUUID(),
    leadA: randomUUID(), leadB: randomUUID(), msgA: `msgA_${tag}_${hex}`, msgA2: `msgA2_${tag}_${hex}`, msgB: `msgB_${tag}_${hex}`,
  };
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'A', now()), ($2, 'B', now())`, [w.tA, w.tB]);
  const role = (id: string, tenant: string, permissions: unknown) =>
    db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `r-${id.slice(0, 6)}`, JSON.stringify(permissions)]);
  await role(w.roleAdminA, w.tA, { modules: { admin: "full" } });
  await role(w.roleMemberA, w.tA, MEMBER_PERMISSIONS);
  await role(w.roleOwnA, w.tA, OWN_PERMISSIONS);
  await role(w.roleAdminB, w.tB, { modules: { admin: "full" } });
  await role(w.roleMemberB, w.tB, MEMBER_PERMISSIONS);
  const user = (id: string, tenant: string, roleId: string, email: string) =>
    db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $3, 'x', $4, now())`, [id, tenant, email, roleId]);
  await user(w.adminA, w.tA, w.roleAdminA, `admin-${tag}@a.test`);
  await user(w.memberA, w.tA, w.roleMemberA, `member-${tag}@a.test`);
  await user(w.ownA, w.tA, w.roleOwnA, `own-${tag}@a.test`);
  await user(w.senderA, w.tA, w.roleMemberA, `sender-${tag}@a.test`);
  await user(w.adminB, w.tB, w.roleAdminB, `admin-${tag}@b.test`);
  await user(w.memberB, w.tB, w.roleMemberB, `member-${tag}@b.test`);
  for (const [tenant, lead, owner] of [[w.tA, w.leadA, w.adminA], [w.tB, w.leadB, w.adminB]] as const) {
    const objectId = randomUUID();
    await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'lead', 'Lead', false, now())`, [objectId, tenant]);
    await db.query(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "updatedAt") values ($1, $2, $3, 'Asha Rao', $4, now())`, [lead, tenant, objectId, owner]);
  }
  const message = (id: string, tenant: string, lead: string, sender: string, createdAt: string) =>
    db.query(
      `insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, dispatcher, category, "entityType", "entityId", "createdBy", "actorKind", "createdAt", "updatedAt")
       values ($1, $2, 'EMAIL', 'lead@example.test', '', '', 'QUEUED', 'COMM_SERVICE', 'BUSINESS_COMMUNICATION', 'LEAD', $3, $4, 'USER', $5, now())`,
      [id, tenant, lead, sender, createdAt]);
  await message(w.msgA, w.tA, w.leadA, w.senderA, "2026-12-08T10:30:00Z");
  await message(w.msgA2, w.tA, w.leadA, w.senderA, "2026-12-08T11:00:00Z");
  await message(w.msgB, w.tB, w.leadB, w.adminB, "2026-12-08T10:30:00Z");
  return w;
}

// ---------------------------------------------------------------------------------------------
// 2. Schema
// ---------------------------------------------------------------------------------------------
async function schemaChecks(db: Client) {
  for (const table of ["CommunicationMessageEvent", "CommunicationNotificationSetting"]) {
    const meta = (await db.query(`select pg_get_userbyid(relowner) as owner, relrowsecurity as rls, relforcerowsecurity as force, coalesce(array_to_string(relacl, ','), '') as acl from pg_class where oid = $1::regclass`, [`public."${table}"`])).rows[0];
    assert.deepEqual([meta.owner, meta.rls, meta.force], [names.owner, true, true], `${table}: owned by the migration owner, RLS forced`);
    assert.doesNotMatch(meta.acl, /(^|,)=[a-zA-Z]/, `${table}: PUBLIC holds nothing`);
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      assert.equal((await db.query(`select has_table_privilege($1, $2, $3) as ok`, [names.app, `public."${table}"`, privilege])).rows[0].ok, true, `${table}: crm_app ${privilege}`);
    }
    const policies = (await db.query(`select policyname from pg_policies where tablename = $1`, [table])).rows.map((row) => row.policyname);
    assert.deepEqual(policies, ["tenant_scope"]);
  }
  for (const index of ["Activity_lead_feed_sort_idx", "Activity_opportunity_feed_sort_idx", "CommunicationOutbox_tenant_activity_idx", "CommunicationOutbox_comm_updated_idx", "CommunicationMessageEvent_lifecycle_key", "CommunicationMessageEvent_inbox_key"]) {
    assert.equal((await db.query(`select count(*)::int as n from pg_indexes where indexname = $1`, [index])).rows[0].n, 1, `index ${index}`);
  }
  const fn = (await db.query(`select prosecdef, array_to_string(proconfig, ',') as config, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname = 'comm_message_event_immutable'`)).rows[0];
  assert.deepEqual([fn.prosecdef, /search_path=/.test(fn.config ?? ""), fn.public_exec], [false, true, false], "trigger function: invoker, fixed search_path, no PUBLIC execute");

  const w = await seed(db, "schema");
  const insert = (over: Record<string, unknown> = {}) => {
    const row = { id: randomBytes(12).toString("base64url"), tenant: w.tA, outbox: w.msgA, source: "LIFECYCLE", type: "QUEUED", bounce: null, inbox: null, sim: false, ...over };
    return db.query(`insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "bounceType", "occurredAt", "inboxId", "isSimulator") values ($1, $2, $3, $4, $5, $6, now(), $7, $8) returning id`,
      [row.id, row.tenant, row.outbox, row.source, row.type, row.bounce, row.inbox, row.sim]);
  };
  const id = (await insert()).rows[0].id as string;
  await rejectsWith(insert(), /CommunicationMessageEvent_lifecycle_key/, "one LIFECYCLE row per status");
  await rejectsWith(insert({ type: "BOUNCE" }), /CommunicationMessageEvent_type_check/, "BOUNCE is not a lifecycle event");
  await rejectsWith(insert({ source: "PROVIDER", type: "BOUNCE", inbox: "inboxSchema000000001" }), /CommunicationMessageEvent_type_check/, "a provider bounce needs its bounce type");
  await insert({ source: "PROVIDER", type: "DELIVERY", inbox: "inboxSchema000000002" });
  await rejectsWith(insert({ source: "PROVIDER", type: "DELIVERY", inbox: "inboxSchema000000002" }), /CommunicationMessageEvent_inbox_key/, "one row per inbox id");
  await rejectsWith(insert({ tenant: w.tB }), /CommunicationMessageEvent_outbox_fk|foreign key/, "another workspace's message is refused by the composite FK");
  await rejectsWith(db.query(`update "CommunicationMessageEvent" set "detailCode" = 'X' where id = $1`, [id]), /COMM_MESSAGE_EVENT_IMMUTABLE/, "history rows are immutable");
  assert.equal((await db.query(`delete from "CommunicationMessageEvent" where id = $1`, [id])).rowCount, 1, "retention can delete");
  await rejectsWith(db.query(`insert into "CommunicationNotificationSetting" ("tenantId", "lowCreditThreshold") values ($1, -1)`, [w.tA]), /check/, "threshold range");
  await rejectsWith(db.query(`insert into "CommunicationNotificationSetting" ("tenantId", "lowCreditAlertActive") values ($1, true)`, [w.tA]), /alert_check/, "an active alert has its time");
  // Activity check (NOT VALID: checked for new and updated rows).
  const type = randomUUID();
  const objectId = randomUUID();
  await db.query(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "updatedAt") values ($1, $2, 'activity', 'Activity', false, now())`, [objectId, w.tA]);
  await db.query(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Schema type', now())`, [type, w.tA, objectId]);
  const activity = randomUUID();
  await db.query(`insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, '2026-12-08T10:00:00Z', now())`, [activity, w.tA, objectId, type, w.leadA, w.adminA]);
  await rejectsWith(db.query(`update "Activity" set "activitySortAt" = '2026-12-01T00:00:00Z' where id = $1`, [activity]), /Activity_message_timeline_check/, "sort key never before the activity");
  await rejectsWith(db.query(`update "Activity" set "latestEventType" = 'DELIVERY' where id = $1`, [activity]), /Activity_message_timeline_check/, "latest event type and time together");
  await db.query(`update "Activity" set "latestEventType" = 'CLICK', "latestEventAt" = now(), "activitySortAt" = now() where id = $1`, [activity]);
  // Deleting a message removes its history (the outbox cascade).
  await insert({ outbox: w.msgA2 });
  await db.query(`delete from "CommunicationOutbox" where id = $1`, [w.msgA2]);
  assert.equal((await db.query(`select count(*)::int as n from "CommunicationMessageEvent" where "outboxId" = $1`, [w.msgA2])).rows[0].n, 0);
  console.log("schema checks passed");
}

// ---------------------------------------------------------------------------------------------
// 3. Row security through the restricted runtime login
// ---------------------------------------------------------------------------------------------
async function createRuntimeLogin(admin: Client) {
  await admin.query(`create role "${names.runtime}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${pw.runtime}'`);
  createdRoles.push(names.runtime);
  // As scripts/db-setup-tenant-role-local.js does for the restricted runtime login.
  await admin.query(`grant connect on database "${DB}" to "${names.runtime}"`);
  await admin.query(`grant usage on schema public to "${names.runtime}"`);
  await admin.query(`grant select, insert, update, delete on all tables in schema public to "${names.runtime}"`);
  await admin.query(`grant usage, select, update on all sequences in schema public to "${names.runtime}"`);
}

async function rlsChecks(admin: Client) {
  const w = await seed(admin, "rls");
  await admin.query(`insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt") values ($1, $2, $3, 'LIFECYCLE', 'QUEUED', now()), ($4, $5, $6, 'LIFECYCLE', 'QUEUED', now())`,
    [randomBytes(12).toString("base64url"), w.tA, w.msgA, randomBytes(12).toString("base64url"), w.tB, w.msgB]);
  await admin.query(`insert into "CommunicationNotificationSetting" ("tenantId") values ($1), ($2)`, [w.tA, w.tB]);
  const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
  assertGeneratedUrl(runtimeUrl, names.runtime);
  await withClient(runtimeUrl, async (rt) => {
    assert.deepEqual((await rt.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`)).rows[0], { rolsuper: false, rolbypassrls: false });
    const visible = async (tenant: string, table: string) => {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      const rows = (await rt.query(`select "tenantId" from "${table}" where "tenantId" like 'wpl_rls_%' order by 1`)).rows.map((row) => row.tenantId);
      await rt.query("rollback");
      return rows;
    };
    for (const table of ["CommunicationMessageEvent", "CommunicationNotificationSetting"]) {
      assert.deepEqual(await visible(w.tA, table), [w.tA], `${table}: own workspace only`);
      assert.deepEqual(await visible(w.tB, table), [w.tB]);
      assert.deepEqual(await visible("", table), [], `${table}: no workspace = nothing`);
    }
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.tA]);
    await rejectsWith(rt.query(`insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt") values ($1, $2, $3, 'LIFECYCLE', 'SENT', now())`,
      [randomBytes(12).toString("base64url"), w.tB, w.msgB]), /row-level security/, "foreign insert refused");
    await rt.query("rollback");
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.tA]);
    assert.equal((await rt.query(`delete from "CommunicationMessageEvent" where "tenantId" = $1`, [w.tB])).rowCount, 0, "foreign delete touches nothing");
    assert.equal((await rt.query(`update "CommunicationNotificationSetting" set "lowCreditThreshold" = 1 where "tenantId" = $1`, [w.tB])).rowCount, 0, "foreign update touches nothing");
    await rt.query("rollback");
  });
  await withClient(urlFor(names.owner, pw.owner, DB), async (owner) => {
    assert.equal((await owner.query(`select count(*)::int as n from "CommunicationMessageEvent"`)).rows[0].n, 0, "FORCE: the migration owner sees nothing without a workspace");
  });
  console.log("row security checks passed");
}

// ---------------------------------------------------------------------------------------------
// 4. Services
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  const tag = mode === "true" ? "rt" : "op";
  const w = await seed(db, tag);
  const timeline = await import("../src/lib/server/comm-timeline");
  const feed = await import("../src/lib/server/record-feed");
  const history = await import("../src/lib/server/comm-message-history");
  const settings = await import("../src/lib/server/comm-notification-settings");
  const refs = await import("../src/lib/server/realtime-record-refs");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { getPool } = await import("../src/lib/db/pool");
  const as = <T>(user: { id: string; tenantId: string; roleId?: string | null }, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null } as never, work);
  const userOf = (id: string, tenantId: string, roleId: string, permissions: unknown, isTenantAdmin = false) => ({ id, tenantId, roleId, role: { permissions }, permissionTemplates: [], isTenantAdmin, isPlatformAdmin: false });
  const memberA = userOf(w.memberA, w.tA, w.roleMemberA, MEMBER_PERMISSIONS);
  const ownA = userOf(w.ownA, w.tA, w.roleOwnA, OWN_PERMISSIONS);
  const adminA = userOf(w.adminA, w.tA, w.roleAdminA, { modules: { admin: "full" } }, true);
  const memberB = userOf(w.memberB, w.tB, w.roleMemberB, MEMBER_PERMISSIONS);

  // Listen for record invalidations on a separate connection (delivered at commit only).
  const listener = new Client({ connectionString: urlFor(names.app, pw.app, DB) });
  listener.on("error", () => undefined);
  await listener.connect();
  const received: string[] = [];
  listener.on("notification", (message) => { if (message.channel === refs.RECORD_INVALIDATION_CHANNEL && message.payload) received.push(message.payload); });
  await listener.query(`listen ${refs.RECORD_INVALIDATION_CHANNEL}`);
  try {
    // A rolled-back sync wakes nobody.
    const pool = getPool();
    const rolled = await pool.connect();
    try {
      await rolled.query("begin");
      await rolled.query("select set_config('app.tenant_id', $1, true)", [w.tA]);
      await timeline.syncMessageTimeline(rolled, { tenantId: w.tA, outboxId: w.msgA });
      await rolled.query("rollback");
    } finally {
      rolled.release();
    }
    await sleep(150);
    assert.equal(received.length, 0, "NOTIFY is not delivered for a rolled-back transaction");

    // The job: first sight of each message.
    const first = await timeline.syncMessageTimelines({});
    assert.ok(first.synced >= 3 && first.activitiesCreated >= 3 && first.failed === 0, `job first run: ${JSON.stringify(first)}`);
    await sleep(150);
    assert.ok(received.map((payload) => JSON.parse(payload)).some((p) => p.t === w.tA && p.e === "LEAD" && p.i === w.leadA), "an invalidation for lead A after commit");
    assert.ok(received.every((payload) => Object.keys(JSON.parse(payload)).sort().join() === "e,i,t"), "the NOTIFY carries ids only");
    const again = await timeline.syncMessageTimelines({});
    assert.equal(again.examined, 0, "nothing left to sync: a rerun is a no-op");
    const activityOf = async (message: string) => (await db.query(`select a.* from "Activity" a join "CommunicationOutbox" o on o."activityId" = a.id and o."tenantId" = a."tenantId" where o.id = $1`, [message])).rows[0];
    const actA = await activityOf(w.msgA);
    assert.equal(actA.outcome, "QUEUED");
    assert.equal(new Date(actA.createdAt).toISOString(), "2026-12-08T10:30:00.000Z", "the activity keeps the original send time");
    assert.equal(actA.leadId, w.leadA);
    assert.equal((await db.query(`select count(*)::int as n from "Activity" where "leadId" = $1`, [w.leadA])).rows[0].n, 2, "one activity per message");

    // Accepted, then provider events through the projection hook.
    await db.query(`update "CommunicationOutbox" set status = 'SENT', "acceptedAt" = '2026-12-08T10:31:00Z', "sentAt" = '2026-12-08T10:31:00Z', "updatedAt" = clock_timestamp() where id = $1`, [w.msgA]);
    assert.equal((await timeline.syncMessageTimelines({})).synced, 1);
    const project = async (input: { inboxId: string; eventType: string; bounceType?: string | null; occurredAt: string; isSimulator?: boolean; deliveryState?: string }) => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.tenant_id', $1, true)", [w.tA]);
        if (input.deliveryState) await client.query(`update "CommunicationOutbox" set "deliveryState" = $2 where id = $1`, [w.msgA, input.deliveryState]);
        await timeline.projectTenantMessageEvent(client, { tenantId: w.tA, outboxId: w.msgA, inboxId: input.inboxId, eventType: input.eventType, bounceType: input.bounceType ?? null, occurredAt: new Date(input.occurredAt), isSimulator: input.isSimulator ?? false });
        await client.query("commit");
      } finally {
        client.release();
      }
    };
    const ib = (n: number) => `inbox${tag}${hex}${String(n).padStart(6, "0")}`;
    await project({ inboxId: ib(1), eventType: "DELIVERY", occurredAt: "2026-12-09T00:30:00Z", deliveryState: "DELIVERED" });
    await project({ inboxId: ib(1), eventType: "DELIVERY", occurredAt: "2026-12-09T00:30:00Z" }); // replay
    await project({ inboxId: ib(2), eventType: "DELIVERY", occurredAt: "2026-12-08T10:32:00Z" }); // late, older
    let act = await activityOf(w.msgA);
    assert.equal(act.outcome, "DELIVERED");
    assert.equal(new Date(act.activitySortAt).toISOString(), "2026-12-09T00:30:00.000Z", "moved up to the newest event; an older event never moves it back");
    assert.equal(act.latestEventType, "DELIVERY");
    assert.deepEqual((await db.query(`select "eventType" from "CommunicationMessageEvent" where "outboxId" = $1 order by "occurredAt", id`, [w.msgA])).rows.map((r) => r.eventType), ["QUEUED", "SENT", "DELIVERY", "DELIVERY"], "a replay adds nothing; a genuine second event is kept");

    // A complaint notifies the sender once; muted users get nothing.
    await project({ inboxId: ib(3), eventType: "COMPLAINT", occurredAt: "2026-12-09T01:00:00Z", deliveryState: "COMPLAINED" });
    await project({ inboxId: ib(4), eventType: "COMPLAINT", occurredAt: "2026-12-09T01:05:00Z" });
    const notifications = (await db.query(`select "userId", category, data from "Notification" where "tenantId" = $1 and data->>'rule' is not null`, [w.tA])).rows;
    assert.equal(notifications.length, 1, "one notification per message and rule");
    assert.deepEqual([notifications[0].userId, notifications[0].category, notifications[0].data.rule, notifications[0].data.messageRef], [w.senderA, "COMMUNICATIONS", "SENDER_COMPLAINT", w.msgA]);
    assert.doesNotMatch(JSON.stringify(notifications[0]), /example\.test/, "no recipient address in the notification");
    act = await activityOf(w.msgA);
    assert.equal(act.outcome, "COMPLAINED");
    assert.equal(act.latestEventType, "COMPLAINT");

    // Muted category: the second message fails; the sender muted COMMUNICATIONS -> nothing.
    await db.query(`update "User" set preferences = '{"notifications":{"mutedCategories":["COMMUNICATIONS"]}}' where id = $1`, [w.senderA]);
    await db.query(`update "CommunicationOutbox" set status = 'FAILED', error = 'CONSENT_REQUIRED', "updatedAt" = clock_timestamp() where id = $1`, [w.msgA2]);
    await timeline.syncMessageTimelines({});
    assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'rule' = 'SENDER_FAILURE'`, [w.tA])).rows[0].n, 0, "a muted category is respected");
    assert.equal((await activityOf(w.msgA2)).outcome, "FAILED");
    assert.equal((await db.query(`select "detailCode" from "CommunicationMessageEvent" where "outboxId" = $1 and "eventType" = 'FAILED'`, [w.msgA2])).rows[0].detailCode, "CONSENT_REQUIRED");

    // The job backfills a provider event the projection applied but the hook missed.
    const missed = ib(5);
    await db.query(
      `insert into comm.provider_event_inbox (id, source, "transportKey", "eventFingerprint", "providerAccount", "providerRegion", "configurationSet", "providerMessageId", "eventType", "bounceType", "occurredAt", "receivedAt", "recipientHash", "recipientDomain", "isSimulator", "redactedPayload")
       values ($1, 'SES_SQS', $1, $2, '433464105528', 'ap-south-1', null, $3, 'DELIVERY', null, '2026-12-08T10:31:30Z', now(), $4, 'example.test', false, '{}')`,
      [missed, randomBytes(32).toString("hex"), `pm-${missed}`, randomBytes(32).toString("hex")]);
    await db.query(`insert into "CommunicationEventProjection" ("inboxId", status, "matchedScope", "matchedId", "projectedAt") values ($1, 'PROJECTED', 'TENANT', $2, now())`, [missed, w.msgB]);
    await db.query(`update "CommunicationOutbox" set status = 'SENT', "acceptedAt" = now(), "updatedAt" = clock_timestamp() where id = $1`, [w.msgB]);
    await timeline.syncMessageTimelines({});
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationMessageEvent" where "inboxId" = $1 and "tenantId" = $2`, [missed, w.tB])).rows[0].n, 1, "missed provider event backfilled into its own workspace");

    // The feed through the real permission code.
    const pageA = await as(memberA, () => feed.getRecordFeedForUser(memberA as never, "LEAD", w.leadA, {}));
    const emailItem = pageA.items.find((item) => item.message?.ref === w.msgA);
    assert.ok(emailItem, "the email is on lead A's Activity tab");
    // Both emails moved: the second one's failure (recorded now) is newer than the first one's complaint.
    assert.deepEqual(pageA.items.map((item) => item.message?.ref), [w.msgA2, w.msgA], "ordered by the latest eligible event");
    assert.equal(emailItem!.at, "2026-12-08T10:30:00.000Z", "the card keeps its own time");
    assert.ok(emailItem!.sortAt && emailItem!.sortAt.startsWith("2026-12-09T01:05:00"), "sorted by its latest event");
    assert.deepEqual(emailItem!.message!.events.map((e) => e.type), ["QUEUED", "SENT", "DELIVERY", "DELIVERY", "COMPLAINT", "COMPLAINT"]);
    assert.equal(emailItem!.message!.latest?.type, "COMPLAINT");
    assert.equal(pageA.realtime?.ref, refs.recordRealtimeRef(w.tA, "LEAD", w.leadA));
    assert.doesNotMatch(JSON.stringify(pageA), new RegExp(w.msgB), "nothing of workspace B");
    // Keyset: one item per page, walking the cursor, gives every item once.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await as(memberA, () => feed.getRecordFeedForUser(memberA as never, "LEAD", w.leadA, { cursor, limit: 1 }));
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(seen, pageA.items.map((item) => item.id), "keyset pages: same order, no repeat");
    await rejectsWith(as(memberB, () => feed.getRecordFeedForUser(memberB as never, "LEAD", w.leadA, {})), /RECORD_NOT_FOUND/, "workspace B can't read lead A's feed");
    await rejectsWith(as(ownA, () => feed.getRecordFeedForUser(ownA as never, "LEAD", w.leadA, {})), /RECORD_NOT_FOUND/, "an OWN-scope user who doesn't own the lead can't");

    // The history modal: real WP-K read (no snapshot row -> explicit MISSING), real permission code.
    const modal = await as(memberA, () => history.getMessageHistoryForUser(memberA as never, w.msgA));
    assert.deepEqual(modal.content, { available: false, reason: "MISSING" });
    assert.equal(modal.technical, null, "technical details are admin-only");
    assert.equal(modal.events.length, 6);
    const asAdmin = await as(adminA, () => history.getMessageHistoryForUser(adminA as never, w.msgA));
    assert.ok(asAdmin.technical, "admins see technical details");
    await rejectsWith(as(memberB, () => history.getMessageHistoryForUser(memberB as never, w.msgA)), /NOT_FOUND/, "another workspace's message is not found");
    await rejectsWith(as(ownA, () => history.getMessageHistoryForUser(ownA as never, w.msgA)), /NOT_FOUND/, "a user who can't open the lead can't open its email");

    if (mode === "true") {
      // Revoke probe: the feed's tenant reads run on the restricted runtime login.
      await db.query(`revoke select on public."CommunicationMessageEvent" from "${names.runtime}"`);
      await rejectsWith(as(memberA, () => feed.getRecordFeedForUser(memberA as never, "LEAD", w.leadA, {})), /permission denied/, "the feed reads history through the runtime login");
      await db.query(`grant select on public."CommunicationMessageEvent" to "${names.runtime}"`);
    }

    // Settings: round-trip for A, invisible to B.
    await as(adminA, () => settings.updateNotificationSettingsForTenant(adminA as never, { lowCreditThreshold: 10, notifySenderOnFailure: false }));
    const adminB = userOf(w.adminB, w.tB, w.roleAdminB, { modules: { admin: "full" } }, true);
    const bView = await as(adminB, () => settings.getNotificationSettingsForTenant(adminB as never));
    assert.equal(bView.settings.lowCreditThreshold, 100, "workspace B keeps its defaults");
    assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where action = 'COMMUNICATION_NOTIFICATION_SETTINGS_UPDATED' and "tenantId" = $1`, [w.tA])).rows[0].n, 1, "audited");

    // Low credits: A has 5 included credits (no buckets yet), alert level 10 -> one alert to A's admins.
    await db.query(`insert into "CommunicationCreditAccount" ("tenantId", "includedQuotaPerPeriod") values ($1, 5)`, [w.tA]);
    const low = await timeline.processLowCreditAlerts({});
    assert.ok(low.alerted >= 1 && low.failed === 0, `low credit run: ${JSON.stringify(low)}`);
    const lowRows = (await db.query(`select "userId", data from "Notification" where "tenantId" = $1 and data->>'rule' = 'LOW_CREDITS'`, [w.tA])).rows;
    assert.deepEqual(lowRows.map((r) => r.userId), [w.adminA], "only A's admins");
    assert.equal(lowRows[0].data.available, 5);
    await timeline.processLowCreditAlerts({});
    assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'rule' = 'LOW_CREDITS'`, [w.tA])).rows[0].n, 1, "one alert per low episode");
    await db.query(`update "CommunicationCreditAccount" set "includedQuotaPerPeriod" = 500 where "tenantId" = $1`, [w.tA]);
    await timeline.processLowCreditAlerts({});
    assert.equal((await db.query(`select "lowCreditAlertActive" from "CommunicationNotificationSetting" where "tenantId" = $1`, [w.tA])).rows[0].lowCreditAlertActive, false, "re-armed above the level");
    assert.equal((await db.query(`select count(*)::int as n from "Notification" where "tenantId" = $1 and data->>'rule' = 'LOW_CREDITS'`, [w.tB])).rows[0].n, 0, "B (no account) gets nothing");
    await db.query(`delete from "CommunicationCreditAccount" where "tenantId" = $1`, [w.tA]);

    // Retention: only history older than 2 years goes.
    await db.query(`insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt", "recordedAt") values ($1, $2, $3, 'LIFECYCLE', 'EXPIRED', now() - interval '3 years', now() - interval '3 years')`,
      [randomBytes(12).toString("base64url"), w.tA, w.msgA2]);
    const before = (await db.query(`select count(*)::int as n from "CommunicationMessageEvent"`)).rows[0].n;
    const retention = await timeline.processMessageHistoryRetention({ batchSize: 1 });
    assert.equal(retention.deleted, 1);
    assert.equal((await db.query(`select count(*)::int as n from "CommunicationMessageEvent"`)).rows[0].n, before - 1);
    console.log(`service checks passed (ENFORCE_TENANT_RLS=${mode})`);
  } finally {
    await listener.end().catch(() => undefined);
  }
}

async function main() {
  const admin = new Client({ connectionString: adminBaseUrl().toString() });
  admin.on("error", () => undefined);
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("LOCAL_POSTGRES_ADMIN_URL must be a superuser.");
    const existingRoles = (await admin.query(`select rolname from pg_roles where rolname = any($1)`, [Object.values(names)])).rows;
    if (existingRoles.length) throw new Error("This cluster already has crm_* roles: use a fresh disposable cluster.");
    preexistingDatabases = (await admin.query("select datname from pg_database where datallowconn order by 1")).rows.map((row) => String(row.datname));
    await admin.query(`create role "${names.admin}" superuser`);
    createdRoles.push(names.admin);
    await admin.query(`create role "${names.app}" login superuser bypassrls password '${pw.old}'`);
    createdRoles.push(names.app, names.owner, names.boot);
    await admin.query(`create database "${OTHER_DB}"`);
    createdDatabases.push(OTHER_DB);
    await admin.query(`create database "${DB}" owner "${names.app}"`);
    createdDatabases.push(DB);

    const pre = buildTree("0194", "pre");
    const boot = migrate(pre, urlFor(names.app, pw.old, DB), urlFor(names.app, pw.old, DB), false);
    assert.equal(boot.status, 0, `bootstrap migration failed: ${boot.stderr.slice(-3000)}`);
    assert.doesNotMatch(boot.stdout, new RegExp(`Applied ${MIGRATION}`));
    const harden = psqlFile("harden-db-roles.sql", { app_role: names.app, owner_role: names.owner, bootstrap_role: names.boot, cluster_dbs: OTHER_DB, website_db: "", website_role: "" },
      `\\set app_password '${pw.app}'\n\\set owner_password '${pw.owner}'\n`);
    assert.equal(harden.status, 0, `harden-db-roles.sql failed: ${harden.stderr}`);
    const pre0194 = hardened();
    assert.deepEqual(pre0194.failures, [], "HARDENED before 0194");
    assert.equal(pre0194.last, "HARDENED");
    const ownerRole = (await admin.query("select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = $1", [names.owner])).rows[0];
    assert.deepEqual(ownerRole, { rolsuper: false, rolcreaterole: false, rolbypassrls: false }, "the migration owner is unprivileged");

    // Final gate 2026-12-15: every migration from 0194 to the latest (as in comm-domain-registry-smoke.ts); the
    // services under test read later columns (e.g. 0197's "doNotEmail").
    const up = buildTree("9999", "up");
    const ownerUrl = urlFor(names.owner, pw.owner, DB);
    const upgrade = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(upgrade.status, 0, `0194 as the non-superuser owner failed: ${upgrade.stderr.slice(-3000)}`);
    assert.match(upgrade.stdout, new RegExp(`^Applied ${MIGRATION}$`, "m"));
    const after = hardened();
    assert.deepEqual(after.failures, [], "no failing hardening check after 0194");
    assert.equal(after.last, "HARDENED", "0194 keeps the database HARDENED");
    assert.match(after.check20 ?? "", /^ok/, "check 20 (owner keeps SELECT and UPDATE) passes");
    const again = migrate(up, urlFor(names.app, pw.app, DB), ownerUrl, true);
    assert.equal(again.status, 0);
    assert.match(again.stdout, new RegExp(`^Skipped ${MIGRATION}$`, "m"));
    console.log("0194 applied by the non-superuser owner; HARDENED before and after (check 20 ok); rerun skipped");

    await withClient(urlFor(null, null, DB), async (db) => {
      // The restricted-login release (B2-6) re-applies 0172's CRM reader grant to the NEW crm_app
      // (hardening recreated the login, so the grant 0172 gave the bootstrap login is gone). Without it
      // the timeline job's provider backfill is refused (and skipped in its savepoint, nothing else).
      await db.query(`select public.comm_admin_grant_crm_reader($1)`, [names.app]);
      await schemaChecks(db);
      await createRuntimeLogin(db);
      await rlsChecks(db);
    });

    const appUrl = urlFor(names.app, pw.app, DB);
    const runtimeUrl = urlFor(names.runtime, pw.runtime, DB);
    assertGeneratedUrl(appUrl, names.app);
    assertGeneratedUrl(runtimeUrl, names.runtime);
    process.env.DATABASE_URL = appUrl;
    process.env.TENANT_DATABASE_URL = runtimeUrl;
    process.env.REDIS_URL = "";
    if (!process.env.JWT_SECRET) process.env.JWT_SECRET = randomBytes(24).toString("hex");
    const { getPool, getRuntimePool, closePool } = await import("../src/lib/db/pool");
    getPool().on("error", () => undefined);
    getRuntimePool().on("error", () => undefined);
    try {
      await withClient(urlFor(null, null, DB), async (db) => {
        await serviceChecks(db, "false");
        await serviceChecks(db, "true");
      });
    } finally {
      await closePool().catch(() => undefined);
    }
    console.log("PASS: 0194 as the non-superuser owner after hardening (HARDENED kept incl. check 20, rerun skipped); forced RLS, explicit grants, constraints, immutable history, composite FK, Activity check, indexes; restricted-login two-workspace isolation; services in both ENFORCE_TENANT_RLS modes: one activity per message, history once per status / per provider event, NOTIFY after commit with ids only, monotonic sort key, sender notified once (muted respected), backfill, keyset feed with nested history and realtime ref, history modal with explicit unavailable state and permission filtering, settings round-trip, low-credit alert once and re-armed, retention. Nothing sent.");
  } finally {
    for (const database of createdDatabases.reverse()) await admin.query(`drop database if exists "${database}" with (force)`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop owned by "${role}"`).catch(() => undefined);
    for (const role of createdRoles) await admin.query(`drop role if exists "${role}"`).catch((error: Error) => console.error(`cleanup: drop role ${role}: ${error.message}`));
    const leftovers = await admin.query(`select (select count(*) from pg_database where datname like 'wpl_%')::int as dbs, (select count(*) from pg_roles where rolname like 'wpl_%' or rolname like 'crm_%')::int as roles`).catch(() => null);
    if (leftovers) console.log(`generated DB/role count after cleanup: ${leftovers.rows[0].dbs}:${leftovers.rows[0].roles}`);
    await admin.end();
    for (const tree of trees) rmSync(tree, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
