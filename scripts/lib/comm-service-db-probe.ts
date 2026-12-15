// Communications P1 WP-2 (P1-1.5): the G2 design §7 allowed/denied tests against the REAL migrated
// `comm` schema (migration 0172) and the REAL ops SQL (deploy/vps/sql/comm-service-role.sql), by
// connecting AS the service role with a password (the cluster must check passwords). Used by:
//   * scripts/lib/comm-service-role-check.ts (the P0/P1 harness; migrations ran as a superuser, the
//     world before the restricted-login release), and
//   * scripts/comm-p1-migration-roles-smoke.ts (migrations ran as a non-superuser owner after the
//     restricted-login release, both orders of role and migration).
// Review M-3 (migration 0183): every attempt insert below runs under the claim fence, so the fixture
// intent and outbox row are SENDING under the probe's claim; section 5b proves the fence (current
// claim accepted; stale generation, other claim, expired lease, non-SENDING row refused) and runs the
// communications service's own readiness check (catalog + functional probe) as the service role.
// Disposable, generated databases and roles only; the caller asserts that before calling.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { checkAttemptFenceCatalog, probeAttemptFence } from "../../apps/communications/src/dispatch/attempt-fence";

const PSQL = process.env.PSQL_PATH || "psql";
const SQL_DIR = "deploy/vps/sql";

export type ProbeInput = {
  /** A superuser connected to the target database. */
  admin: Client;
  /** The same superuser as a URL, for psql. Never printed. */
  adminUrl: string;
  /** Generated service role name (the production name is comm_service). */
  serviceRole: string;
  /** The CRM login that must be able to read comm (crm_app in production). */
  readerRole: string;
  /** Run the ops SQL first (false when the caller already ran it and only wants the probe). */
  applyOpsSql?: boolean;
  label: string;
};

