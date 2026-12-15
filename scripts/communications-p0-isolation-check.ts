// Opt-in local/CI integration check. Creates and removes its own database and roles; never
// writes fixtures into the configured CRM/website database and never calls a provider.
// Optional --audit-boundaries probes the wider legacy paths and exits 2 if rollout blockers
// remain. Base isolation checks passing never imply that global RLS is ready to enable.
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { config } from "dotenv";
import { Client } from "pg";

config({ path: ".env.local", quiet: true });
config({ path: ".env", quiet: true });

async function main() {
  if (!process.argv.includes("--run")) throw new Error("Use --run for the isolated local/CI database check.");
  if (process.env.NODE_ENV === "production") throw new Error("Run this integration check only in local development, CI or isolated staging, not production.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!source) throw new Error("A local PostgreSQL admin URL is required.");
  const adminUrl = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(adminUrl.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  adminUrl.pathname = "/postgres";
  const suffix = randomBytes(6).toString("hex");
  const database = `comm_p0_check_${suffix}`;
  const owner = `comm_p0_owner_${suffix}`;
  const runtime = `comm_p0_runtime_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const admin = new Client({ connectionString: adminUrl.toString() });
  let target: Client | undefined;
  let createdDatabase = false;
  let createdOwner = false;
  let createdRuntime = false;
  let closePools: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    const privileges = await admin.query("select rolsuper from pg_roles where rolname = current_user");
    if (!privileges.rows[0]?.rolsuper) throw new Error("This isolated check requires local admin privileges to create and clean up test roles.");
    // All interpolated identifiers and password are generated hexadecimal strings, never input.
    await admin.query(`create role "${owner}" nologin nosuperuser nocreatedb nocreaterole nobypassrls`);
    createdOwner = true;
    await admin.query(`create role "${runtime}" login nosuperuser nocreatedb nocreaterole nobypassrls password '${password}'`);
    createdRuntime = true;
    await admin.query(`create database "${database}"`);
    createdDatabase = true;
    const targetUrl = new URL(adminUrl);
    targetUrl.pathname = `/${database}`;
    const ownerUrl = new URL(targetUrl);
    ownerUrl.username = owner;
    const runtimeUrl = new URL(targetUrl);
    runtimeUrl.username = runtime;
    runtimeUrl.password = password;
    // The real bootstrap/forward migrations are applied only to the generated database. The
    // migration runner's legacy owner grants apply only to the generated NOLOGIN owner role.
    const migration = spawnSync(process.execPath, ["scripts/db-migrate-local.js"], {
      env: { ...process.env, DIRECT_DATABASE_URL: targetUrl.toString(), DATABASE_URL: ownerUrl.toString(), BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql" },
      encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    if (migration.status !== 0) throw new Error(`Isolated bootstrap failed: ${migration.error?.message ?? migration.stderr.slice(-2000)}`);
    process.env.DATABASE_URL = targetUrl.toString();
    process.env.DIRECT_DATABASE_URL = targetUrl.toString();
    process.env.TENANT_DATABASE_URL = runtimeUrl.toString();
    process.env.DATABASE_POOL_MAX = "2";
    process.env.ENFORCE_TENANT_RLS = "false";
    // This is a SQL isolation test. Audit-rate checks must not touch the development Redis
    // instance or leave its lazy singleton socket keeping the test/CI process alive.
    process.env.REDIS_URL = "";
    target = new Client({ connectionString: targetUrl.toString() });
    await target.connect();
    await target.query(`grant connect on database "${database}" to "${runtime}"`);
    await target.query(`grant usage on schema public to "${runtime}"`);
    await target.query(`grant select, insert, update, delete on "SenderIdentity", "CommunicationProviderConfig", "AuditLog", "DomainEventOutbox" to "${runtime}"`);
    // B21 hardening grant list: the restricted runtime role may only INSERT platform audit rows
    // (RLS: its own target workspace, platform-admin actor). No SELECT/UPDATE/DELETE.
    await target.query(`grant insert on "PlatformAuditLog" to "${runtime}"`);
    // G5 hardening grant list: the restricted runtime role reads its workspace's secret access rows
    // and writes a person's REVEAL row inside its own transaction (RLS); no UPDATE/DELETE.
    await target.query(`grant select, insert on "SecretAccess" to "${runtime}"`);
    const { closePool, getRuntimePool } = await import("../src/lib/db/pool");
    closePools = closePool;
    const { withTransaction, withRestrictedTenantTransaction } = await import("../src/lib/db/transaction");
    const { assertRestrictedRuntimeRole } = await import("../src/lib/db/runtime-role");
    const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
    const { query } = await import("../src/lib/db/query");
    const { upsertSenderIdentityForTenant } = await import("../src/lib/server/communications");

    const a = { id: randomUUID(), tenantId: randomUUID() };
    const b = { id: randomUUID(), tenantId: randomUUID() };
    for (const user of [a, b]) {
      await target.query('insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())', [user.tenantId, "Isolated communications check"]);
      const roleId = randomUUID();
      await target.query('insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1,$2,\'Test admin\',\'{}\',now())', [roleId, user.tenantId]);
      await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())', [user.id, user.tenantId, `${user.id}@test.invalid`, "Test admin", "not-a-login-password", roleId]);
    }
    const makeInput = (address: string) => ({ name: "Test sender", address, channel: "EMAIL" as const });
    const first = await upsertSenderIdentityForTenant(a, makeInput("first@a.invalid"));
    const foreign = await upsertSenderIdentityForTenant(b, makeInput("only@b.invalid"));
    // Exercise the actual vulnerable owner-pool path: tenant guard must work even when RLS
    // cannot rescue it, and the attempted default reset must roll back on failure.
    await assert.rejects(upsertSenderIdentityForTenant(a, { ...makeInput("forged@a.invalid"), id: foreign.id }), /SENDER_IDENTITY_NOT_FOUND/);
    assert.equal((await target.query('select address from "SenderIdentity" where id = $1', [foreign.id])).rows[0].address, "only@b.invalid");
    assert.equal((await target.query('select "isDefault" from "SenderIdentity" where id = $1', [first.id])).rows[0].isDefault, true);
    const provider = randomUUID();
    await target.query('insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name) values ($1,$2,\'EMAIL\',\'SMTP\',\'Foreign\')', [provider, b.tenantId]);
    await assert.rejects(upsertSenderIdentityForTenant(a, { ...makeInput("wrong-provider@a.invalid"), providerConfigId: provider }), /COMMUNICATION_PROVIDER_NOT_FOUND/);
    const boundSender = await upsertSenderIdentityForTenant(b, { ...makeInput("bound@b.invalid"), providerConfigId: provider, isDefault: false });
    assert.equal(boundSender.providerConfigId, provider);
    assert.equal((await target.query('select "isDefault" from "SenderIdentity" where id=$1', [foreign.id])).rows[0].isDefault, true);
    await assert.rejects(
      target.query('insert into "SenderIdentity" (id,"tenantId",channel,name,address,"providerConfigId") values ($1,$2,\'EMAIL\',\'Forged\',\'forged@a.invalid\',$3)', [randomUUID(), a.tenantId, provider]),
      (error: unknown) => (error as { code?: string }).code === "23503",
    );
    await assert.rejects(
      target.query('insert into "SenderIdentity" (id,"tenantId",channel,name,address,"providerConfigId") values ($1,$2,\'WHATSAPP\',\'Wrong channel\',\'+919876543210\',$3)', [randomUUID(), b.tenantId, provider]),
      (error: unknown) => (error as { code?: string }).code === "23503",
    );
    await target.query('alter table "SenderIdentity" validate constraint "SenderIdentity_tenant_provider_channel_fkey"');
    await assert.rejects(assertRestrictedRuntimeRole(target), /TENANT_RUNTIME_ROLE_UNSAFE/);
    await Promise.all(["second", "third"].map(name => upsertSenderIdentityForTenant(a, makeInput(`${name}@a.invalid`))));
    assert.equal((await target.query('select count(*)::int as n from "SenderIdentity" where "tenantId"=$1 and "isDefault"', [a.tenantId])).rows[0].n, 1);

    process.env.ENFORCE_TENANT_RLS = "true";
    await target.query(`grant "${owner}" to "${runtime}"`);
    try {
      await assert.rejects(withRestrictedTenantTransaction(a, async () => undefined), /TENANT_RUNTIME_ROLE_UNSAFE/);
    } finally {
      await target.query(`revoke "${owner}" from "${runtime}"`);
    }
    const scoped = (user: typeof a, work: () => Promise<unknown>) => runWithTenantContext({ userId: user.id, tenantId: user.tenantId, roleId: null }, work);
    await Promise.all(Array.from({ length: 12 }, async (_, index) => {
      const user = index % 2 ? a : b;
      await scoped(user, async () => {
        const rows = await query<{ tenantId: string }>('select "tenantId" from "SenderIdentity"');
        assert.ok(rows.length);
        assert.ok(rows.every(row => row.tenantId === user.tenantId));
      });
    }));
    await withRestrictedTenantTransaction(a, async tx => {
      const result = await tx.query('update "SenderIdentity" set name=\'forged\' where id=$1 returning id', [foreign.id]);
      assert.equal(result.rowCount, 0);
    });
    await assert.rejects(withRestrictedTenantTransaction(a, async tx => {
      await tx.query('update "SenderIdentity" set name=\'rolled back\' where id=$1', [first.id]);
      throw new Error("injected rollback");
    }), /injected rollback/);
    assert.equal((await target.query('select name from "SenderIdentity" where id=$1', [first.id])).rows[0].name, "Test sender");
    const saved = await scoped(a, () => upsertSenderIdentityForTenant(a, { ...makeInput("restricted@a.invalid"), isDefault: false }));
    assert.ok(saved);
    // Simulate an accidentally contaminated pooled session. Missing context still must not
    // inherit it; transaction-local blank settings override it for the entire scoped query.
    const sessions = await Promise.all([getRuntimePool().connect(), getRuntimePool().connect()]);
    try {
      await Promise.all(sessions.map(session => session.query("select set_config('app.tenant_id', $1, false)", [a.tenantId])));
    } finally {
      sessions.forEach(session => session.release());
    }
    await withTransaction(null, async tx => assert.equal((await tx.query('select id from "SenderIdentity"')).rowCount, 0));
    await withRestrictedTenantTransaction(b, async tx => {
      const rows = (await tx.query('select "tenantId" from "SenderIdentity"')).rows;
      assert.ok(rows.length && rows.every(row => row.tenantId === b.tenantId));
    });
    console.log("PASS: real schema/migrations, owner-path sender isolation/rollback, provider tenant/channel FK, concurrent defaults, restricted-role RLS, pooled context and rollback. No providers called.");
    const { checkAuthPolicy } = await import("./lib/auth-policy-check");
    await checkAuthPolicy({ target, runtimeRole: runtime, a, b });
    const { checkNotificationWrites } = await import("./lib/notification-write-check");
    await checkNotificationWrites({ target, runtimeRole: runtime, a, b });
    const { checkUsageContext } = await import("./lib/usage-context-check");
    await checkUsageContext({ target, runtimeRole: runtime, a, b });
    const { checkUserManagement } = await import("./lib/user-management-check");
    await checkUserManagement({ target, runtimeRole: runtime, a, b });
    const { checkPlatformAlerts } = await import("./lib/platform-alert-check");
    await checkPlatformAlerts({ target, runtimeRole: runtime, a, b });
    const { checkModuleTrials } = await import("./lib/module-trial-check");
    await checkModuleTrials({ target, runtimeRole: runtime, a, b });
    const { checkFunctionPermissions } = await import("./lib/function-permission-check");
    await checkFunctionPermissions({ target, runtimeRole: runtime, a, b });
    const { checkPasswordWrites } = await import("./lib/password-write-check");
    await checkPasswordWrites({ target, runtimeRole: runtime, a, b });
    const { checkPlatformModules } = await import("./lib/platform-module-check");
    await checkPlatformModules({ target, runtimeRole: runtime, a, b });
    const { checkTenantProvisioning } = await import("./lib/tenant-provisioning-check");
    await checkTenantProvisioning({ target, runtimeRole: runtime, a, b });
    const { checkPlatformBootstrap } = await import("./lib/platform-bootstrap-check");
    await checkPlatformBootstrap({ target, runtimeRole: runtime, a, b });
    const { checkModuleEmergencies } = await import("./lib/module-emergency-check");
    await checkModuleEmergencies({ target, runtimeRole: runtime, a, b });
    const { checkPlatformAudit } = await import("./lib/platform-audit-check");
    await checkPlatformAudit({ target, runtimeRole: runtime, a, b });
    const { checkInboundHmac } = await import("./lib/inbound-hmac-check");
    await checkInboundHmac({ target, runtimeRole: runtime, a, b });
    const { checkCommunicationWorker } = await import("./lib/communication-worker-check");
    await checkCommunicationWorker({ target, runtimeRole: runtime, a, b });
    const { checkDelegatedApiKeys } = await import("./lib/delegated-api-key-check");
    await checkDelegatedApiKeys({ target, runtimeRole: runtime, a, b });
    const { checkScimMutations } = await import("./lib/scim-mutation-check");
    await checkScimMutations({ target, runtimeRole: runtime, a, b });
    const { checkApiKeyAdministration } = await import("./lib/api-key-administration-check");
    await checkApiKeyAdministration({ target, runtimeRole: runtime, a, b });
    const { checkApiKeyCrud } = await import("./lib/api-key-crud-check");
    await checkApiKeyCrud({ target, runtimeRole: runtime, a, b });
    const { checkCommunicationProducers } = await import("./lib/communication-producer-check");
    await checkCommunicationProducers({ target, runtimeRole: runtime, a, b });
    const { checkSystemAutomations } = await import("./lib/system-automation-check");
    await checkSystemAutomations({ target, runtimeRole: runtime, a, b });
    const { checkVoiceKnowledge } = await import("./lib/voice-knowledge-check");
    await checkVoiceKnowledge({ target, runtimeRole: runtime, a, b });
    // P1 WP-2/WP-4: the real comm schema + ops SQL (G2 §7) and the 0171 lifecycle/platform tables.
    const { checkCommServiceRole } = await import("./lib/comm-service-role-check");
    await checkCommServiceRole({ target, runtimeRole: runtime, a, b, adminUrl: targetUrl.toString() });
    const { checkCommP1Schema } = await import("./lib/comm-p1-schema-check");
    await checkCommP1Schema({ target, adminUrl: targetUrl.toString(), runtimeUrl, runtimeRole: runtime, a, b });
    const { checkSecretKeyring } = await import("./lib/secret-keyring-check");
    await checkSecretKeyring({ target, runtimeRole: runtime, a, b });
    if (process.argv.includes("--check-notification-ids")) {
      const { checkNotificationIds } = await import("./lib/notification-id-check");
      await checkNotificationIds({ target, runtimeUrl, runtimeRole: runtime, a, b });
    }
    if (process.argv.includes("--audit-boundaries")) {
      const { auditCommunicationsP0Boundaries } = await import("./lib/communications-p0-boundaries");
      const report = await auditCommunicationsP0Boundaries({ target, runtimeUrl, runtimeRole: runtime, a, b });
      console.log(JSON.stringify(report, null, 2));
      if (report.status === "BLOCKED") process.exitCode = 2;
    }
  } finally {
    await closePools?.();
    await target?.end();
    if (createdDatabase) await admin.query(`drop database "${database}" with (force)`);
    if (createdRuntime) await admin.query(`drop role "${runtime}"`);
    if (createdOwner) await admin.query(`drop role "${owner}"`);
    await admin.end();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : "ISOLATION_CHECK_FAILED"); process.exitCode = 1; });
