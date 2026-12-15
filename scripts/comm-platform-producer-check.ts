// Communications P1 WP-12A: opt-in native check of the WP-5 platform intent producer on a generated
// PostgreSQL database, in both runtime modes (ENFORCE_TENANT_RLS false, then true through a
// restricted NOBYPASSRLS role with DML grants on every public table, like
// scripts/db-setup-tenant-role-local.js). Same isolation rules as scripts/comm-operations-check.ts:
// loopback PostgreSQL only, a superuser admin URL of a disposable cluster, a generated database and
// generated roles that are dropped afterwards, never the configured CRM database, never production,
// never a provider. Nothing is sent: SMTP goes to an in-memory capture, SES intents only queue.
//
//   LOCAL_POSTGRES_ADMIN_URL=postgres://...@127.0.0.1:<port>/postgres npx tsx scripts/comm-platform-producer-check.ts --run
//
// Proves: invitation (intent mode) -> one QUEUED SES intent with a sealed payload, or an SMTP-routed
// intent sent once (canary); without migration 0176 the restricted path is refused and leaves
// nothing; an injected failure leaves neither the invitation nor the intent; resend cancels the old
// queued intent and clears its payload while a SENDING row is left alone; suppressed recipient ->
// NOT_SENT; the tenant role cannot read or write other intents; reset (P1-4.2) and MFA notice
// (P1-4.3) through the intent path; no raw token in any table column or log line.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { Client } from "pg";

const ROOT = join(__dirname, "..");
const MIGRATION_0176 = readFileSync(join(ROOT, "migrations/0176_platform_intent_tenant_invite_policies.sql"), "utf8");

const captured: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    captured.push(args.map((arg) => (typeof arg === "string" ? arg : (() => { try { return JSON.stringify(arg); } catch { return String(arg); } })())).join(" "));
    original(...args);
  };
}

type Subject = { tenantId: string; roleId: string; adminId: string; adminEmail: string };

