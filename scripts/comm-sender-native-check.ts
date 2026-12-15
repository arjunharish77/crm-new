// Communications P2 WP-G: migration 0180 and the sender service on a DISPOSABLE PostgreSQL 16
// database that has already been migrated (to 0180) and hardened (crm_app BYPASSRLS app login,
// crm_owner non-superuser migration owner). Never the dev database, never production.
//
//   WPG_ADMIN_URL=postgresql://wpg_super@127.0.0.1:5554x/wpg_crm \
//   WPG_APP_URL=postgresql://crm_app@127.0.0.1:5554x/wpg_crm \
//   npx tsx scripts/comm-sender-native-check.ts
//
// Every URL must be loopback, port 55540-55549, database name starting with "wpg_". The script
// creates its own restricted runtime login (NOSUPERUSER NOBYPASSRLS, owns nothing) and drops it.
//
// 1. Schema: constraints, triggers, RLS, grants (crm_app explicit, comm_service none), idempotency
//    of the trigger/constraint shape, legacy senders untouched.
// 2. Row security through the restricted login: two-workspace isolation on every new table and on
//    the new SenderIdentity columns.
// 3. The service (src/lib/server/comm-senders.ts) with the real WP-A gate and audit writer, run
//    twice: ENFORCE_TENANT_RLS=false with DATABASE_URL = the restricted login, and
//    ENFORCE_TENANT_RLS=true with TENANT_DATABASE_URL = the restricted login. Both go through the
//    non-bypass role. Two workspaces per mode.
import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Client } from "pg";

function checkedUrl(name: string): URL {
  if (process.env.NODE_ENV === "production") throw new Error("Never run this check in production.");
  const raw = process.env[name];
  if (!raw) throw new Error(`Set ${name}.`);
  const url = new URL(raw);
  const port = Number(url.port);
  if (url.hostname !== "127.0.0.1") throw new Error(`${name}: only 127.0.0.1 is allowed`);
  if (!(port >= 55540 && port <= 55549)) throw new Error(`${name}: port must be 55540-55549`);
  if (!url.pathname.replace(/^\//, "").startsWith("wpg_")) throw new Error(`${name}: database name must start with wpg_`);
  return url;
}

const adminUrl = checkedUrl("WPG_ADMIN_URL");
const appUrl = checkedUrl("WPG_APP_URL");
const RT = `wpg_rt_${randomBytes(3).toString("hex")}`;
const RT_PW = randomBytes(18).toString("hex");
const rtUrl = (() => {
  const url = new URL(adminUrl.toString());
  url.username = RT;
  url.password = RT_PW;
  return url.toString();
})();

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
async function rejects(promise: Promise<unknown>, pattern: RegExp, label: string) {
  await assert.rejects(promise, (error: unknown) => pattern.test(error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error)), label);
}
async function sp<T>(db: Client, work: () => Promise<T>) {
  await db.query("savepoint s");
  try {
    return await work();
  } finally {
    await db.query("rollback to savepoint s");
  }
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------
type World = { tA: string; tB: string; adminA: string; bobA: string; aliceA: string; adminB: string; roleSales: string; roleAdmin: string; domA: string; domA2: string; domB: string; teamA: string; aDomain: string; bDomain: string };

async function seed(db: Client, tag: string): Promise<World> {
  const w: World = {
    tA: `wpg_${tag}_a`, tB: `wpg_${tag}_b`, adminA: randomUUID(), bobA: randomUUID(), aliceA: randomUUID(), adminB: randomUUID(),
    roleSales: randomUUID(), roleAdmin: randomUUID(), domA: randomUUID(), domA2: randomUUID(), domB: randomUUID(), teamA: randomUUID(),
    aDomain: `a-${tag}.test`, bDomain: `b-${tag}.test`,
  };
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'A', now()), ($2, 'B', now())`, [w.tA, w.tB]);
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Sales', '{"modules":{}}', now()), ($3, $2, 'Admin', '{"modules":{"admin":"full"}}', now()), ($4, $5, 'Admin', '{"modules":{"admin":"full"}}', now())`,
    [w.roleSales, w.tA, w.roleAdmin, randomUUID(), w.tB]);
  const users: Array<[string, string, string, string]> = [
    [w.adminA, w.tA, `admin@${w.aDomain}`, w.roleAdmin], [w.bobA, w.tA, `bob@${w.aDomain}`, w.roleSales], [w.aliceA, w.tA, `alice@${w.aDomain}`, w.roleAdmin],
    [w.adminB, w.tB, `admin@${w.bDomain}`, w.roleAdmin],
  ];
  for (const [id, tenant, email, role] of users) {
    await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $3, 'x', $4, now())`, [id, tenant, email, role]);
  }
  await db.query(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'North')`, [w.teamA, w.tA]);
  for (const tenant of [w.tA, w.tB]) {
    await db.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_EMAIL', 'ENABLED')`, [randomUUID(), tenant]);
  }
  const ses = async (tenant: string) => {
    const id = randomUUID();
    const opaque = randomBytes(6).toString("hex");
    await db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName", state, "sendingStatus") values ($1, $2, '433464105528', 'ap-south-1', $3, $4, 'ACTIVE', 'ENABLED')`,
      [id, tenant, opaque, `unnatify-prod-tenant-${opaque}`]);
    return id;
  };
  const sesA = await ses(w.tA), sesB = await ses(w.tB);
  const domain = async (id: string, tenant: string, sesId: string, name: string, verified: boolean) => {
    await db.query(
      `insert into "CommunicationDomain" (id, "tenantId", "sesTenantId", "awsAccountId", region, domain, "displayDomain", "mailFromDomain", state, "dkimStatus", "mailFromStatus",
                                          "associationPresent", "verifiedForSending", "verifiedAt", "createdBy")
       values ($1, $2, $3, '433464105528', 'ap-south-1', $4, $4, 'bounce.' || $4, $5, $6, $7, $8, $8, $9, 'seed')`,
      [id, tenant, sesId, name, verified ? "VERIFIED" : "AWAITING_DNS", verified ? "SUCCESS" : "PENDING", verified ? "SUCCESS" : "PENDING", verified, verified ? new Date() : null]);
  };
  await domain(w.domA, w.tA, sesA, w.aDomain, true);
  await domain(w.domA2, w.tA, sesA, `pending-${w.aDomain}`, false);
  await domain(w.domB, w.tB, sesB, w.bDomain, true);
  return w;
}