export function runOpsSql(adminUrl: string, file: "comm-service-role.sql" | "comm-service-role-check.sql", vars: Record<string, string>) {
  const args = [adminUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([key, value]) => ["-v", `${key}=${value}`]), "-f", "-"];
  const result = spawnSync(PSQL, args, { input: readFileSync(`${SQL_DIR}/${file}`, "utf8"), encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

export function checkVerdict(adminUrl: string, serviceRole: string, readerRole: string) {
  const result = runOpsSql(adminUrl, "comm-service-role-check.sql", { service_role: serviceRole, app_role: readerRole });
  assert.equal(result.status, 0, `comm-service-role-check.sql failed: ${result.stderr}`);
  const lines = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  return { last: lines.at(-1), failures: lines.filter((line) => line.startsWith("FAIL")), lines };
}

export async function probeCommServiceDatabase(input: ProbeInput) {
  const { admin, adminUrl, serviceRole, readerRole, label } = input;
  assert.match(serviceRole, /^[a-z_][a-z0-9_]{0,62}$/);
  const database = (await admin.query("select current_database() as db")).rows[0].db as string;
  // Generated databases only (the harness's comm_p0_check_*, the smoke's commp1_*).
  assert.match(database, /^(comm_p0_check|commp1)_[a-z0-9_]+$/, "the probe runs only on a generated database");
  const conn = { host: admin.host, port: admin.port, database };
  const issues: string[] = [];
  const observed: string[] = [];
  const suffix = randomBytes(5).toString("hex");
  const password = randomBytes(24).toString("hex");
  const unsafeRole = `${serviceRole}_unsafe`;
  const fixture = { tenantId: randomUUID(), otherTenantId: randomUUID(), userId: randomUUID(), roleId: randomUUID(), outboxId: randomUUID(), intentId: randomUUID() };
  // The probe's claim: the fixture rows are SENDING under it (0183 fence), as if the CRM had claimed them.
  const claimId = `clm_${randomBytes(12).toString("hex")}`;
  let service: Client | undefined;
  let unsafeCreated = false;

  const verdict = (expected: "READY" | "NOT READY", why: string) => {
    const result = checkVerdict(adminUrl, serviceRole, readerRole);
    if (result.last !== expected) issues.push(`check SQL ${why}: expected ${expected}, got ${result.last}; ${result.failures.join(" | ")}`);
    return result;
  };

  try {
    // 1. The ops SQL, twice (idempotent), then the read-only check.
    if (input.applyOpsSql !== false) {
      for (const run of [1, 2]) {
        const applied = runOpsSql(adminUrl, "comm-service-role.sql", { service_role: serviceRole, app_role: readerRole });
        assert.equal(applied.status, 0, `comm-service-role.sql run ${run} failed: ${applied.stderr}`);
      }
    }
    verdict("READY", "after the ops SQL");
    const attrs = (await admin.query("select rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication from pg_roles where rolname=$1", [serviceRole])).rows[0];
    assert.deepEqual(attrs, { rolcanlogin: false, rolsuper: false, rolinherit: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false, rolreplication: false }, "the ops SQL creates the role NOLOGIN with no elevated attribute");

    // 2. Refusals and repair: the ops SQL refuses the CRM login as the service role; the grant function
    //    refuses an unsafe role; the check detects drift and the ops SQL repairs it.
    const asApp = runOpsSql(adminUrl, "comm-service-role.sql", { service_role: readerRole, app_role: readerRole });
    if (asApp.status === 0) issues.push("ops SQL accepted the CRM login as the service role");
    await admin.query(`create role "${unsafeRole}" nologin inherit`);
    unsafeCreated = true;
    await assert.rejects(admin.query("select public.comm_admin_grant_service_role($1)", [unsafeRole]), /COMM_SERVICE_ROLE_UNSAFE/);
    await admin.query(`alter role "${unsafeRole}" noinherit`);
    await admin.query(`grant "${readerRole}" to "${unsafeRole}"`);
    await assert.rejects(admin.query("select public.comm_admin_grant_service_role($1)", [unsafeRole]), /COMM_SERVICE_ROLE_UNSAFE: .* memberships/);
    await assert.rejects(admin.query("select public.comm_admin_grant_service_role('crm_app')"), /COMM_SERVICE_ROLE_INVALID/);
    await admin.query(`alter role "${serviceRole}" createdb inherit`);
    await admin.query(`grant "${readerRole}" to "${serviceRole}"`);
    await admin.query(`grant update on comm.attempt to "${serviceRole}"`);
    verdict("NOT READY", "with CREATEDB, INHERIT, a membership and an extra UPDATE grant");
    const repaired = runOpsSql(adminUrl, "comm-service-role.sql", { service_role: serviceRole, app_role: readerRole });
    assert.equal(repaired.status, 0, `ops SQL repair failed: ${repaired.stderr}`);
    verdict("READY", "after the ops SQL repaired the drift");

    // 3. The operator's step (\password + LOGIN + connection limit), simulated in the disposable cluster.
    await admin.query(`alter role "${serviceRole}" login connection limit 5 password '${password}'`);
    verdict("READY", "with the login enabled");
    await admin.query(`alter role "${serviceRole}" connection limit -1`);
    verdict("NOT READY", "with LOGIN and no connection limit");
    await admin.query(`alter role "${serviceRole}" connection limit 5`);
    // A cluster with `trust` host authentication (the P1_PLAN §9 recipe) accepts any password, so
    // the wrong-password check runs only where passwords are enforced (CI, scram clusters, production).
    const wrong = new Client({ ...conn, user: serviceRole, password: `${password}x` });
    wrong.on("error", () => undefined);
    const wrongResult = await wrong.connect().then(() => "connected", (error: { code?: string }) => error.code ?? "ERROR");
    await wrong.end().catch(() => undefined);
    if (wrongResult === "connected") observed.push("this cluster does not check passwords (trust); the wrong-password check was skipped");
    else if (wrongResult !== "28P01") issues.push(`wrong password: expected 28P01, got ${wrongResult}.`);

    // Fixtures (as the admin): a tenant message and a platform intent the service may reference.
    await admin.query('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now()),($3,$2,now())', [fixture.tenantId, `P1 probe ${suffix}`, fixture.otherTenantId]);
    await admin.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,\'P1 probe\',\'{}\',now())', [fixture.roleId, fixture.tenantId]);
    await admin.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,\'P1 probe\',\'not-a-login-password\',$4,now())', [fixture.userId, fixture.tenantId, `${fixture.userId}@test.invalid`, fixture.roleId]);
    await admin.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,status,dispatcher,"claimId","claimGeneration","leaseExpiresAt")
      values ($1,$2,'EMAIL','p1@probe.invalid','P1 probe','SENDING','COMM_SERVICE',$3,1,clock_timestamp()+interval '10 minutes')`, [fixture.outboxId, fixture.tenantId, claimId]);
    await admin.query(`insert into "PlatformMessageIntent" (id,purpose,category,"subjectUserId",recipient,route,status,"claimId","claimGeneration","leaseExpiresAt","expiresAt","templateId","templateVersion","idempotencyKey","requestHash")
      values ($1,'AUTH_PASSWORD_RESET','AUTHENTICATION',$2,'p1@probe.invalid','SES','SENDING',$5,1,clock_timestamp()+interval '10 minutes',now()+interval '1 hour','auth.password_reset',1,$3,$4)`, [fixture.intentId, fixture.userId, `probe:${suffix}`, "a".repeat(64), claimId]);

    service = new Client({ ...conn, user: serviceRole, password, application_name: "comm-p1-probe" });
    service.on("error", () => undefined);
    await service.connect();
    const as = async (sql: string, args: unknown[] = []) => {
      try {
        await service!.query("begin");
        await service!.query(sql, args);
        await service!.query("commit");
        return null;
      } catch (error) {
        await service!.query("rollback").catch(() => undefined);
        return (error as { code?: string }).code ?? "ERROR";
      }
    };
    const expectCode = async (label: string, expected: string, sql: string, args: unknown[] = []) => {
      const code = await as(sql, args);
      if (code !== expected) issues.push(`${label}: expected ${expected}, got ${code ?? "success"}.`);
    };
    const denied = (label: string, sql: string, args: unknown[] = []) => expectCode(label, "42501", sql, args);
    const allowed = async (label: string, sql: string, args: unknown[] = []) => {
      const code = await as(sql, args);
      if (code) issues.push(`${label}: expected success, got ${code}.`);
    };

    // 4. DENIED: every CRM table (secrets, platform, outboxes, the P1 platform tables and the nonce store).
    for (const table of ["User", "PasswordResetToken", "ApiKey", "CommunicationOutbox", "SecurityPolicy", "PlatformAdmin", "Tenant", "Lead", "AuditLog",
      "Notification", "PlatformAuditLog", "SecretAccess", "SecretKeyCheck", "SchemaMigration", "DomainEventOutbox", "PlatformMessageIntent",
      "PlatformEmailSuppression", "PlatformCommunicationSettings", "CommunicationEventProjection", "CommServiceNonce"]) {
      await denied(`select public."${table}"`, `select 1 from public."${table}" limit 1`);
    }
    await denied("insert DomainEventOutbox (A03 forgery)", `insert into public."DomainEventOutbox" (id) values ('x')`);
    await denied("insert PlatformAuditLog (B21 forgery)", `insert into public."PlatformAuditLog" (id,"actorType",channel,action,"targetType") values ('x','SYSTEM','JOB','FORGED_ROW','TENANT')`);
    await denied("update CommunicationOutbox (claim forgery)", `update public."CommunicationOutbox" set status='SENT' where id=$1`, [fixture.outboxId]);
    await denied("update PlatformMessageIntent (payload theft)", `update public."PlatformMessageIntent" set status='SENT' where id=$1`, [fixture.intentId]);
    await denied("insert CommServiceNonce (replay-store poisoning)", `insert into public."CommServiceNonce" ("keyId",nonce,"expiresAt") values ('k1','abcdefghijklmnop',now())`);
    await denied("insert PlatformEmailSuppression", `insert into public."PlatformEmailSuppression" (id,"addressHash",address,reason) values ('x',$1,'a@b.c','HARD_BOUNCE')`, ["b".repeat(64)]);
    await denied("auth.jwt()", "select auth.jwt()");
    // DDL anywhere, schema creation, ownership changes.
    await denied("create table in public", "create table public.comm_p1_probe (id int)");
    await denied("create table in comm", "create table comm.comm_p1_probe (id int)");
    await denied("create function in comm", "create function comm.comm_p1_probe() returns int language sql as 'select 1'");
    await denied("create view in comm", "create view comm.comm_p1_probe as select 1");
    await denied("create schema", "create schema comm_p1_probe");
    await denied("alter comm table", "alter table comm.attempt add column extra text");
    await denied("create index on comm table", "create index comm_p1_probe_idx on comm.attempt (id)");
    await denied("drop comm table", "drop table comm.attempt");
    await denied("comment on comm table", "comment on table comm.attempt is 'x'");
    await denied("alter comm schema owner", `alter schema comm owner to "${serviceRole}"`);
    // Row security and append-only bypass attempts.
    await denied("disable row security", "alter table comm.attempt disable row level security");
    await denied("no force row security", "alter table comm.attempt no force row level security");
    await denied("drop policy", "drop policy comm_read on comm.attempt");
    await denied("row_security=off read", "set local row_security = off; select count(*) from comm.attempt");
    await denied("disable append-only trigger", "alter table comm.attempt disable trigger comm_no_change");
    await denied("session_replication_role=replica", "set local session_replication_role = replica");
    for (const table of ["attempt", "attempt_result", "provider_event_inbox"]) {
      await denied(`update comm.${table}`, `update comm.${table} set "dbRole"='x'`);
      await denied(`delete comm.${table}`, `delete from comm.${table}`);
      await denied(`truncate comm.${table}`, `truncate comm.${table}`);
    }
    await denied("delete heartbeat", "delete from comm.service_heartbeat");
    await denied("update heartbeat worker (column grant)", `update comm.service_heartbeat set worker='forged'`);
    // Roles and escalation.
    await denied(`set role ${readerRole}`, `set role "${readerRole}"`);
    await denied("create role", "create role comm_p1_probe_role");
    for (const attr of ["superuser", "createrole", "createdb", "bypassrls", "replication", "inherit", "connection limit -1"]) {
      await denied(`alter own role ${attr}`, `alter role "${serviceRole}" ${attr}`);
    }
    await denied("grant a role to itself", `grant "${readerRole}" to "${serviceRole}"`);
    await denied("set session authorization", `set session authorization "${readerRole}"`);
    // Sequences, functions, server files and programs.
    await denied("sequence nextval", `select nextval('public."AutomationEventBacklog_seq_seq"')`);
    for (const fn of ["public.get_user_by_email('x@y.z')", "public.fetch_pending_domain_events(1)", "public.ack_domain_event('x')",
      "public.comm_admin_grant_service_role('x')", "public.comm_admin_grant_crm_reader('x')"]) {
      await denied(`execute ${fn.split("(")[0]}`, `select ${fn}`);
    }
    await denied("pg_read_file", "select pg_read_file('postgresql.conf')");
    await denied("copy to program", "copy (select 1) to program 'true'");
    await denied("lo_import", "select lo_import('/etc/hosts')");
    // ALTER SYSTEM refuses to run inside a transaction block (25001), so outside one.
    const alterSystem = await service.query("alter system set work_mem = '1MB'").then(() => null, (error: { code?: string }) => error.code ?? "ERROR");
    if (alterSystem !== "42501") issues.push(`alter system: expected 42501, got ${alterSystem ?? "success"}.`);
    // A grant the service can't pass on (no grant option): PostgreSQL warns, and PUBLIC still has nothing.
    await as("grant select on comm.attempt to public");
    if ((await admin.query("select has_table_privilege('public', 'comm.attempt', 'SELECT') as ok")).rows[0].ok) issues.push("the service handed SELECT on comm.attempt to PUBLIC");

    // 5. ALLOWED: append-only intake under FORCE row security, FKs checked by the owner, dedupe, heartbeat upsert.
    const attemptId = `att_${randomBytes(12).toString("hex")}`;
    const tenantAttemptId = `att_${randomBytes(12).toString("hex")}`;
    const insertAttempt = (id: string, scope: string, tenantId: string | null, outboxId: string | null, intentId: string | null, number = 1, correlation = `corr:${id}`, claim = claimId, generation = 1) => as(
      `insert into comm.attempt (id,scope,"tenantId","outboxId","platformIntentId","claimId","claimGeneration","attemptNumber","providerAccount","providerRegion","configurationSet","correlationId","startedAt","recordedAt","dbRole")
       values ($1,$2,$3,$4,$5,$6,$9,$7,'433464105528','ap-south-1','unnatify-prod-platform-auth',$8,now(),'2000-01-01','forged')`,
      [id, scope, tenantId, outboxId, intentId, claim, number, correlation, generation]);
    let code = await insertAttempt(attemptId, "PLATFORM", null, null, fixture.intentId);
    if (code) issues.push(`insert platform attempt: expected success, got ${code}.`);
    code = await insertAttempt(tenantAttemptId, "TENANT", fixture.tenantId, fixture.outboxId, null, 2);
    if (code) issues.push(`insert tenant attempt: expected success, got ${code}.`);
    const stamped = (await admin.query('select "dbRole", "recordedAt" > now() - interval \'1 hour\' as fresh from comm.attempt where id=$1', [attemptId])).rows[0];
    if (stamped?.dbRole !== serviceRole || !stamped?.fresh) issues.push(`attempt insert stamp: expected dbRole ${serviceRole} and a fresh recordedAt, got ${JSON.stringify(stamped)}.`);
    // One connection: run the cases one after another, never concurrently.
    // Unknown targets: the BEFORE INSERT claim fence (0183, P0001) answers before the FK would (23503).
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "PLATFORM", null, null, "no-such-intent", 3);
    if (code !== "P0001") issues.push(`attempt with an unknown platform intent: expected the claim fence (P0001), got ${code ?? "success"}.`);
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "TENANT", fixture.tenantId, "no-such-outbox", null, 4);
    if (code !== "P0001") issues.push(`attempt with an unknown outbox: expected the claim fence (P0001), got ${code ?? "success"}.`);
    // The composite key: an attempt can't claim another tenant's message (refused by the fence's lookup).
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "TENANT", fixture.otherTenantId, fixture.outboxId, null, 5);
    if (code !== "P0001") issues.push(`attempt attributing a message to another tenant: expected the claim fence (P0001), got ${code ?? "success"}.`);
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "PLATFORM", fixture.tenantId, null, fixture.intentId, 6);
    if (code !== "23514") issues.push(`platform attempt with a tenant: expected 23514, got ${code ?? "success"}.`);
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "PLATFORM", null, null, fixture.intentId, 1);
    if (code !== "23505") issues.push(`second attempt row for the same claim/generation/number: expected 23505, got ${code ?? "success"}.`);
    // 5b. Review M-3: the claim fence, as the service role. Each case spoils one condition on the
    //     platform intent (or outbox row), expects P0001 with no row written, then restores it.
    const attemptRows = async () => Number((await admin.query(`select count(*) as n from comm.attempt where "claimId" = $1`, [claimId])).rows[0].n);
    const rowsBefore = await attemptRows();
    const fenceCases: Array<[string, string, string, "PLATFORM" | "TENANT", string?]> = [
      ["stale generation (reclaimed as generation 2)", `update "PlatformMessageIntent" set "claimGeneration" = 2 where id = $1`, `update "PlatformMessageIntent" set "claimGeneration" = 1 where id = $1`, "PLATFORM"],
      ["another claim id", `select $1::text`, `select $1::text`, "PLATFORM", `clm_${randomBytes(12).toString("hex")}`],
      ["expired lease (database clock)", `update "PlatformMessageIntent" set "leaseExpiresAt" = clock_timestamp() - interval '1 second' where id = $1`, `update "PlatformMessageIntent" set "leaseExpiresAt" = clock_timestamp() + interval '10 minutes' where id = $1`, "PLATFORM"],
      ["intent not SENDING", `update "PlatformMessageIntent" set status = 'QUEUED' where id = $1`, `update "PlatformMessageIntent" set status = 'SENDING' where id = $1`, "PLATFORM"],
      ["outbox stale generation", `update "CommunicationOutbox" set "claimGeneration" = 2 where id = $1`, `update "CommunicationOutbox" set "claimGeneration" = 1 where id = $1`, "TENANT"],
      ["outbox expired lease", `update "CommunicationOutbox" set "leaseExpiresAt" = clock_timestamp() - interval '1 second' where id = $1`, `update "CommunicationOutbox" set "leaseExpiresAt" = clock_timestamp() + interval '10 minutes' where id = $1`, "TENANT"],
      ["outbox not SENDING", `update "CommunicationOutbox" set status = 'QUEUED' where id = $1`, `update "CommunicationOutbox" set status = 'SENDING' where id = $1`, "TENANT"],
      ["outbox owned by the legacy dispatcher", `update "CommunicationOutbox" set dispatcher = 'LEGACY' where id = $1`, `update "CommunicationOutbox" set dispatcher = 'COMM_SERVICE' where id = $1`, "TENANT"],
    ];
    let fenceNumber = 20;
    for (const [what, spoil, restore, scope, claim = claimId] of fenceCases) {
      const target = scope === "PLATFORM" ? fixture.intentId : fixture.outboxId;
      await admin.query(spoil, [target]);
      fenceNumber += 1;
      code = scope === "PLATFORM"
        ? await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "PLATFORM", null, null, fixture.intentId, fenceNumber, undefined, claim)
        : await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "TENANT", fixture.tenantId, fixture.outboxId, null, fenceNumber, undefined, claim);
      await admin.query(restore, [target]);
      if (code !== "P0001") issues.push(`claim fence, ${what}: expected P0001, got ${code ?? "success"}.`);
    }
    // The current claim is accepted again after every restore (generation 1, fresh lease).
    code = await insertAttempt(`att_${randomBytes(12).toString("hex")}`, "PLATFORM", null, null, fixture.intentId, 40);
    if (code) issues.push(`claim fence, current claim after the refusals: expected success, got ${code}.`);
    if ((await attemptRows()) !== rowsBefore + 1) issues.push(`claim fence: refused inserts wrote rows (expected ${rowsBefore + 1}, got ${await attemptRows()}).`);
    const fenceMessage = await service.query(
      `insert into comm.attempt (id,scope,"platformIntentId","claimId","claimGeneration","attemptNumber","providerAccount","providerRegion","correlationId","startedAt") values ($1,'PLATFORM','no-such-intent',$2,1,41,'a','ap-south-1',$3,now())`,
      [`att_${randomBytes(12).toString("hex")}`, claimId, `corr:${randomBytes(8).toString("hex")}`],
    ).then(() => "success", (error: { code?: string; message?: string }) => `${error.code} ${error.message}`);
    if (!/^P0001 COMM_ATTEMPT_FENCE: /.test(fenceMessage)) issues.push(`claim fence error: expected "P0001 COMM_ATTEMPT_FENCE: ...", got ${fenceMessage}.`);
    // The fence function is not callable (EXECUTE revoked from PUBLIC; firing a trigger needs none).
    await denied("execute comm.attempt_claim_fence", "select comm.attempt_claim_fence()");
    // The communications service's own readiness check, as the service role (catalog + functional probe).
    const servicePool = { query: (sql: string) => service!.query(sql), connect: async () => ({ query: (sql: string, args?: unknown[]) => service!.query(sql, args), release: () => undefined }) };
    const catalog = await checkAttemptFenceCatalog(servicePool as never);
    if (!catalog.ok) issues.push(`service readiness, claim fence catalog check: ${catalog.code}.`);
    const functional = await probeAttemptFence(servicePool as never);
    if (!functional.ok) issues.push(`service readiness, claim fence functional probe: ${functional.code}.`);

    const insertResult = (id: string, attempt: string, outcome: string, providerMessageId: string | null, errorCode: string | null) => as(
      `insert into comm.attempt_result (id,"attemptId",outcome,"providerMessageId","errorCode","finishedAt") values ($1,$2,$3,$4,$5,now())`,
      [id, attempt, outcome, providerMessageId, errorCode]);
    code = await insertResult(`res_${randomBytes(12).toString("hex")}`, attemptId, "ACCEPTED", "0109019b-probe-message", null);
    if (code) issues.push(`insert attempt_result: expected success, got ${code}.`);
    code = await insertResult(`res_${randomBytes(12).toString("hex")}`, attemptId, "REJECTED", null, "MESSAGE_REJECTED");
    if (code !== "23505") issues.push(`second result for one attempt: expected 23505, got ${code ?? "success"}.`);
    code = await insertResult(`res_${randomBytes(12).toString("hex")}`, tenantAttemptId, "ACCEPTED", null, null);
    if (code !== "23514") issues.push(`ACCEPTED without a provider message id: expected 23514, got ${code ?? "success"}.`);
    code = await insertResult(`res_${randomBytes(12).toString("hex")}`, "no-such-attempt-000", "UNKNOWN_ACCEPTANCE", null, "TIMEOUT_AFTER_SEND");
    if (code !== "23503") issues.push(`result for an unknown attempt: expected 23503, got ${code ?? "success"}.`);
    const insertEvent = (id: string, transportKey: string, fingerprint: string, domain: string, isSimulator: boolean) => as(
      `insert into comm.provider_event_inbox (id,source,"transportKey","eventFingerprint","providerAccount","providerRegion","configurationSet","providerMessageId","eventType","bounceType","occurredAt","receivedAt","recipientHash","recipientDomain","isSimulator",tags,"redactedPayload")
       values ($1,'SES_SQS',$2,$3,'433464105528','ap-south-1','unnatify-prod-platform-auth','0109019b-probe-message','BOUNCE','PERMANENT',now(),now(),$4,$5,$6,'{"intentRef":"r1"}','{"bounce":{"bounceType":"Permanent"}}')`,
      [id, transportKey, fingerprint, "c".repeat(64), domain, isSimulator]);
    const fp = randomBytes(32).toString("hex");
    code = await insertEvent(`evt_${randomBytes(12).toString("hex")}`, `sns-${suffix}`, fp, "simulator.amazonses.com", true);
    if (code) issues.push(`insert provider event: expected success, got ${code}.`);
    code = await insertEvent(`evt_${randomBytes(12).toString("hex")}`, `sns-${suffix}`, randomBytes(32).toString("hex"), "simulator.amazonses.com", true);
    if (code !== "23505") issues.push(`transport redelivery (same SNS MessageId): expected 23505, got ${code ?? "success"}.`);
    code = await insertEvent(`evt_${randomBytes(12).toString("hex")}`, `sns-${suffix}-2`, fp, "simulator.amazonses.com", true);
    if (code !== "23505") issues.push(`duplicate publish (same fingerprint): expected 23505, got ${code ?? "success"}.`);
    code = await insertEvent(`evt_${randomBytes(12).toString("hex")}`, `sns-${suffix}-3`, randomBytes(32).toString("hex"), "simulator.amazonses.com", false);
    if (code !== "23514") issues.push(`simulator event labelled as real: expected 23514, got ${code ?? "success"}.`);
    code = await insertEvent(`evt_${randomBytes(12).toString("hex")}`, `sns-${suffix}-4`, randomBytes(32).toString("hex"), "example.com", true);
    if (code !== "23514") issues.push(`real event labelled as simulator: expected 23514, got ${code ?? "success"}.`);
    await allowed("select own comm rows", "select count(*) from comm.attempt; select count(*) from comm.attempt_result; select count(*) from comm.provider_event_inbox");
    await allowed("heartbeat insert", `insert into comm.service_heartbeat (worker,"queueAgesMs",version) values ('probe-${suffix}','{"auth":0}','p1') on conflict (worker) do update set "seenAt"=now(), "queueAgesMs"=excluded."queueAgesMs"`);
    await allowed("heartbeat upsert (update)", `insert into comm.service_heartbeat (worker,"queueAgesMs",version) values ('probe-${suffix}','{"auth":5}','p1') on conflict (worker) do update set "seenAt"=now(), "queueAgesMs"=excluded."queueAgesMs"`);
    const beat = (await admin.query('select "queueAgesMs", "dbRole" from comm.service_heartbeat where worker=$1', [`probe-${suffix}`])).rows[0];
    if (beat?.queueAgesMs?.auth !== 5 || beat?.dbRole !== serviceRole) issues.push(`heartbeat upsert result: ${JSON.stringify(beat)}.`);

    // 6. Not even the owner (or a superuser) can change intake rows: the triggers are ENABLE ALWAYS.
    await assert.rejects(admin.query("update comm.attempt set \"dbRole\"='x' where id=$1", [attemptId]), /COMM_APPEND_ONLY/);
    await assert.rejects(admin.query("delete from comm.provider_event_inbox"), /COMM_APPEND_ONLY/);

    // 7. The CRM login reads every comm table and writes none.
    await admin.query("begin");
    try {
      await admin.query(`set local role "${readerRole}"`);
      for (const table of ["attempt", "attempt_result", "provider_event_inbox", "service_heartbeat"]) {
        const n = Number((await admin.query(`select count(*) as n from comm.${table}`)).rows[0].n);
        if (n < 1) issues.push(`CRM login sees no rows in comm.${table} (expected the probe's rows).`);
      }
    } finally {
      await admin.query("rollback");
    }
    for (const sql of [`insert into comm.service_heartbeat (worker) values ('crm-forged')`, `update comm.service_heartbeat set version='x'`]) {
      await admin.query("begin");
      try {
        await admin.query(`set local role "${readerRole}"`);
        await assert.rejects(admin.query(sql), (error: unknown) => (error as { code?: string }).code === "42501", `CRM login: ${sql}`);
      } finally {
        await admin.query("rollback");
      }
    }

    // 8. Measured, not granted (G2 §3): PUBLIC defaults and what a role may always do to itself.
    if (!(await as("create temporary table comm_p1_temp (id int)"))) observed.push("TEMP on the database (PUBLIC default until the restricted-login release)");
    if ((await service.query("select has_schema_privilege(current_user, 'public', 'USAGE') u")).rows[0].u) observed.push("USAGE on schema public (PUBLIC default; no table grant)");
    if ((await service.query("select has_database_privilege(current_user, 'postgres', 'CONNECT') c")).rows[0].c) observed.push("CONNECT on database postgres (PUBLIC default until the restricted-login release)");
    if (!(await as(`alter role "${serviceRole}" set search_path = comm`))) observed.push("can set its own session defaults (the ops SQL resets them)");
  } finally {
    await service?.end().catch(() => undefined);
    // Remove the probe's rows: the owner/superuser may disable the append-only triggers inside one
    // transaction (they come back ENABLE ALWAYS before commit).
    await admin.query("begin");
    try {
      for (const table of ["attempt_result", "attempt", "provider_event_inbox"]) {
        await admin.query(`alter table comm.${table} disable trigger comm_no_change`);
      }
      await admin.query(`delete from comm.attempt_result where "attemptId" in (select id from comm.attempt where "outboxId"=$1 or "platformIntentId"=$2)`, [fixture.outboxId, fixture.intentId]);
      await admin.query(`delete from comm.attempt where "outboxId"=$1 or "platformIntentId"=$2`, [fixture.outboxId, fixture.intentId]);
      await admin.query(`delete from comm.provider_event_inbox where "transportKey" like $1`, [`sns-${suffix}%`]);
      for (const table of ["attempt_result", "attempt", "provider_event_inbox"]) {
        await admin.query(`alter table comm.${table} enable always trigger comm_no_change`);
      }
      await admin.query("delete from comm.service_heartbeat where worker=$1", [`probe-${suffix}`]);
      await admin.query('delete from "PlatformMessageIntent" where id=$1', [fixture.intentId]);
      await admin.query('delete from "CommunicationOutbox" where id=$1', [fixture.outboxId]);
      await admin.query('delete from "User" where id=$1', [fixture.userId]);
      await admin.query('delete from "Role" where id=$1', [fixture.roleId]);
      await admin.query('delete from "Tenant" where id = any($1)', [[fixture.tenantId, fixture.otherTenantId]]);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback").catch(() => undefined);
      throw error;
    }
    if (unsafeCreated) {
      await admin.query(`drop owned by "${unsafeRole}"`).catch(() => undefined);
      await admin.query(`drop role if exists "${unsafeRole}"`);
    }
  }
  const triggers = (await admin.query("select count(*)::int as n from pg_trigger g join pg_class c on c.oid=g.tgrelid where c.relnamespace='comm'::regnamespace and g.tgname='comm_no_change' and g.tgenabled='A'")).rows[0].n;
  if (triggers !== 3) issues.push(`append-only triggers after cleanup: expected 3 ENABLE ALWAYS, got ${triggers}.`);
  assert.deepEqual(issues, [], `comm_service database isolation (${label}):\n- ${issues.join("\n- ")}`);
  return { observed };
}