async function main() {
  if (!process.argv.includes("--run")) throw new Error("Use --run for the isolated local database check.");
  if (process.env.NODE_ENV === "production") throw new Error("Run this check only in local development or CI.");
  const source = process.env.LOCAL_POSTGRES_ADMIN_URL;
  if (!source) throw new Error("LOCAL_POSTGRES_ADMIN_URL (a loopback superuser URL of a disposable cluster) is required.");
  const adminUrl = new URL(source);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(adminUrl.hostname)) throw new Error("Only loopback PostgreSQL is allowed.");
  adminUrl.pathname = "/postgres";
  const suffix = randomBytes(6).toString("hex");
  const database = `wp12a_check_${suffix}`;
  const owner = `wp12a_owner_${suffix}`;
  const runtime = `wp12a_runtime_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const admin = new Client({ connectionString: adminUrl.toString() });
  let target: Client | undefined;
  const created = { database: false, owner: false, runtime: false };
  let closePools: (() => Promise<void>) | undefined;
  try {
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("A superuser admin URL is required.");
    await admin.query(`create role "${owner}" nologin nosuperuser nocreatedb nocreaterole nobypassrls`);
    created.owner = true;
    await admin.query(`create role "${runtime}" login nosuperuser nocreatedb nocreaterole nobypassrls password '${password}'`);
    created.runtime = true;
    await admin.query(`create database "${database}"`);
    created.database = true;
    const targetUrl = new URL(adminUrl);
    targetUrl.pathname = `/${database}`;
    const ownerUrl = new URL(targetUrl);
    ownerUrl.username = owner;
    const runtimeUrl = new URL(targetUrl);
    runtimeUrl.username = runtime;
    runtimeUrl.password = password;

    // Assert the target before anything writes to it.
    target = new Client({ connectionString: targetUrl.toString() });
    await target.connect();
    const where = (await target.query("select current_database() as db, inet_server_addr()::text as addr")).rows[0];
    assert.equal(where.db, database, "connected to the generated database");
    assert.ok(where.db.startsWith("wp12a_check_"), "generated wp12a_check_ database only");

    const migration = spawnSync(process.execPath, ["scripts/db-migrate-local.js"], {
      env: { ...process.env, DIRECT_DATABASE_URL: targetUrl.toString(), DATABASE_URL: ownerUrl.toString(), TENANT_DATABASE_URL: "", LOCAL_POSTGRES_ADMIN_URL: "", REDIS_URL: "", ENFORCE_TENANT_RLS: "false", BASE_SCHEMA_SQL_PATH: "db-bootstrap/base-schema.sql" },
      encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    if (migration.status !== 0) throw new Error(`Isolated bootstrap failed: ${migration.error?.message ?? migration.stderr.slice(-2000)}`);
    assert.match(migration.stdout, /0176_platform_intent_tenant_invite_policies\.sql/, "migration 0176 applied by the runner");

    process.env.DATABASE_URL = targetUrl.toString();
    process.env.DIRECT_DATABASE_URL = targetUrl.toString();
    process.env.TENANT_DATABASE_URL = runtimeUrl.toString();
    process.env.DATABASE_POOL_MAX = "6";
    process.env.REDIS_URL = "";
    process.env.APP_URL = "https://app.unnatify.test";
    if (!process.env.JWT_SECRET && !process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY) process.env.JWT_SECRET = randomBytes(32).toString("hex");

    // The restricted tenant runtime role exactly as provisioned locally: DML on every public table
    // (row security is the only barrier), no ownership, no BYPASSRLS.
    await target.query(`grant connect on database "${database}" to "${runtime}"`);
    await target.query(`grant usage on schema public to "${runtime}"`);
    await target.query(`grant select, insert, update, delete on all tables in schema public to "${runtime}"`);
    await target.query(`grant usage, select, update on all sequences in schema public to "${runtime}"`);
    const { closePool } = await import("../src/lib/db/pool");
    closePools = closePool;

    const passwordHash = await bcrypt.hash("Wp12a-Check-Pass-2026!", 10);
    const subject = async (label: string): Promise<Subject> => {
      const s = { tenantId: randomUUID(), roleId: randomUUID(), adminId: randomUUID(), adminEmail: `admin.${label}.${suffix}@wp12a.invalid` };
      await target!.query('insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())', [s.tenantId, `WP-12A ${label}`]);
      await target!.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full","leads":"full"}}', now())`, [s.roleId, s.tenantId]);
      await target!.query('insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1,$2,$3,$4,$5,$6,\'ACTIVE\',now())',
        [s.adminId, s.tenantId, s.adminEmail, `Admin ${label}`, passwordHash, s.roleId]);
      return s;
    };
    const a = await subject("a");
    const b = await subject("b");
    const platformRole = randomUUID();
    const platformUser = { id: randomUUID(), email: `platform.${suffix}@wp12a.invalid` };
    await target.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'Platform', '{}', now())`, [platformRole]);
    await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, null, $2, \'Platform Admin\', $3, $4, \'ACTIVE\', now())', [platformUser.id, platformUser.email, passwordHash, platformRole]);
    await target.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), platformUser.id]);

    let total = 0;
    const secrets: string[] = [];
    for (const mode of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      process.env.SECRET_WRITE_FORMAT = mode === "true" ? "v2" : "v1";
      total += await scenarios({ target, runtimeUrl, a, b, platformUser, suffix, mode, secrets });
    }

    // No raw token anywhere in the database (every text/json column) or the console output.
    const columns = (await target.query<{ table_schema: string; table_name: string; column_name: string }>(
      `select table_schema, table_name, column_name from information_schema.columns
        where table_schema in ('public', 'comm') and data_type in ('text', 'character varying', 'json', 'jsonb')`,
    )).rows;
    assert.ok(secrets.length >= 6, `collected tokens to scan for (${secrets.length})`);
    for (const column of columns) {
      for (const secret of secrets) {
        const hit: { rows: Array<{ n: number }> } = await target.query(`select count(*)::int as n from "${column.table_schema}"."${column.table_name}" where "${column.column_name}"::text like '%' || $1 || '%'`, [secret]);
        assert.equal(hit.rows[0].n, 0, `raw token found in ${column.table_schema}.${column.table_name}.${column.column_name}`);
      }
    }
    const logText = captured.join("\n");
    for (const secret of secrets) assert.ok(!logText.includes(secret), "raw token found in console output");
    total += 2;
    console.log(`PASS: comm platform producer check, ${total} checks across both runtime modes (${columns.length} text/json columns x ${secrets.length} tokens scanned).`);
  } finally {
    await closePools?.();
    await target?.end();
    if (created.database) await admin.query(`drop database "${database}" with (force)`);
    if (created.runtime) await admin.query(`drop role "${runtime}"`);
    if (created.owner) await admin.query(`drop role "${owner}"`);
    const left = (await admin.query(`select (select count(*) from pg_database where datname like 'wp12a\\_check\\_%')::int as dbs,
                                            (select count(*) from pg_roles where rolname like 'wp12a\\_owner\\_%' or rolname like 'wp12a\\_runtime\\_%')::int as roles`)).rows[0];
    console.log(`generated databases/roles left: ${left.dbs}:${left.roles}`);
    await admin.end();
  }
}

type Input = { target: Client; runtimeUrl: URL; a: Subject; b: Subject; platformUser: { id: string; email: string }; suffix: string; mode: string; secrets: string[] };

async function scenarios({ target, runtimeUrl, a, b, platformUser, suffix, mode, secrets }: Input): Promise<number> {
  const tag = `[ENFORCE_TENANT_RLS=${mode}]`;
  const restricted = mode === "true";
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, `${tag} ${label}`); checks++; console.log(`  ok  ${tag} ${label}`); };
  const q = async <T = any>(sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows as T[];
  const sqlState = async (run: () => Promise<unknown>) => { try { await run(); return null; } catch (error) { return (error as { code?: string }).code ?? "ERR"; } };

  const onboarding = await import("../src/lib/server/user-onboarding");
  const producerModule = await import("../src/lib/server/comm-platform-producer");
  const policy = await import("../src/lib/server/password-policy");
  const mfa = await import("../src/lib/server/mfa");
  const { setSystemEmailTransportForTests } = await import("../src/lib/server/system-email");
  const { decryptSecretAtRest } = await import("../src/lib/server/secret-encryption");
  const { credentialRef } = await import("../src/lib/server/secret-locations");
  const { PLATFORM_PAYLOAD_PURPOSE, platformAddressHash } = await import("../src/lib/server/comm-intents");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { withTransaction } = await import("../src/lib/db/transaction");
  const { withPlatformOwnerTransaction } = await import("../src/lib/server/comm-operation-support");
  const { hotpWithRawKey } = await import("../src/lib/server/totp");
  const totpCode = (secret: string, step: number) => hotpWithRawKey(base32(secret), step);

  const sent: Array<{ to: string; subject: string; text: string }> = [];
  setSystemEmailTransportForTests({ sendMail: async (message: any) => { sent.push(message); return {}; } } as any);
  const setRoute = (route: "SMTP" | "SES_CANARY" | "SES", canary: string[] = []) =>
    target.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = $1, "canaryUserIds" = $2 where id = 'singleton'`, [route, canary]);
  const intentByKey = async (key: string) => (await q(`select * from "PlatformMessageIntent" where "idempotencyKey" = $1`, [key]))[0];
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const opened = (row: { id: string; sealedPayload: string }) => JSON.parse(decryptSecretAtRest(row.sealedPayload, { purpose: PLATFORM_PAYLOAD_PURPOSE, tenantId: null, ref: credentialRef(PLATFORM_PAYLOAD_PURPOSE, row.id) })) as { intent: string; text: string; html: string };
  const adminOf = (s: Subject) => ({ id: s.adminId, tenantId: s.tenantId, roleId: s.roleId, name: "Admin", tenantName: "WP-12A" });
  const email = (label: string) => `${label}.${mode}.${suffix}@wp12a.invalid`;
  const roleOf = (s: Subject) => s.roleId;

  process.env.PLATFORM_INVITATION_EMAIL = "intent";
  delete process.env.PLATFORM_AUTH_EMAIL_ROUTE;
  check(producerModule.invitationProducer().name === "comm-intent", "PLATFORM_INVITATION_EMAIL=intent resolves the WP-5 producer (lazy registration)");

  // --- 1. Invitation, route SES: one QUEUED intent with a sealed payload -------------------------
  await setRoute("SES");
  const inv1Email = email("invite1");
  const inv1 = await onboarding.createUserWithInvitation(adminOf(a), { name: "Invitee One", email: inv1Email, roleId: roleOf(a) });
  const inv1Key = `invite:${inv1.invitation.id}`;
  const row1 = await intentByKey(inv1Key);
  const token1Row = (await q(`select * from "PasswordResetToken" where id = $1`, [inv1.invitation.id]))[0];
  check(row1 && row1.status === "QUEUED" && row1.route === "SES" && row1.purpose === "AUTH_INVITE" && row1.category === "AUTHENTICATION", "invitation -> one QUEUED SES AUTH_INVITE intent");
  check(row1.subjectTenantId === a.tenantId && row1.subjectUserId === inv1.user.id && row1.recipient === inv1Email, "intent attributed to the invited user in the inviting workspace, own address");
  check(/^v[12]:/.test(row1.sealedPayload) && !String(row1.sealedPayload).includes("accept-invitation"), "payload sealed (no plaintext link in the row)");
  check(new Date(row1.expiresAt).getTime() === new Date(token1Row.expiresAt).getTime(), "intent expiry equals the invitation token expiry");
  check(row1.templateId === "auth.invite" && row1.templateVersion === 1, "template id/version recorded from the rendered email");
  const payload1 = opened(row1);
  const token1 = /#token=([a-f0-9]{64})/.exec(payload1.text)?.[1] ?? "";
  secrets.push(token1);
  check(payload1.intent === row1.id && token1 && sha(token1) === token1Row.tokenHash, "sealed payload opens for this intent only and carries the invitation link whose hash is stored");
  check(token1Row.deliveryStatus === "QUEUED" && inv1.invitation.delivery === "QUEUED", "invitation delivery QUEUED");
  check(sent.length === 0, "no SMTP send for an SES-routed intent");

  // --- 2. Without 0176 the restricted path is refused, atomically --------------------------------
  await target.query(`drop policy platform_intent_tenant_invite_insert on public."PlatformMessageIntent"`);
  const noPolicyEmail = email("nopolicy");
  const noPolicy = await sqlState(() => onboarding.createUserWithInvitation(adminOf(a), { name: "No Policy", email: noPolicyEmail, roleId: roleOf(a) }));
  const noPolicyUsers = (await q(`select id from "User" where email = $1`, [noPolicyEmail])).length;
  if (restricted) {
    check(noPolicy !== null && noPolicyUsers === 0, "without the 0176 insert policy the restricted role is refused and the invitation rolls back with it");
  } else {
    check(noPolicy === null && noPolicyUsers === 1, "legacy owner path does not depend on the policy");
  }
  await target.query("begin");
  await target.query(MIGRATION_0176); // re-applied: idempotent (drop if exists + create)
  await target.query(MIGRATION_0176);
  await target.query("commit");
  check((await q(`select count(*)::int as n from pg_policies where tablename = 'PlatformMessageIntent'`))[0].n === 3, "0176 re-applied twice: exactly three policies");

  // --- 3. Canary: a subject outside the canary gets an SMTP-routed intent, sent exactly once -----
  await setRoute("SES_CANARY", [platformUser.id]);
  const inv2Email = email("invite2");
  const inv2 = await onboarding.createUserWithInvitation(adminOf(a), { name: "Invitee Two", email: inv2Email, roleId: roleOf(a) });
  const row2 = await intentByKey(`invite:${inv2.invitation.id}`);
  const smtpToInv2 = sent.filter((m) => m.to === inv2Email);
  check(row2.route === "SMTP" && row2.status === "SENT" && row2.sealedPayload === null && row2.acceptedAt, "SES_CANARY, non-canary subject -> SMTP-routed intent, recorded SENT, nothing sealed");
  check(smtpToInv2.length === 1 && inv2.invitation.delivery === "SENT", "exactly one SMTP send after the commit");
  secrets.push(/#token=([a-f0-9]{64})/.exec(smtpToInv2[0].text)?.[1] ?? "missing");

  // --- 4. Rollback: an injected failure after the intent leaves neither row ----------------------
  await setRoute("SES");
  const inv3Email = email("invite3");
  const failing = {
    name: "failing",
    async enqueue(client: any, req: any) { await producerModule.commPlatformIntentProducer.enqueue(client, req); throw new Error("WP12A_INJECTED_FAILURE"); },
    cancel: producerModule.commPlatformIntentProducer.cancel,
  };
  const rolled = await sqlState(() => onboarding.createUserWithInvitation(adminOf(a), { name: "Invitee Three", email: inv3Email, roleId: roleOf(a) }, { producer: failing }));
  check(rolled !== null, "injected failure after enqueue fails the invitation");
  check((await q(`select 1 from "User" where email = $1`, [inv3Email])).length === 0 && (await q(`select 1 from "PlatformMessageIntent" where recipient = $1`, [inv3Email])).length === 0, "rollback leaves neither the user/invitation nor the intent");

  // --- 5. Resend cancels the old queued intent; a SENDING row is left alone ----------------------
  const resent = await onboarding.resendInvitation(adminOf(a), inv1.user.id);
  const old1 = await intentByKey(inv1Key);
  const row1b = await intentByKey(`invite:${resent.id}`);
  check(old1.status === "CANCELLED" && old1.sealedPayload === null && old1.errorCode === "SUPERSEDED", "resend cancels the old QUEUED intent and clears its payload");
  check(row1b.status === "QUEUED" && /^v[12]:/.test(row1b.sealedPayload), "resend queues a new sealed intent");
  secrets.push(/#token=([a-f0-9]{64})/.exec(opened(row1b).text)?.[1] ?? "missing");
  // Simulate a claim by the service, then resend again.
  await target.query(`update "PlatformMessageIntent" set status = 'SENDING', "claimId" = $2, "claimGeneration" = 1, "leaseExpiresAt" = now() + interval '5 minutes', attempts = 1 where id = $1`, [row1b.id, `pc_${randomBytes(18).toString("base64url")}`]);
  const resent2 = await onboarding.resendInvitation(adminOf(a), inv1.user.id);
  const claimed = await intentByKey(`invite:${resent.id}`);
  check(claimed.status === "SENDING" && /^v[12]:/.test(claimed.sealedPayload), "a SENDING (claimed) intent is not cancelled by a resend");
  const row1c = await intentByKey(`invite:${resent2.id}`);
  secrets.push(/#token=([a-f0-9]{64})/.exec(opened(row1c).text)?.[1] ?? "missing");
  await onboarding.revokeInvitation(adminOf(a), inv1.user.id);
  check((await intentByKey(`invite:${resent2.id}`)).status === "CANCELLED", "revoke cancels the queued intent");
  await target.query(`update "PlatformMessageIntent" set status = 'CANCELLED', "sealedPayload" = null, "leaseExpiresAt" = null where id = $1`, [claimed.id]);
  // Unknown and terminal keys: no error, no change, in both transaction kinds.
  const before = (await q(`select count(*)::int as n from "PlatformMessageIntent" where status = 'CANCELLED'`))[0].n;
  await withPlatformOwnerTransaction(async (tx) => { await producerModule.commPlatformIntentProducer.cancel(tx, "invite:never-queued-key"); await producerModule.commPlatformIntentProducer.cancel(tx, inv1Key); });
  await withTransaction({ id: a.adminId, tenantId: a.tenantId, roleId: a.roleId }, async (tx) => {
    await tx.query("select set_config('app.tenant_id',$1,true)", [a.tenantId]);
    await producerModule.commPlatformIntentProducer.cancel(tx, "invite:never-queued-key");
    await producerModule.commPlatformIntentProducer.cancel(tx, `invite:${inv2.invitation.id}`); // SENT row
  });
  check((await q(`select count(*)::int as n from "PlatformMessageIntent" where status = 'CANCELLED'`))[0].n === before && (await intentByKey(`invite:${inv2.invitation.id}`)).status === "SENT", "cancel is a no-op for unknown and terminal keys");

  // --- 6. Suppressed recipient -> NOT_SENT, on either route --------------------------------------
  for (const route of ["SES", "SMTP"] as const) {
    await setRoute(route);
    const suppressedEmail = email(`suppressed-${route.toLowerCase()}`);
    await target.query(`insert into "PlatformEmailSuppression" (id, "addressHash", address, reason, "createdBy") values ($1, $2, $3, 'MANUAL', $4)`, [randomUUID(), platformAddressHash(suppressedEmail), suppressedEmail, platformUser.id]);
    const sentBefore = sent.length;
    const inv = await onboarding.createUserWithInvitation(adminOf(a), { name: "Suppressed", email: suppressedEmail, roleId: roleOf(a) });
    const row = await intentByKey(`invite:${inv.invitation.id}`);
    const tokenRow = (await q(`select "deliveryStatus" from "PasswordResetToken" where id = $1`, [inv.invitation.id]))[0];
    check(row.status === "SUPPRESSED" && row.errorCode === "SUPPRESSED" && row.sealedPayload === null && tokenRow.deliveryStatus === "NOT_SENT" && inv.invitation.delivery === "NOT_SENT" && sent.length === sentBefore,
      `suppressed recipient (route ${route}) -> SUPPRESSED intent, delivery NOT_SENT, nothing sent`);
  }

  // --- 7. The tenant role cannot read or write other intents ------------------------------------
  await setRoute("SES");
  const invB = await onboarding.createUserWithInvitation(adminOf(b), { name: "Invitee B", email: email("inviteb"), roleId: roleOf(b) });
  const rowB = await intentByKey(`invite:${invB.invitation.id}`);
  secrets.push(/#token=([a-f0-9]{64})/.exec(opened(rowB).text)?.[1] ?? "missing");
  const runtime = new Client({ connectionString: runtimeUrl.toString() });
  await runtime.connect();
  try {
    check((await runtime.query(`select count(*)::int as n from "PlatformMessageIntent"`)).rows[0].n === 0, "restricted role without a tenant sees no intent at all");
    await runtime.query("begin");
    await runtime.query("select set_config('app.tenant_id', $1, true)", [a.tenantId]);
    const visible = (await runtime.query(`select purpose, "subjectTenantId" from "PlatformMessageIntent"`)).rows;
    const ownInvites = (await q(`select count(*)::int as n from "PlatformMessageIntent" where purpose = 'AUTH_INVITE' and "subjectTenantId" = $1`, [a.tenantId]))[0].n;
    check(visible.length === ownInvites && visible.every((row) => row.purpose === "AUTH_INVITE" && row.subjectTenantId === a.tenantId), `tenant A sees only its own invitation intents (${visible.length}), never reset/notice/platform rows`);
    check((await runtime.query(`select 1 from "PlatformMessageIntent" where id = $1`, [rowB.id])).rows.length === 0, "tenant A cannot select tenant B's intent");
    check((await runtime.query(`update "PlatformMessageIntent" set status = 'CANCELLED', "sealedPayload" = null where id = $1`, [rowB.id])).rowCount === 0, "tenant A cannot cancel tenant B's intent");
    check((await runtime.query(`delete from "PlatformMessageIntent" where "subjectTenantId" = $1`, [a.tenantId])).rowCount === 0, "no DELETE for the tenant role");
    const base = { id: randomUUID(), user: a.adminId, recipient: a.adminEmail, purpose: "AUTH_INVITE", category: "AUTHENTICATION", tenant: a.tenantId, key: `invite:${randomUUID()}`, status: "QUEUED" };
    const insert = (v: typeof base) => runtime.query("savepoint p").then(() => runtime.query(
      `insert into "PlatformMessageIntent" (id, purpose, category, "subjectUserId", "subjectTenantId", recipient, route, status, "expiresAt", "templateId", "templateVersion", "idempotencyKey", "requestHash")
       values ($1,$2,$3,$4,$5,$6,'SES',$7, now() + interval '1 hour','auth.invite',1,$8,$9)`,
      [v.id, v.purpose, v.category, v.user, v.tenant, v.recipient, v.status, v.key, sha(v.id)])).then(() => runtime.query("release savepoint p"), async (error) => { await runtime.query("rollback to savepoint p"); throw error; });
    check(await sqlState(() => insert({ ...base, purpose: "AUTH_PASSWORD_RESET" })) === "42501", "tenant role cannot insert a reset intent");
    check(await sqlState(() => insert({ ...base, purpose: "SYSTEM_SECURITY_NOTICE", category: "SYSTEM" })) === "42501", "tenant role cannot insert a security notice");
    check(await sqlState(() => insert(base)) === "42501", "tenant role cannot insert an invitation intent without a live invitation token");
    const liveToken = randomUUID();
    await runtime.query(`insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", purpose) values ($1, $2, $3, $4, now() + interval '2 hours', 'INVITE')`, [liveToken, a.adminId, a.tenantId, sha(liveToken)]);
    const bound = { ...base, key: `invite:${liveToken}` };
    check(await sqlState(() => insert({ ...bound, recipient: "someone.else@wp12a.invalid" })) === "42501", "tenant role cannot address an invitation intent to another address");
    check(await sqlState(() => insert({ ...bound, tenant: b.tenantId })) === "42501", "tenant role cannot insert an intent for another workspace");
    check(await sqlState(() => insert({ ...bound, status: "SENT" })) !== null, "tenant role cannot insert a non-fresh intent");
    check(await sqlState(() => insert(bound)) === null, "tenant role may insert a fresh invitation intent bound to its live token and the user's address");
    check(await sqlState(() => runtime.query("savepoint u").then(() => runtime.query(`update "PlatformMessageIntent" set status = 'SENT', "acceptedAt" = now() where id = $1`, [bound.id]))) === "42501", "tenant role cannot mark an intent SENT (only CANCELLED)");
    await runtime.query("rollback to savepoint u");
    check((await runtime.query(`update "PlatformMessageIntent" set status = 'CANCELLED', "sealedPayload" = null where id = $1`, [bound.id])).rowCount === 1, "tenant role may cancel its own queued invitation intent");
  } finally {
    await runtime.query("rollback").catch(() => undefined);
    await runtime.end();
  }

  // --- 8. P1-4.2 password reset through the intent path -----------------------------------------
  const resetUser = { id: randomUUID(), email: email("reset") };
  await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1,$2,$3,\'Reset Person\',\'x\',$4,\'ACTIVE\',now())', [resetUser.id, a.tenantId, resetUser.email, a.roleId]);
  const resetIntents = () => q(`select * from "PlatformMessageIntent" where purpose = 'AUTH_PASSWORD_RESET' and "subjectUserId" = $1 order by "createdAt", id`, [resetUser.id]);
  // Default route: today's path, no intent.
  let sentBefore = sent.length;
  await policy.requestPasswordResetByEmail(resetUser.email);
  check((await resetIntents()).length === 0 && sent.length === sentBefore + 1, "PLATFORM_AUTH_EMAIL_ROUTE unset: today's direct SMTP send, no intent");
  secrets.push(/token=([a-f0-9]{64})/.exec(sent.at(-1)!.text)?.[1] ?? "missing");
  process.env.PLATFORM_AUTH_EMAIL_ROUTE = "intent";
  await setRoute("SES");
  sentBefore = sent.length;
  await policy.requestPasswordResetByEmail(resetUser.email.toUpperCase());
  let resets = await resetIntents();
  const reset1 = resets[0];
  const resetToken1 = (await q(`select * from "PasswordResetToken" where id = $1`, [String(reset1?.idempotencyKey).slice("reset:".length)]))[0];
  check(resets.length === 1 && reset1.status === "QUEUED" && reset1.route === "SES" && /^v[12]:/.test(reset1.sealedPayload) && sent.length === sentBefore, "reset (intent, SES) -> one QUEUED sealed intent, no SMTP send");
  check(resetToken1?.purpose === "RESET" && new Date(resetToken1.expiresAt).getTime() === new Date(reset1.expiresAt).getTime(), "intent key reset:<tokenId> and expiry = token expiry");
  const resetLink1 = /token=([a-f0-9]{64})/.exec(opened(reset1).text)?.[1] ?? "";
  secrets.push(resetLink1);
  check(sha(resetLink1) === resetToken1.tokenHash && !!(await policy.passwordRuleForResetToken(resetLink1)), "the sealed reset link is the live token");
  await policy.requestPasswordResetByEmail(resetUser.email);
  resets = await resetIntents();
  const reset1After = resets.find((row) => row.id === reset1.id);
  const reset2 = resets.find((row) => row.id !== reset1.id);
  check(resets.length === 2 && reset1After.status === "CANCELLED" && reset1After.sealedPayload === null && reset2.status === "QUEUED", "a newer reset link cancels the older queued reset intent and clears its payload");
  check((await policy.passwordRuleForResetToken(resetLink1)) === null, "the older reset link no longer works");
  secrets.push(/token=([a-f0-9]{64})/.exec(opened(reset2).text)?.[1] ?? "missing");
  // Platform account (no workspace), D23.
  await policy.requestPasswordResetByEmail(platformUser.email);
  const platformReset = (await q(`select * from "PlatformMessageIntent" where purpose = 'AUTH_PASSWORD_RESET' and "subjectUserId" = $1 order by "createdAt" desc limit 1`, [platformUser.id]))[0];
  check(platformReset?.status === "QUEUED" && platformReset.subjectTenantId === null, "platform account reset -> intent with no workspace");
  secrets.push(/token=([a-f0-9]{64})/.exec(opened(platformReset).text)?.[1] ?? "missing");
  // SMTP route through the intent: one send after the commit, recorded SENT.
  await setRoute("SMTP");
  sentBefore = sent.length;
  await policy.requestPasswordResetByEmail(resetUser.email);
  resets = await resetIntents();
  const reset3 = resets.at(-1);
  const smtpReset = sent.slice(sentBefore);
  check(reset3.route === "SMTP" && reset3.status === "SENT" && reset3.sealedPayload === null && smtpReset.length === 1 && smtpReset[0].to === resetUser.email, "reset (intent, SMTP route) -> sent once after commit, intent SENT");
  const smtpToken = /token=([a-f0-9]{64})/.exec(smtpReset[0].text)?.[1] ?? "";
  secrets.push(smtpToken);
  check((await q(`select 1 from "PasswordResetToken" where "tokenHash" = $1 and id = $2`, [sha(smtpToken), String(reset3.idempotencyKey).slice(6)])).length === 1, "the SMTP email carries the token of reset:<tokenId>");
  // Atomicity: an intent insert failure leaves no new token.
  await target.query(`create function public.wp12a_fail_${suffix}() returns trigger language plpgsql as $$ begin raise exception 'WP12A_INJECTED'; end $$`);
  await target.query(`create trigger wp12a_fail before insert on "PlatformMessageIntent" for each row when (new.recipient = '${resetUser.email}') execute function public.wp12a_fail_${suffix}()`);
  const tokensBefore = (await q(`select count(*)::int as n from "PasswordResetToken" where "userId" = $1`, [resetUser.id]))[0].n;
  sentBefore = sent.length;
  const failed = await sqlState(() => policy.requestPasswordResetByEmail(resetUser.email));
  await target.query(`drop trigger wp12a_fail on "PlatformMessageIntent"`);
  await target.query(`drop function public.wp12a_fail_${suffix}()`);
  check(failed !== null && (await q(`select count(*)::int as n from "PasswordResetToken" where "userId" = $1`, [resetUser.id]))[0].n === tokensBefore && sent.length === sentBefore, "an intent failure rolls the new reset token back; nothing is sent by any route");

  // --- 9. P1-4.3 MFA notice through the intent path ---------------------------------------------
  await setRoute("SES");
  const mfaUser = { id: randomUUID(), email: email("mfa") };
  await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1,$2,$3,\'MFA Person\',$4,$5,\'ACTIVE\',now())',
    [mfaUser.id, a.tenantId, mfaUser.email, await bcrypt.hash("Mfa-Person-Pass-2026!", 10), a.roleId]);
  const mfaIntents = (change: string) => q(`select * from "PlatformMessageIntent" where purpose = 'SYSTEM_SECURITY_NOTICE' and "idempotencyKey" like $1`, [`mfa:${mfaUser.id}:${change}:%`]);
  const waitFor = async (change: string) => {
    for (let i = 0; i < 50; i++) { const rows = await mfaIntents(change); if (rows.length) return rows; await new Promise((r) => setTimeout(r, 100)); }
    return [];
  };
  const user = { id: mfaUser.id, tenantId: a.tenantId };
  await runWithTenantContext({ tenantId: a.tenantId, userId: mfaUser.id, roleId: a.roleId, requestId: null }, async () => {
    const { secret } = await mfa.startMfaEnrollment(user, mfaUser.email, "Mfa-Person-Pass-2026!");
    const step = Math.floor(Date.now() / 30_000);
    await mfa.confirmMfaEnrollment(user, totpCode(secret, step));
    const enabled = await waitFor("ENABLED");
    check(enabled.length === 1 && enabled[0].status === "QUEUED" && enabled[0].route === "SES" && enabled[0].category === "SYSTEM" && /^v[12]:/.test(enabled[0].sealedPayload),
      "MFA enabled (real confirmMfaEnrollment) -> one QUEUED SYSTEM intent, sealed");
    check(new Date(enabled[0].expiresAt).getTime() <= Date.now() + 24 * 3600_000 && enabled[0].subjectTenantId === a.tenantId && enabled[0].templateId === "system.mfa_change", "notice expires within 24 hours, attributed to the workspace");
    await mfa.disableMfa(user, totpCode(secret, step + 1));
    check((await waitFor("DISABLED")).length === 1, "MFA disabled -> its own notice intent");
  });
  const bucketBefore = Math.floor(Date.now() / 60_000);
  await producerModule.notifyMfaChangeThroughIntent(mfaUser.id, "BACKUP_CODES_REGENERATED");
  await producerModule.notifyMfaChangeThroughIntent(mfaUser.id, "BACKUP_CODES_REGENERATED");
  const bucketAfter = Math.floor(Date.now() / 60_000);
  check((await mfaIntents("BACKUP_CODES_REGENERATED")).length === bucketAfter - bucketBefore + 1, "the same change twice within a minute -> one intent (idempotency key)");
  await setRoute("SMTP");
  sentBefore = sent.length;
  // One change per mode, so the second mode never lands on the first mode's key in the same minute.
  const platformChange = mode === "true" ? "DISABLED" : "ENABLED";
  const smtpNotice = await producerModule.notifyMfaChangeThroughIntent(platformUser.id, platformChange);
  const platformNotice = (await q(`select * from "PlatformMessageIntent" where "idempotencyKey" like $1`, [`mfa:${platformUser.id}:${platformChange}:%`]))[0];
  check(smtpNotice?.status === "SENT" && platformNotice.route === "SMTP" && platformNotice.status === "SENT" && sent.length === sentBefore + 1 && sent.at(-1)!.to === platformUser.email, "MFA notice on the SMTP route -> sent once, intent SENT (platform account)");

  // --- 10. G-3: intent mode without any SMTP account --------------------------------------------
  setSystemEmailTransportForTests(null); // SYSTEM_SMTP_HOST/SYSTEM_EMAIL_FROM are unset for this run
  const forgot = await import("../src/app/api/auth/forgot-password/route");
  const g3User = { id: randomUUID(), email: email("g3") };
  await target.query('insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1,$2,$3,\'G3 Person\',$4,$5,\'ACTIVE\',now())',
    [g3User.id, a.tenantId, g3User.email, await bcrypt.hash("G3-Person-Pass-2026!", 10), a.roleId]);
  const g3Resets = () => q(`select * from "PlatformMessageIntent" where purpose = 'AUTH_PASSWORD_RESET' and "subjectUserId" = $1 order by "createdAt", id`, [g3User.id]);
  delete process.env.PLATFORM_AUTH_EMAIL_ROUTE;
  await setRoute("SES");
  check((await (await forgot.GET()).json()).available === false, "smtp mode, no SMTP account: Forgot password? stays hidden (unchanged)");
  await policy.requestPasswordResetByEmail(g3User.email);
  check((await g3Resets()).length === 0, "smtp mode, no SMTP account: nothing created (unchanged)");
  process.env.PLATFORM_AUTH_EMAIL_ROUTE = "intent";
  check((await (await forgot.GET()).json()).available === true, "intent mode, route SES, no SMTP account: Forgot password? is offered");
  const posted = await forgot.POST(new Request("http://localhost/api/auth/forgot-password", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": `10.12.${mode === "true" ? 1 : 0}.1` }, body: JSON.stringify({ email: g3User.email }) }));
  let g3 = [] as any[];
  for (let i = 0; i < 50 && !g3.length; i++) { g3 = await g3Resets(); if (!g3.length) await new Promise((r) => setTimeout(r, 100)); }
  check(posted.status === 200 && g3.length === 1 && g3[0].route === "SES" && g3[0].status === "QUEUED" && /^v[12]:/.test(g3[0].sealedPayload), "intent mode, no SMTP account: POST /api/auth/forgot-password creates the SES intent");
  secrets.push(/token=([a-f0-9]{64})/.exec(opened(g3[0]).text)?.[1] ?? "missing");
  await setRoute("SMTP");
  check((await (await forgot.GET()).json()).available === false, "intent mode, route SMTP, no SMTP account: Forgot password? stays hidden");
  await policy.requestPasswordResetByEmail(g3User.email);
  const g3Smtp = (await g3Resets()).at(-1);
  check(g3Smtp.route === "SMTP" && g3Smtp.status === "FAILED" && g3Smtp.errorCode === "SYSTEM_EMAIL_NOT_CONFIGURED" && g3Smtp.sealedPayload === null, "intent mode, SMTP-routed, no SMTP account: recorded FAILED SYSTEM_EMAIL_NOT_CONFIGURED, no fallback");
  // MFA notice through the real mfa.ts path with no SMTP account.
  await setRoute("SES");
  const g3Mfa = (change: string) => q(`select * from "PlatformMessageIntent" where "idempotencyKey" like $1`, [`mfa:${g3User.id}:${change}:%`]);
  await runWithTenantContext({ tenantId: a.tenantId, userId: g3User.id, roleId: a.roleId, requestId: null }, async () => {
    const g3Account = { id: g3User.id, tenantId: a.tenantId };
    const { secret } = await mfa.startMfaEnrollment(g3Account, g3User.email, "G3-Person-Pass-2026!");
    const step = Math.floor(Date.now() / 30_000);
    await mfa.confirmMfaEnrollment(g3Account, totpCode(secret, step));
    let rows = [] as any[];
    for (let i = 0; i < 50 && !rows.length; i++) { rows = await g3Mfa("ENABLED"); if (!rows.length) await new Promise((r) => setTimeout(r, 100)); }
    check(rows.length === 1 && rows[0].route === "SES" && rows[0].status === "QUEUED", "intent mode, no SMTP account: MFA enabled (real mfa.ts) still creates the SES notice");
    await setRoute("SMTP");
    await mfa.disableMfa(g3Account, totpCode(secret, step + 1));
    rows = [];
    for (let i = 0; i < 50 && !(rows.length && rows[0].status !== "QUEUED"); i++) { rows = await g3Mfa("DISABLED"); await new Promise((r) => setTimeout(r, 100)); }
    check(rows.length === 1 && rows[0].route === "SMTP" && rows[0].status === "FAILED" && rows[0].errorCode === "SYSTEM_EMAIL_NOT_CONFIGURED", "intent mode, SMTP-routed MFA notice, no SMTP account: FAILED SYSTEM_EMAIL_NOT_CONFIGURED");
  });

  delete process.env.PLATFORM_AUTH_EMAIL_ROUTE;
  setSystemEmailTransportForTests(null);
  await setRoute("SMTP");
  return checks;
}

// Base32 decoding for the TOTP secret the enrolment returns (the CRM computes and verifies the code).
function base32(secret: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const bytes: number[] = [];
  for (const char of secret.toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(bytes);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : "COMM_PLATFORM_PRODUCER_CHECK_FAILED"); process.exitCode = 1; });