// ---------------------------------------------------------------------------------------------
// 1. Schema, triggers, grants
// ---------------------------------------------------------------------------------------------
async function schemaChecks(db: Client) {
  const w = await seed(db, "schema");
  const ins = (over: Record<string, unknown> = {}) => {
    const row = { id: randomUUID(), tenantId: w.tA, channel: "EMAIL", name: "Support", address: `support@${w.aDomain}`, providerConfigId: null, isDefault: false, isVerified: false,
      kind: "SHARED", domainId: w.domA, ownerUserId: null, status: "ACTIVE", categories: ["TRANSACTIONAL"], replyToAddress: null, ...over };
    return db.query(
      `insert into "SenderIdentity" (id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", kind, "domainId", "ownerUserId", status, categories, "replyToAddress", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, now()) returning id`,
      [row.id, row.tenantId, row.channel, row.name, row.address, row.providerConfigId, row.isDefault, row.isVerified, row.kind, row.domainId, row.ownerUserId, row.status, row.categories, row.replyToAddress]);
  };
  await db.query("begin");
  try {
    const shared = (await ins()).rows[0].id as string;
    // Legacy senders are unchanged: kind NULL, no new fields, any flags as before.
    await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, "isDefault", "isVerified", "updatedAt") values ($1, $2, 'EMAIL', 'Legacy', 'x@legacy.example', true, true, now())`, [randomUUID(), w.tA]);
    await sp(db, () => rejects(ins({ address: `x@${w.bDomain}` }), /SENDER_DOMAIN_MISMATCH/, "address on another domain"));
    await sp(db, () => rejects(ins({ domainId: w.domB, address: `x@${w.bDomain}` }), /SENDER_DOMAIN_MISMATCH|SenderIdentity_domain_fk|foreign key/, "another workspace's domain (trigger, backed by the tenant-composite FK)"));
    await sp(db, () => rejects(ins({ address: `bob@${w.aDomain}` }), /SENDER_ADDRESS_BELONGS_TO_USER/, "shared = a user's login email"));
    await sp(db, () => rejects(ins({ address: `BOB@${w.aDomain}` }), /SENDER_ADDRESS_BELONGS_TO_USER/, "case-insensitive"));
    await sp(db, () => rejects(ins({ kind: "PERSONAL", ownerUserId: w.bobA, address: `alice@${w.aDomain}` }), /SENDER_NOT_OWN_ADDRESS/, "personal = someone else's email"));
    await sp(db, () => rejects(ins({ kind: "PERSONAL", ownerUserId: w.adminB, address: `admin@${w.bDomain}` }), /SENDER_DOMAIN_MISMATCH|SENDER_NOT_OWN_ADDRESS/, "personal for another workspace's user"));
    await sp(db, () => rejects(ins({ isVerified: true, address: `v@${w.aDomain}` }), /SenderIdentity_comm_shape/, "isVerified never stored true"));
    await sp(db, () => rejects(ins({ isDefault: true, address: `d@${w.aDomain}` }), /SenderIdentity_comm_shape/, "never the legacy default"));
    await sp(db, () => rejects(ins({ categories: ["AUTHENTICATION"], address: `c@${w.aDomain}` }), /SenderIdentity_comm_shape/, "tenant categories only"));
    await sp(db, () => rejects(ins({ categories: [], address: `c@${w.aDomain}` }), /SenderIdentity_comm_shape/, "at least one category"));
    await sp(db, () => rejects(ins({ name: "Acme\r\nBcc: x", address: `n@${w.aDomain}` }), /SenderIdentity_comm_name/, "CR/LF in From name"));
    await sp(db, () => rejects(ins({ name: "ceo@bank.com", address: `n@${w.aDomain}` }), /SenderIdentity_comm_name/, "@ in From name"));
    await sp(db, () => rejects(ins({ name: "‮evil", address: `n@${w.aDomain}` }), /SenderIdentity_comm_name/, "bidi override in From name"));
    await sp(db, () => rejects(ins({ address: `"q"@${w.aDomain}` }), /SenderIdentity_comm_address/, "quoted local part"));
    await sp(db, () => rejects(ins({ replyToAddress: "bad address" }), /SenderIdentity_comm_reply_to/, "Reply-To format"));
    await sp(db, () => rejects(ins({ address: `SUPPORT@${w.aDomain}` }), /SenderIdentity_comm_address_live|duplicate/, "one live sender per address"));
    await sp(db, () => rejects(db.query(`update "SenderIdentity" set address = $2 where id = $1`, [shared, `other@${w.aDomain}`]), /SENDER_IDENTITY_IMMUTABLE/, "address immutable"));
    await sp(db, () => rejects(db.query(`update "SenderIdentity" set kind = 'PERSONAL', "ownerUserId" = $2 where id = $1`, [shared, w.bobA]), /SENDER_IDENTITY_IMMUTABLE/, "kind immutable"));
    // The legacy save's default reset touches every sender of the channel: harmless for these rows.
    await db.query(`update "SenderIdentity" set "isDefault" = false, "updatedAt" = now() where "tenantId" = $1 and channel = 'EMAIL'`, [w.tA]);
    await db.query(`update "SenderIdentity" set status = 'ARCHIVED', "archivedAt" = now() where id = $1`, [shared]);
    await sp(db, () => rejects(db.query(`update "SenderIdentity" set status = 'ACTIVE', "archivedAt" = null where id = $1`, [shared]), /SENDER_ARCHIVED/, "archive is final"));
    const personal = (await ins({ kind: "PERSONAL", ownerUserId: w.aliceA, address: `alice@${w.aDomain}`, name: "Alice" })).rows[0].id as string;
    await sp(db, () => rejects(ins({ kind: "PERSONAL", ownerUserId: w.aliceA, address: `alice@${w.aDomain}`, name: "Alice again" }), /duplicate|_live/, "one live personal sender per user"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'USER', $4)`, [randomUUID(), w.tA, personal, w.bobA]), /SENDER_NOT_SHARED/, "no permissions on a personal sender"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', 'TRANSACTIONAL', $2)`, [w.tA, personal]), /SENDER_NOT_SHARED/, "personal is never a default"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', 'TRANSACTIONAL', $2)`, [w.tA, shared]), /SENDER_NOT_SHARED/, "an archived sender is never a default"));
    const live = (await ins({ address: `hello@${w.aDomain}` })).rows[0].id as string;
    await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'AUTOMATION', 'WORKFLOW')`, [randomUUID(), w.tA, live]);
    await db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', 'TRANSACTIONAL', $2)`, [w.tA, live]);
    await sp(db, () => rejects(db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'AUTOMATION', 'CRON')`, [randomUUID(), w.tA, live]), /CommunicationSenderPermission_automation/, "automation principals WORKFLOW/API only"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationReplyToAddress" (id, "tenantId", address, state, "requestedBy") values ($1, $2, 'a@gmail.com', 'PENDING', 'u')`, [randomUUID(), w.tA]), /pending_has_token/, "PENDING needs a token hash and expiry"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationReplyToAddress" (id, "tenantId", address, state, "tokenHash", "confirmedAt", "requestedBy") values ($1, $2, 'a@gmail.com', 'CONFIRMED', $3, now(), 'u')`, [randomUUID(), w.tA, "a".repeat(64)]), /token_only_pending/, "a confirmed row keeps no token hash"));
    await sp(db, () => rejects(db.query(`insert into "CommunicationSenderSettings" ("tenantId", "personalSenderCategories") values ($1, '{}')`, [w.tA]), /check/, "personal categories non-empty"));
    const settings = (await db.query(`insert into "CommunicationSenderSettings" ("tenantId") values ($1) returning "personalSendersEnabled", "personalSenderCategories"`, [w.tA])).rows[0];
    assert.deepEqual(settings, { personalSendersEnabled: false, personalSenderCategories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"] }, "personal senders default OFF");
  } finally {
    await db.query("rollback");
  }

  // Row security, policies and grants.
  const rls = (await db.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('CommunicationSenderPermission', 'CommunicationSenderDefault', 'CommunicationSenderSettings', 'CommunicationReplyToAddress', 'SenderIdentity') order by 1`)).rows;
  assert.equal(rls.length, 5);
  for (const row of rls) assert.equal(row.relrowsecurity, true, `${row.relname}: row security on`);
  const policies = (await db.query(`select tablename from pg_policies where policyname = 'tenant_scope' and tablename like 'Communication%Sender%' or (policyname = 'tenant_scope' and tablename = 'CommunicationReplyToAddress')`)).rows.map(r => r.tablename).sort();
  assert.deepEqual(policies, ["CommunicationReplyToAddress", "CommunicationSenderDefault", "CommunicationSenderPermission", "CommunicationSenderSettings"]);
  const grants = (await db.query(`select t, has_table_privilege('crm_app', format('public.%I', t), 'SELECT,INSERT,UPDATE,DELETE') as app,
      (select count(*) from information_schema.role_table_grants g where g.table_name = t and g.grantee = 'comm_service')::int as svc,
      (select count(*) from information_schema.role_table_grants g where g.table_name = t and g.grantee = 'PUBLIC')::int as pub,
      pg_get_userbyid((select relowner from pg_class where relname = t)) as owner
    from unnest(array['CommunicationSenderPermission', 'CommunicationSenderDefault', 'CommunicationSenderSettings', 'CommunicationReplyToAddress']) t`)).rows;
  for (const row of grants) {
    assert.equal(row.app, true, `${row.t}: crm_app has DML`);
    assert.equal(row.svc, 0, `${row.t}: comm_service has nothing`);
    assert.equal(row.pub, 0, `${row.t}: PUBLIC has nothing`);
    assert.equal(row.owner, "crm_owner", `${row.t}: owned by the non-superuser migration owner`);
  }
  const fns = (await db.query(`select proname, prosecdef, has_function_privilege('public', oid, 'EXECUTE') as public_exec from pg_proc where proname in ('comm_sender_guard', 'comm_sender_shared_only') order by 1`)).rows;
  assert.deepEqual(fns, [{ proname: "comm_sender_guard", prosecdef: false, public_exec: false }, { proname: "comm_sender_shared_only", prosecdef: false, public_exec: false }]);
  const triggers = (await db.query(`select tgname, tgenabled from pg_trigger where tgname in ('comm_sender_guard', 'comm_sender_permission_shared_only', 'comm_sender_default_shared_only') order by 1`)).rows;
  assert.deepEqual(triggers.map(t => t.tgenabled), ["A", "A", "A"], "triggers ENABLE ALWAYS");
  await db.query(`delete from "CommunicationDomain" where "tenantId" in ($1, $2)`, [w.tA, w.tB]);
  await cleanupTenants(db, [w.tA, w.tB]);
}

// ---------------------------------------------------------------------------------------------
// 2. Restricted login: two-workspace isolation
// ---------------------------------------------------------------------------------------------
async function rlsChecks(db: Client) {
  const w = await seed(db, "rls");
  const sA = randomUUID(), sB = randomUUID();
  await db.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", categories, "updatedAt") values ($1, $2, 'EMAIL', 'A', $3, 'SHARED', $4, '{TRANSACTIONAL}', now()), ($5, $6, 'EMAIL', 'B', $7, 'SHARED', $8, '{TRANSACTIONAL}', now())`,
    [sA, w.tA, `hi@${w.aDomain}`, w.domA, sB, w.tB, `hi@${w.bDomain}`, w.domB]);
  await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'ROLE', 'r'), ($4, $5, $6, 'ROLE', 'r')`, [randomUUID(), w.tA, sA, randomUUID(), w.tB, sB]);
  await db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', 'TRANSACTIONAL', $2), ($3, 'EMAIL', 'TRANSACTIONAL', $4)`, [w.tA, sA, w.tB, sB]);
  await db.query(`insert into "CommunicationSenderSettings" ("tenantId", "personalSendersEnabled") values ($1, true), ($2, true)`, [w.tA, w.tB]);
  await db.query(`insert into "CommunicationReplyToAddress" (id, "tenantId", address, state, "confirmedAt", "requestedBy") values ($1, $2, 'a@gmail.com', 'CONFIRMED', now(), 'u'), ($3, $4, 'b@gmail.com', 'CONFIRMED', now(), 'u')`, [randomUUID(), w.tA, randomUUID(), w.tB]);
  await withClient(rtUrl, async rt => {
    const role = (await rt.query(`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`)).rows[0];
    assert.deepEqual(role, { rolsuper: false, rolbypassrls: false }, "the runtime login is restricted");
    for (const tenant of [w.tA, w.tB]) {
      await rt.query("begin");
      await rt.query(`select set_config('app.tenant_id', $1, true)`, [tenant]);
      for (const table of ["CommunicationSenderPermission", "CommunicationSenderDefault", "CommunicationSenderSettings", "CommunicationReplyToAddress"]) {
        const seen = (await rt.query(`select distinct "tenantId" from "${table}" where "tenantId" in ($1, $2)`, [w.tA, w.tB])).rows.map(r => r.tenantId);
        assert.deepEqual(seen, [tenant], `${table}: only the current workspace`);
      }
      const senders = (await rt.query(`select id from "SenderIdentity" where id in ($1, $2)`, [sA, sB])).rows.map(r => r.id);
      assert.deepEqual(senders, [tenant === w.tA ? sA : sB], "SenderIdentity isolated");
      const other = tenant === w.tA ? w.tB : w.tA;
      const otherSender = tenant === w.tA ? sB : sA;
      assert.equal((await rt.query(`update "SenderIdentity" set name = 'x' where id = $1`, [otherSender])).rowCount, 0, "can't change another workspace's sender");
      assert.equal((await rt.query(`delete from "CommunicationSenderDefault" where "tenantId" = $1`, [other])).rowCount, 0, "can't remove another workspace's default");
      await rt.query("savepoint s");
      await rejects(rt.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'ROLE', 'x')`, [randomUUID(), other, otherSender]), /row-level security|SENDER_NOT_SHARED/, "can't grant on another workspace's sender");
      await rt.query("rollback to savepoint s");
      await rejects(rt.query(`insert into "CommunicationSenderSettings" ("tenantId", "personalSendersEnabled") values ($1, true)`, [other]), /row-level security|duplicate/, "can't write another workspace's switch");
      await rt.query("rollback");
    }
    // A sender of A pointing at B's domain can't even be created on the restricted path.
    await rt.query("begin");
    await rt.query(`select set_config('app.tenant_id', $1, true)`, [w.tA]);
    await rejects(rt.query(`insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", categories, "updatedAt") values ($1, $2, 'EMAIL', 'X', $3, 'SHARED', $4, '{TRANSACTIONAL}', now())`, [randomUUID(), w.tA, `x@${w.bDomain}`, w.domB]), /SENDER_DOMAIN_MISMATCH|foreign key/, "no cross-workspace domain");
    await rt.query("rollback");
    await rt.query("begin");
    assert.equal((await rt.query(`select count(*)::int as n from "CommunicationSenderDefault"`)).rows[0].n, 0, "no workspace context: nothing");
    await rt.query("rollback");
  });
  await db.query(`delete from "SenderIdentity" where id in ($1, $2)`, [sA, sB]);
  await cleanupTenants(db, [w.tA, w.tB]);
}

// ---------------------------------------------------------------------------------------------
// 3. The service in both ENFORCE_TENANT_RLS modes, through the restricted login
// ---------------------------------------------------------------------------------------------
async function serviceChecks(db: Client, mode: "false" | "true") {
  process.env.ENFORCE_TENANT_RLS = mode;
  if (mode === "false") {
    process.env.DATABASE_URL = rtUrl; // the non-bypass login on the plain pool
    delete process.env.TENANT_DATABASE_URL;
  } else {
    process.env.DATABASE_URL = appUrl.toString();
    process.env.TENANT_DATABASE_URL = rtUrl; // the restricted runtime pool
  }
  const pool = await import("../src/lib/db/pool");
  await pool.closePool();
  const svc = await import("../src/lib/server/comm-senders");
  const { withTransaction } = await import("../src/lib/db/transaction");
  svc.setSenderGate(null); // the real WP-A gate
  const hooked: Array<{ confirmUrl: string }> = [];
  svc.setReplyToConfirmationHook(async message => { hooked.push(message); return "QUEUED"; });

  const w = await seed(db, `svc${mode}`);
  const adminA = { id: w.adminA, tenantId: w.tA, isTenantAdmin: true };
  const bobA = { id: w.bobA, tenantId: w.tA, isTenantAdmin: false };
  const aliceA = { id: w.aliceA, tenantId: w.tA, isTenantAdmin: false };
  const adminB = { id: w.adminB, tenantId: w.tB, isTenantAdmin: true };
  const code = (pattern: string) => (error: unknown) => (error as { code?: string })?.code === pattern;
  try {
    const created = await svc.createSharedSender(adminA, { name: "Acme Support", localPart: "support", domainId: w.domA, categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"], permissions: [{ type: "ROLE", id: w.roleSales }, { type: "TEAM", id: w.teamA }] });
    assert.equal(created.address, `support@${w.aDomain}`);
    await assert.rejects(svc.createSharedSender(adminA, { name: "X", localPart: "x", domainId: w.domA2, categories: ["TRANSACTIONAL"] }), code("DOMAIN_NOT_VERIFIED"));
    await assert.rejects(svc.createSharedSender(adminA, { name: "X", localPart: "x", domainId: w.domB, categories: ["TRANSACTIONAL"] }), code("DOMAIN_NOT_FOUND"));
    await assert.rejects(svc.createSharedSender(adminA, { name: "X", localPart: "bob", domainId: w.domA, categories: ["TRANSACTIONAL"] }), code("SENDER_ADDRESS_BELONGS_TO_USER"));
    await assert.rejects(svc.createSharedSender(bobA, { name: "X", localPart: "y", domainId: w.domA, categories: ["TRANSACTIONAL"] }), code("FORBIDDEN"), "the WP-A gate refuses non-admins");
    await svc.setSenderDefault(adminA, { category: "TRANSACTIONAL", senderId: created.id });
    await svc.setSenderSettings(adminA, { personalSendersEnabled: true });
    const mine = await svc.createMyPersonalSender(aliceA, { name: "Alice", address: `admin@${w.aDomain}` });
    assert.equal(mine.address, `alice@${w.aDomain}`, "personal = own login email, whatever the request says");
    await assert.rejects(svc.createMyPersonalSender({ ...bobA, isImpersonating: true }, { name: "Bob" }), code("IMPERSONATION_NOT_ALLOWED"));

    const resolve = (requestedSenderId: string | null, userId: string, tenantId = w.tA, category = "TRANSACTIONAL") =>
      withTransaction({ id: userId, tenantId }, tx => svc.resolveSenderForSendNow(tx, { tenantId, channel: "EMAIL", category, requestedSenderId, actor: { kind: "USER", userId } }));
    assert.deepEqual(await resolve(created.id, w.bobA), { ok: true, sender: { senderId: created.id, kind: "SHARED", fromName: "Acme Support", fromAddress: `support@${w.aDomain}`, replyTo: null, domainId: w.domA, domain: w.aDomain, route: "EXPLICIT" } });
    assert.equal(((await resolve(null, w.bobA)) as { sender?: { route: string } }).sender?.route, "DEFAULT");
    assert.deepEqual(await resolve(null, w.bobA, w.tA, "MARKETING"), { ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" });
    assert.equal((await resolve(mine.id, w.bobA) as { code?: string }).code, "SENDER_NOT_OWNER", "impersonation refused");
    assert.equal((await resolve(mine.id, w.aliceA, w.tA, "BUSINESS_COMMUNICATION")).ok, true);
    // Drift after setup blocks at call time; back to verified works again.
    await db.query(`update "CommunicationDomain" set state = 'DRIFTED', "driftCodes" = '{ASSOCIATION_MISSING}' where id = $1`, [w.domA]);
    assert.deepEqual(await resolve(created.id, w.bobA), { ok: false, code: "DOMAIN_UNVERIFIED", senderId: created.id, reason: "DOMAIN_DRIFTED" });
    await db.query(`update "CommunicationSesTenant" set "sendingStatus" = 'DISABLED' where "tenantId" = $1`, [w.tA]);
    await db.query(`update "CommunicationDomain" set state = 'VERIFIED', "driftCodes" = '{}' where id = $1`, [w.domA]);
    assert.equal((await resolve(created.id, w.bobA) as { reason?: string }).reason, "SES_TENANT_PAUSED");
    await db.query(`update "CommunicationSesTenant" set "sendingStatus" = 'ENABLED' where "tenantId" = $1`, [w.tA]);
    assert.equal((await resolve(created.id, w.bobA)).ok, true);

    // Users see only what they may use.
    const bobView = await svc.listAvailableSenders(bobA);
    assert.deepEqual(bobView.senders.map(s => s.address), [`support@${w.aDomain}`]);
    const aliceView = await svc.listAvailableSenders(aliceA);
    assert.deepEqual(aliceView.senders.map(s => s.address), [`alice@${w.aDomain}`], "Alice sees her own sender and no shared sender she isn't allowed to use");

    // Two-workspace isolation through the service.
    const bList = await svc.listSendersForAdmin(adminB);
    assert.equal(bList.shared.length + bList.personal.length, 0, "B sees none of A's senders");
    await assert.rejects(svc.updateSharedSender(adminB, created.id, { name: "Stolen" }), code("SENDER_NOT_FOUND"));
    await assert.rejects(svc.archiveSender(adminB, created.id), code("SENDER_NOT_FOUND"));
    await assert.rejects(svc.setSenderDefault(adminB, { category: "TRANSACTIONAL", senderId: created.id }), code("SENDER_NOT_FOUND"));
    assert.deepEqual(await resolve(created.id, w.adminB, w.tB), { ok: false, code: "SENDER_NOT_FOUND" });

    // Reply-To: request, confirm once, hash only; then usable on a sender; revoke blocks it.
    const pending = await svc.requestReplyToConfirmation(adminA, { address: "team@gmail.com" });
    assert.equal(pending.state, "PENDING");
    assert.equal(hooked.length, 1);
    const token = new URL(hooked[0].confirmUrl).hash.replace("#token=", "");
    const stored = (await db.query(`select "tokenHash", state from "CommunicationReplyToAddress" where "tenantId" = $1`, [w.tA])).rows[0];
    const { hashReplyToToken } = await import("../src/lib/server/comm-reply-to-token");
    assert.equal(stored.tokenHash, hashReplyToToken(token));
    assert.equal(JSON.stringify(await db.query(`select * from "CommunicationReplyToAddress"`).then(r => r.rows)).includes(token), false, "the token itself is never stored");
    assert.deepEqual(await svc.confirmReplyTo({ token }), { confirmed: true, address: "team@gmail.com" });
    await assert.rejects(svc.confirmReplyTo({ token }), code("REPLY_TO_LINK_INVALID"), "single use");
    await svc.updateSharedSender(adminA, created.id, { replyToAddress: "team@gmail.com" });
    assert.equal(((await resolve(created.id, w.bobA)) as { sender?: { replyTo: string } }).sender?.replyTo, "team@gmail.com");
    const rtRow = (await db.query(`select id from "CommunicationReplyToAddress" where "tenantId" = $1`, [w.tA])).rows[0].id;
    await svc.revokeReplyTo(adminA, rtRow);
    assert.equal((await resolve(created.id, w.bobA) as { code?: string }).code, "REPLY_TO_UNVERIFIED");

    // The WP-A gate: feature off for B -> refused with its code.
    await db.query(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'COMMUNICATIONS_EMAIL'`, [w.tB]);
    await assert.rejects(svc.createSharedSender(adminB, { name: "B", localPart: "b", domainId: w.domB, categories: ["TRANSACTIONAL"] }), code("FEATURE_DISABLED"));

    // Audit rows (AuditLog of A), one per write.
    const actions = (await db.query(`select action, count(*)::int as n from "AuditLog" where "tenantId" = $1 and action like 'COMMUNICATION_%' group by 1 order by 1`, [w.tA])).rows;
    assert.deepEqual(Object.fromEntries(actions.map(r => [r.action, r.n])), {
      COMMUNICATION_PERSONAL_SENDER_CREATED: 1,
      COMMUNICATION_REPLY_TO_CONFIRMED: 1,
      COMMUNICATION_REPLY_TO_REQUESTED: 1,
      COMMUNICATION_REPLY_TO_REVOKED: 1,
      COMMUNICATION_SENDER_CREATED: 1,
      COMMUNICATION_SENDER_DEFAULT_CHANGED: 1,
      COMMUNICATION_SENDER_SETTINGS_CHANGED: 1,
      COMMUNICATION_SENDER_UPDATED: 1,
    });
    assert.equal((await db.query(`select count(*)::int as n from "AuditLog" where "tenantId" = $1`, [w.tB])).rows[0].n, 0, "refused writes leave no audit row");
  } finally {
    await pool.closePool();
    await db.query(`delete from "AuditLog" where "tenantId" in ($1, $2)`, [w.tA, w.tB]);
    await db.query(`delete from "SenderIdentity" where "tenantId" in ($1, $2)`, [w.tA, w.tB]);
    await cleanupTenants(db, [w.tA, w.tB]);
  }
}

async function cleanupTenants(db: Client, tenants: string[]) {
  for (const sql of [
    `delete from "CommunicationReplyToAddress" where "tenantId" = any($1)`,
    `delete from "CommunicationSenderSettings" where "tenantId" = any($1)`,
    `delete from "SenderIdentity" where "tenantId" = any($1)`,
    `delete from "CommunicationDomain" where "tenantId" = any($1)`,
    `delete from "CommunicationSesTenant" where "tenantId" = any($1)`,
    `delete from "TenantModuleEntitlement" where "tenantId" = any($1)`,
    `delete from "Team" where "tenantId" = any($1)`,
    `delete from "User" where "tenantId" = any($1)`,
    `delete from "Role" where "tenantId" = any($1)`,
    `delete from "Tenant" where id = any($1)`,
  ]) await db.query(sql, [tenants]);
}

async function main() {
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  delete process.env.REDIS_URL;
  await withClient(adminUrl.toString(), async db => {
    const me = (await db.query(`select current_database() as d, rolsuper from pg_roles where rolname = current_user`)).rows[0];
    assert.equal(me.rolsuper, true, "WPG_ADMIN_URL must be the disposable cluster's superuser");
    assert.ok(String(me.d).startsWith("wpg_"));
    const applied = (await db.query(`select status from "SchemaMigration" where id = '0180_communication_senders.sql'`)).rows[0];
    assert.equal(applied?.status, "APPLIED", "0180 applied by the migration runner");
    await db.query(`create role "${RT}" login nosuperuser nobypassrls nocreatedb nocreaterole noinherit password '${RT_PW}'`);
    try {
      await db.query(`grant connect on database "${me.d}" to "${RT}"`);
      await db.query(`grant usage on schema public to "${RT}"`);
      await db.query(`grant select, insert, update, delete on all tables in schema public to "${RT}"`);
      await db.query(`grant usage, select, update on all sequences in schema public to "${RT}"`);
      await schemaChecks(db);
      console.log("schema, triggers, grants: PASS");
      await rlsChecks(db);
      console.log("restricted-login two-workspace isolation: PASS");
      await serviceChecks(db, "false");
      console.log("service, ENFORCE_TENANT_RLS=false through the restricted login: PASS");
      await serviceChecks(db, "true");
      console.log("service, ENFORCE_TENANT_RLS=true through the restricted runtime pool: PASS");
    } finally {
      await db.query(`drop owned by "${RT}"`).catch(() => undefined);
      await db.query(`drop role if exists "${RT}"`).catch((error: Error) => console.error(`cleanup: ${error.message}`));
    }
  });
  console.log("PASS: WP-G native check (no secret printed).");
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
