/**
 * Communications P1-4.7: the Super Admin platform-email console on real PostgreSQL 16 (a disposable,
 * fully migrated database; never a normal dev database).
 *   1. Removing a canary user cancels ONLY that user's QUEUED SES intents, clearing the sealed payload
 *      in the same statement; SENDING / UNKNOWN_ACCEPTANCE / SMTP / SENT rows and other subjects are
 *      untouched; audit rows (with the count) are written.
 *   2. Switching SES_CANARY -> SMTP cancels every QUEUED SES row; SES -> SES_CANARY cancels only the
 *      subjects outside the canary (platform admins stay included).
 *   3. A row a claim has locked and moved to SENDING while the cancel waits is not cancelled.
 *   4. A failing audit insert rolls the route change and the cancel back (same transaction).
 *   5. Masking: intent list, canary list and suppression list carry no full address; audit rows and
 *      captured log lines contain no address. Manual suppression add / revoke / reveal are audited.
 *   6. Manual decision on flagged intents (platform-comm-resolution.ts): TREAT_AS_SENT, TREAT_AS_FAILED
 *      and CLEAR_FLAG each change the row through the state model with the audit row in the SAME
 *      transaction (equal xmin); a stale view (new attempt evidence) is refused; unflagged rows, an
 *      open attempt inside its lease, impossible transitions, a recorded acceptance (for FAILED) and
 *      tenant rows are refused; a failing audit rolls the decision back; afterwards the claim, expiry
 *      and reconcile jobs never pick the resolved rows up again (never re-queued, never resent).
 * Refuses to run unless CONSOLE_CHECK_EXPECT_DB (name starting "console_") and
 * CONSOLE_CHECK_EXPECT_PORT match current_database() / inet_server_port().
 * Run: CONSOLE_CHECK_EXPECT_DB=console_p147 CONSOLE_CHECK_EXPECT_PORT=55471 DATABASE_URL=... npx tsx scripts/platform-comm-console-native-check.ts
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "pg";
import { getPool } from "../src/lib/db/pool";
import {
  addManualSuppression,
  addPlatformCanaryUser,
  cancelIneligibleQueuedSesIntents,
  changePlatformEmailRoute,
  getPlatformEmailRouteStatus,
  getPlatformMessageOverview,
  listMaskedSuppressions,
  listPlatformIntents,
  removePlatformCanaryUser,
  revealSuppressionAddress,
  revokeSuppression,
} from "../src/lib/server/platform-comm-console";
import { attachManualDecisionEvidence, readManualDecisionEvidence, resolvePlatformManualDecision, type ManualDecisionInput } from "../src/lib/server/platform-comm-resolution";
import { claimCommWork } from "../src/lib/server/comm-claims";
import { expireCommIntents, reconcileCommAttempts } from "../src/lib/server/comm-intent-jobs";
import { readCommOperationSettings } from "../src/lib/server/comm-operation-support";

delete process.env.SYSTEM_SMTP_HOST;
delete process.env.SYSTEM_EMAIL_FROM;

const captured: string[] = [];
for (const level of ["log", "warn", "error", "info"] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
    original(...args);
  };
}

let passed = 0;
function ok(label: string) {
  passed += 1;
  process.stdout.write(`ok ${passed} - ${label}\n`);
}

const run = randomBytes(3).toString("hex");
const id = (name: string) => `${name}-${run}`;
const ADDR = {
  admin: `admin.${run}@platform.test`,
  u1: `uma.${run}@alpha.test`,
  u2: `vik.${run}@beta.test`,
  u3: `wen.${run}@gamma.test`,
  u4: `xia.${run}@delta.test`,
};
const SEALED = "v2:not-real-ciphertext-native-check";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function main() {
  const expectedDb = process.env.CONSOLE_CHECK_EXPECT_DB ?? "";
  const expectedPort = Number(process.env.CONSOLE_CHECK_EXPECT_PORT ?? "0");
  assert.ok(/^console_[a-z0-9_]+$/.test(expectedDb), "CONSOLE_CHECK_EXPECT_DB must name a disposable console_* database");
  const pool = getPool();
  const where = (await pool.query<{ db: string; port: number }>(`select current_database() as db, inet_server_port() as port`)).rows[0];
  assert.equal(where.db, expectedDb, "connected to an unexpected database");
  assert.equal(Number(where.port), expectedPort, "connected to an unexpected port");
  ok(`connected to ${where.db} on port ${where.port}`);

  // ---- seed --------------------------------------------------------------------------------
  const tenant = id("t");
  const role = id("role");
  await pool.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Console check', now())`, [tenant]);
  await pool.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, null, 'console', '{}'::jsonb, now())`, [role]);
  const users: Array<[string, string, string | null]> = [
    [id("admin"), ADDR.admin, null], [id("u1"), ADDR.u1, tenant], [id("u2"), ADDR.u2, tenant], [id("u3"), ADDR.u3, tenant], [id("u4"), ADDR.u4, tenant],
  ];
  for (const [userId, email, tenantId] of users) {
    await pool.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`,
      [userId, tenantId, email, `Name ${userId}`, role]);
  }
  await pool.query(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}'::jsonb, now())`, [id("pa"), id("admin")]);
  const admin = { id: id("admin") };
  const [U1, U2, U3, U4, ADMIN] = [id("u1"), id("u2"), id("u3"), id("u4"), id("admin")];
  const addrOf: Record<string, string> = { [U1]: ADDR.u1, [U2]: ADDR.u2, [U3]: ADDR.u3, [U4]: ADDR.u4, [ADMIN]: ADDR.admin };

  let seq = 0;
  async function intent(subject: string, route: "SES" | "SMTP", status: string, extra: { manual?: boolean } = {}) {
    seq += 1;
    const intentId = id(`i${seq}`);
    const sealed = route === "SES" && ["QUEUED", "SENDING", "UNKNOWN_ACCEPTANCE"].includes(status) ? SEALED : null;
    await pool.query(
      `insert into "PlatformMessageIntent" (id, purpose, category, "subjectUserId", "subjectTenantId", recipient, route, status, "expiresAt", "sealedPayload",
         "templateId", "templateVersion", "idempotencyKey", "requestHash", "claimId", "leaseExpiresAt", "acceptedAt", "needsManualDecision")
       values ($1, 'AUTH_PASSWORD_RESET', 'AUTHENTICATION', $2, $3, $4, $5, $6, now() + interval '1 hour', $7, 'auth.password_reset', 1, $8, $9,
         case when $6 = 'SENDING' then $10 end, case when $6 = 'SENDING' then now() + interval '5 minutes' end,
         case when $6 = 'SENT' then now() end, $11)`,
      [intentId, subject, subject === ADMIN ? null : tenant, addrOf[subject], route, status, sealed, `console:${intentId}`, sha(intentId),
        `claim${randomBytes(10).toString("hex")}`, extra.manual ?? false],
    );
    return intentId;
  }
  const state = async (intentId: string) => (await pool.query<{ status: string; sealed: boolean; errorCode: string | null }>(
    `select status, "sealedPayload" is not null as sealed, "errorCode" from "PlatformMessageIntent" where id = $1`, [intentId])).rows[0];
  const auditRows = async (action: string) => (await pool.query<{ reason: string | null; before: unknown; after: unknown; metadata: Record<string, unknown> | null; actorType: string; actorUserId: string; targetId: string | null }>(
    `select reason, before, after, metadata, "actorType", "actorUserId", "targetId" from "PlatformAuditLog" where action = $1 and "actorUserId" = $2 order by "occurredAt", id`, [action, ADMIN])).rows;

  await pool.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = 'SES_CANARY', "canaryUserIds" = $1::text[] where id = 'singleton'`, [[U1, U2]]);
  const q1 = await intent(U1, "SES", "QUEUED");
  const s1 = await intent(U1, "SES", "SENDING");
  const k1 = await intent(U1, "SES", "UNKNOWN_ACCEPTANCE", { manual: true });
  const m1 = await intent(U1, "SMTP", "QUEUED");
  const sent1 = await intent(U1, "SES", "SENT");
  const q2 = await intent(U2, "SES", "QUEUED");
  const q3 = await intent(U3, "SES", "QUEUED");
  const qa = await intent(ADMIN, "SES", "QUEUED");
  ok("seeded 5 users (1 platform admin), 8 platform intents, route SES_CANARY with 2 canary users");

  // ---- 1. canary removal ----------------------------------------------------------------------
  const removed = await removePlatformCanaryUser(admin, { userId: U1, reason: "canary finished for u1" }, { requestId: "native-1" });
  assert.equal(removed.cancelledQueuedSesIntents, 1);
  assert.deepEqual(await state(q1), { status: "CANCELLED", sealed: false, errorCode: "ROUTE_CHANGED" });
  assert.deepEqual(await state(s1), { status: "SENDING", sealed: true, errorCode: null });
  assert.deepEqual(await state(k1), { status: "UNKNOWN_ACCEPTANCE", sealed: true, errorCode: null });
  assert.equal((await state(m1)).status, "QUEUED");
  assert.equal((await state(sent1)).status, "SENT");
  for (const other of [q2, q3, qa]) assert.deepEqual(await state(other), { status: "QUEUED", sealed: true, errorCode: null });
  ok("canary removal cancelled only u1's QUEUED SES row (payload cleared); SENDING, UNKNOWN_ACCEPTANCE, SMTP, SENT and other subjects untouched");
  const removedAudit = await auditRows("PLATFORM_EMAIL_CANARY_USER_REMOVED");
  assert.equal(removedAudit.length, 1);
  assert.equal(removedAudit[0].reason, "canary finished for u1");
  assert.deepEqual(removedAudit[0].before, { canaryUserIds: [U1, U2] });
  assert.deepEqual(removedAudit[0].after, { canaryUserIds: [U2] });
  const cancelAudit1 = await auditRows("PLATFORM_EMAIL_INTENTS_CANCELLED");
  assert.equal(cancelAudit1.length, 1);
  assert.equal(cancelAudit1[0].metadata?.cancelled, 1);
  assert.equal(cancelAudit1[0].targetId, U1);
  ok("canary removal audited (before/after list, reason) plus PLATFORM_EMAIL_INTENTS_CANCELLED with count 1");

  await assert.rejects(removePlatformCanaryUser(admin, { userId: ADMIN, reason: "not listed" }), /CANARY_NOT_LISTED/);
  await assert.rejects(addPlatformCanaryUser(admin, { userId: ADMIN, reason: "admins are implicit" }), /CANARY_ALREADY_INCLUDED/);
  const added = await addPlatformCanaryUser(admin, { email: ADDR.u3.toUpperCase(), reason: "add u3 to the canary" });
  assert.deepEqual(added, { userId: U3, canaryUserCount: 2 });
  assert.equal((await auditRows("PLATFORM_EMAIL_CANARY_USER_ADDED")).length, 1);
  ok("canary add by email (case-insensitive) audited; platform admin refused as already included; unlisted removal refused");

  // ---- without the platform's own SMTP account --------------------------------------------------
  assert.equal((await getPlatformEmailRouteStatus()).smtpSetUp, false);
  await assert.rejects(changePlatformEmailRoute(admin, { route: "SMTP", expectedRoute: "SES_CANARY", confirmation: "SMTP", reason: "no account here" }), /SMTP_NOT_SET_UP/);
  assert.equal((await auditRows("PLATFORM_EMAIL_ROUTE_CHANGED")).length, 0);
  ok("no SMTP account on the server: switching to SMTP is refused and nothing is audited");
  // The rest is the drill as it was while the account was set (nothing is sent through it here).
  process.env.SYSTEM_SMTP_HOST = "smtp.example.invalid";
  process.env.SYSTEM_EMAIL_FROM = "no-reply@example.invalid";
  assert.equal((await getPlatformEmailRouteStatus()).smtpSetUp, true);

  // ---- route status / preview / masking ---------------------------------------------------------
  const status = await getPlatformEmailRouteStatus();
  assert.equal(status.route, "SES_CANARY");
  assert.deepEqual(status.cancelPreview, { SMTP: 3, SES_CANARY: 0, SES: 0 });
  assert.deepEqual(status.canaryUsers.map(u => [u.userId, u.emailMasked, u.pendingSesIntents]), [[U2, `v***@beta.test`, 1], [U3, `w***@gamma.test`, 1]]);
  assert.ok(status.platformAdmins.some(a => a.userId === ADMIN && a.emailMasked === "a***@platform.test"));
  for (const address of Object.values(ADDR)) assert.ok(!JSON.stringify(status).includes(address), "route status leaked an address");
  ok("route status: cancel preview SMTP=3 / SES_CANARY=0, canary and admin emails masked, no full address in the payload");

  // ---- 3. concurrency: a claim that wins the row lock -------------------------------------------
  const claimer = new Client({ connectionString: process.env.DATABASE_URL });
  await claimer.connect();
  await claimer.query("begin");
  await claimer.query(`select id from "PlatformMessageIntent" where id = $1 for update`, [q2]);
  const cancelClient = await pool.connect();
  let raced: Promise<{ total: number }>;
  try {
    await cancelClient.query("begin");
    raced = cancelIneligibleQueuedSesIntents(cancelClient, { systemEmailRoute: "SMTP", canaryUserIds: [] }, [U2]);
    await new Promise(resolve => setTimeout(resolve, 300));
    await claimer.query(`update "PlatformMessageIntent" set status = 'SENDING', "claimId" = $2, "claimGeneration" = "claimGeneration" + 1, "leaseExpiresAt" = now() + interval '5 minutes' where id = $1`,
      [q2, `claim${randomBytes(10).toString("hex")}`]);
    await claimer.query("commit");
    const result = await raced;
    await cancelClient.query("rollback");
    assert.equal(result.total, 0);
  } finally {
    cancelClient.release();
    await claimer.end();
  }
  assert.deepEqual(await state(q2), { status: "SENDING", sealed: true, errorCode: null });
  ok("a row claimed (SENDING) while the cancel waited on its lock is skipped, not cancelled");

  // ---- 4. a failing audit rolls everything back ---------------------------------------------------
  await pool.query(`create or replace function public.console_check_fail_audit() returns trigger language plpgsql as $$ begin
      if new.action = 'PLATFORM_EMAIL_ROUTE_CHANGED' then raise exception 'console check: audit refused'; end if; return new; end $$`);
  await pool.query(`create trigger console_check_fail_audit before insert on "PlatformAuditLog" for each row execute function public.console_check_fail_audit()`);
  try {
    await assert.rejects(changePlatformEmailRoute(admin, { route: "SMTP", expectedRoute: "SES_CANARY", confirmation: "SMTP", reason: "should roll back" }));
  } finally {
    await pool.query(`drop trigger console_check_fail_audit on "PlatformAuditLog"`);
    await pool.query(`drop function public.console_check_fail_audit()`);
  }
  assert.equal((await pool.query(`select "systemEmailRoute" from "PlatformCommunicationSettings"`)).rows[0].systemEmailRoute, "SES_CANARY");
  assert.deepEqual(await state(q3), { status: "QUEUED", sealed: true, errorCode: null });
  ok("an audit insert failure rolled back the route change and the cancel (same transaction)");

  await assert.rejects(changePlatformEmailRoute(admin, { route: "SMTP", expectedRoute: "SES_CANARY", confirmation: "SES", reason: "wrong confirmation" }), /CONFIRMATION_MISMATCH/);
  await assert.rejects(changePlatformEmailRoute(admin, { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "stale view" }), /SETTINGS_CHANGED/);
  assert.equal((await auditRows("PLATFORM_EMAIL_ROUTE_CHANGED")).length, 0);
  ok("wrong typed confirmation and a stale expected route change nothing and write no audit row");

  // ---- 2. route switches ------------------------------------------------------------------------
  const toSmtp = await changePlatformEmailRoute(admin, { route: "SMTP", expectedRoute: "SES_CANARY", confirmation: "SMTP", reason: "rollback drill" }, { requestId: "native-2" });
  assert.equal(toSmtp.cancelledQueuedSesIntents, 2); // q3 (u3) and qa (admin); q2 is SENDING now
  for (const cancelled of [q3, qa]) assert.deepEqual(await state(cancelled), { status: "CANCELLED", sealed: false, errorCode: "ROUTE_CHANGED" });
  assert.deepEqual(await state(s1), { status: "SENDING", sealed: true, errorCode: null });
  assert.deepEqual(await state(k1), { status: "UNKNOWN_ACCEPTANCE", sealed: true, errorCode: null });
  assert.equal((await state(q2)).status, "SENDING");
  const routeAudit = await auditRows("PLATFORM_EMAIL_ROUTE_CHANGED");
  assert.equal(routeAudit.length, 1);
  assert.deepEqual([routeAudit[0].before, routeAudit[0].after, routeAudit[0].reason, routeAudit[0].metadata?.cancelledQueuedSesIntents], [{ systemEmailRoute: "SES_CANARY" }, { systemEmailRoute: "SMTP" }, "rollback drill", 2]);
  const cancelAudit2 = await auditRows("PLATFORM_EMAIL_INTENTS_CANCELLED");
  assert.equal(cancelAudit2.length, 2);
  assert.equal(cancelAudit2[1].metadata?.cancelled, 2);
  ok("SES_CANARY -> SMTP cancelled every remaining QUEUED SES row (2), left SENDING/UNKNOWN_ACCEPTANCE alone, audited before/after/reason/count");

  await changePlatformEmailRoute(admin, { route: "SES", expectedRoute: "SMTP", confirmation: "SES", reason: "cutover drill" });
  const q4 = await intent(U4, "SES", "QUEUED");
  const qa2 = await intent(ADMIN, "SES", "QUEUED");
  const q3b = await intent(U3, "SES", "QUEUED");
  const toCanary = await changePlatformEmailRoute(admin, { route: "SES_CANARY", expectedRoute: "SES", confirmation: "SES_CANARY", reason: "back to staff only" });
  assert.equal(toCanary.cancelledQueuedSesIntents, 1);
  assert.equal((await state(q4)).status, "CANCELLED");
  assert.equal((await state(qa2)).status, "QUEUED");
  assert.equal((await state(q3b)).status, "QUEUED");
  assert.equal((await auditRows("PLATFORM_EMAIL_ROUTE_CHANGED")).length, 3);
  ok("SMTP -> SES cancels nothing; SES -> SES_CANARY cancels only the non-canary subject (admin and listed u3 kept)");

  // ---- 5. overview, intent list masking -----------------------------------------------------------
  const overview = await getPlatformMessageOverview("24h");
  const direct = (await pool.query<{ n: string }>(`select count(*) as n from "PlatformMessageIntent" where "createdAt" >= now() - interval '24 hours'`)).rows[0];
  assert.equal(overview.total, Number(direct.n));
  assert.ok((overview.byStatus.CANCELLED ?? 0) >= 4 && (overview.byRoute.SES ?? 0) >= 10 && (overview.byCategory.AUTHENTICATION ?? 0) >= 11);
  assert.ok(overview.needsManualDecision >= 1);
  const page1 = await listPlatformIntents({ window: "24h", limit: 5 });
  const page2 = await listPlatformIntents({ window: "24h", limit: 5, cursor: page1.nextCursor! });
  assert.equal(page1.rows.length, 5);
  assert.ok(page2.rows.length >= 1 && !page2.rows.some(r => page1.rows.some(p => p.id === r.id)));
  const manualOnly = await listPlatformIntents({ window: "24h", limit: 50, manual: "true" });
  assert.ok(manualOnly.rows.some(r => r.id === k1 && r.needsManualDecision));
  const allRows = [...page1.rows, ...page2.rows, ...manualOnly.rows];
  for (const row of allRows) {
    assert.ok(!("recipient" in row) && !("sealedPayload" in row));
    assert.match(row.recipientMasked, /^.\*\*\*@[a-z.]+$/);
  }
  const listText = JSON.stringify(allRows);
  for (const address of Object.values(ADDR)) assert.ok(!listText.includes(address));
  assert.ok(!listText.includes(SEALED));
  ok("overview counts match the table; keyset pages don't overlap; manual-decision filter works; recipients masked, no payload");

  // ---- 5b. suppressions -------------------------------------------------------------------------
  const sup = await addManualSuppression(admin, { address: ADDR.u4.toUpperCase(), reason: "user asked to stop" });
  assert.equal(sup.addressMasked, "x***@delta.test");
  await assert.rejects(addManualSuppression(admin, { address: ADDR.u4, reason: "again" }), /ALREADY_SUPPRESSED/);
  const supRow = (await pool.query(`select reason, "createdBy", address from "PlatformEmailSuppression" where id = $1`, [sup.id])).rows[0];
  assert.deepEqual(supRow, { reason: "MANUAL", createdBy: ADMIN, address: ADDR.u4 });
  const listed = await listMaskedSuppressions({ state: "ACTIVE", limit: 50, address: ADDR.u4 });
  assert.equal(listed.rows.length, 1);
  assert.equal(listed.rows[0].addressMasked, "x***@delta.test");
  assert.ok(!JSON.stringify(listed).includes(ADDR.u4));
  const revealed = await revealSuppressionAddress(admin, { id: sup.id, reason: "support ticket 42" });
  assert.equal(revealed.address, ADDR.u4);
  await revokeSuppression(admin, { id: sup.id, reason: "address confirmed working" });
  await assert.rejects(revokeSuppression(admin, { id: sup.id, reason: "twice" }), /ALREADY_REVOKED/);
  const revokedRow = (await pool.query(`select "revokedAt" is not null as revoked, "revokedBy", "revokeReason" from "PlatformEmailSuppression" where id = $1`, [sup.id])).rows[0];
  assert.deepEqual(revokedRow, { revoked: true, revokedBy: ADMIN, revokeReason: "address confirmed working" });
  for (const action of ["PLATFORM_EMAIL_SUPPRESSION_MANUAL_ADDED", "PLATFORM_EMAIL_SUPPRESSION_REVEALED", "PLATFORM_EMAIL_SUPPRESSION_REVOKED"]) {
    const rows = await auditRows(action);
    assert.equal(rows.length, 1, action);
    assert.equal(rows[0].metadata?.recipientDomain, "delta.test");
  }
  ok("manual suppression add / reveal / revoke each audited in the same transaction (domain only); list masked; revoke is an update with reason");


  // ---- 6. manual decisions on flagged intents -----------------------------------------------------
  const claimIdFor = () => `claim${randomBytes(10).toString("hex")}`;
  async function unknownIntent(subject: string, flagged: boolean) {
    const intentId = await intent(subject, "SES", "UNKNOWN_ACCEPTANCE", { manual: flagged });
    const claimId = claimIdFor();
    await pool.query(`update "PlatformMessageIntent" set "claimId" = $2, "claimGeneration" = 1, attempts = 1, "errorCode" = 'UNKNOWN_ACCEPTANCE_OPEN' where id = $1`, [intentId, claimId]);
    return { intentId, claimId };
  }
  /**
   * comm.attempt (+ optional result), written the way the service does it: the 0183 fence accepts an
   * attempt only while the row is SENDING under that claim with a live lease, so the row is put in
   * SENDING for the insert and back to UNKNOWN_ACCEPTANCE (lease cleared) in the same transaction.
   * `ageSeconds` > 0 back-dates startedAt AND the trigger-stamped recordedAt.
   */
  async function attemptFor(target: { intentId: string; claimId: string }, attemptNumber: number, ageSeconds: number, outcome: "ACCEPTED" | "UNKNOWN_ACCEPTANCE" | null) {
    const attemptId = `att_${randomBytes(12).toString("hex")}`;
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`update "PlatformMessageIntent" set status = 'SENDING', "leaseExpiresAt" = now() + interval '5 minutes' where id = $1 and "claimId" = $2`, [target.intentId, target.claimId]);
      // Disposable database only: the stamp trigger is switched off inside this transaction so the
      // attempt can look old, and switched back to ENABLE ALWAYS before commit (asserted below).
      if (ageSeconds > 0) await client.query(`alter table comm.attempt disable trigger comm_stamp`);
      await client.query(
        `insert into comm.attempt (id, scope, "platformIntentId", "claimId", "claimGeneration", "attemptNumber", "providerAccount", "providerRegion", "configurationSet", "correlationId", "startedAt", "recordedAt")
         values ($1, 'PLATFORM', $2, $3, 1, $4, '433464105528', 'ap-south-1', 'unnatify-prod-platform', $5, now() - make_interval(secs => $6::int), now() - make_interval(secs => $6::int))`,
        [attemptId, target.intentId, target.claimId, attemptNumber, `corr-${attemptId}`, ageSeconds]);
      if (ageSeconds > 0) await client.query(`alter table comm.attempt enable always trigger comm_stamp`);
      if (outcome) {
        await client.query(
          `insert into comm.attempt_result (id, "attemptId", outcome, "providerMessageId", "errorCode", "finishedAt") values ($1, $2, $3, $4, $5, now() - make_interval(secs => $6::int))`,
          [`res_${randomBytes(12).toString("hex")}`, attemptId, outcome, outcome === "ACCEPTED" ? `0109019b-${randomBytes(6).toString("hex")}` : null, outcome === "ACCEPTED" ? null : "SES_TIMEOUT", Math.max(ageSeconds - 5, 0)]);
      }
      await client.query(`update "PlatformMessageIntent" set status = 'UNKNOWN_ACCEPTANCE', "leaseExpiresAt" = null where id = $1`, [target.intentId]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    return attemptId;
  }
  const full = async (intentId: string) => (await pool.query<{ status: string; sealed: boolean; errorCode: string | null; manual: boolean; acceptedAt: Date | null; attempts: number; generation: number; claimId: string | null; nextAttemptAt: Date }>(
    `select status, "sealedPayload" is not null as sealed, "errorCode", "needsManualDecision" as manual, "acceptedAt", attempts, "claimGeneration" as generation, "claimId", "nextAttemptAt"
       from "PlatformMessageIntent" where id = $1`, [intentId])).rows[0];
  const evidenceOf = async (intentId: string) => (await readManualDecisionEvidence([intentId])).get(intentId)!;
  const decide = (intentId: string, action: ManualDecisionInput["action"], expectedStatus: ManualDecisionInput["expectedStatus"], expectedVersion: string, extra: Partial<ManualDecisionInput> = {}) =>
    resolvePlatformManualDecision(admin, { intentId, scope: "PLATFORM", action, expectedStatus, expectedVersion, confirmation: action, reason: `native check ${action.toLowerCase()}`, ...extra }, { requestId: "native-6" });
  const decisionAudits = async (intentId: string) => (await pool.query<{ action: string; reason: string; before: unknown; after: unknown; metadata: Record<string, unknown>; xmin: string; targetTenantId: string | null }>(
    `select action, reason, before, after, metadata, xmin::text as xmin, "targetTenantId" from "PlatformAuditLog" where "targetType" = 'PLATFORM_MESSAGE_INTENT' and "targetId" = $1 order by "occurredAt", id`, [intentId])).rows;
  const intentXmin = async (intentId: string) => (await pool.query<{ xmin: string }>(`select xmin::text as xmin from "PlatformMessageIntent" where id = $1`, [intentId])).rows[0].xmin;

  const kS = await unknownIntent(U2, true);
  await attemptFor(kS, 1, 600, "UNKNOWN_ACCEPTANCE");
  const kF = await unknownIntent(U3, true);
  await attemptFor(kF, 1, 600, null); // open, but started 10 minutes ago: its 300 s claim lease is long over
  const kL = await unknownIntent(U2, true);
  await attemptFor(kL, 1, 0, null); // open and just started: may still be inside its lease
  const kU = await unknownIntent(U2, false);
  const kA = await unknownIntent(U3, true);
  await attemptFor(kA, 1, 600, "ACCEPTED");
  const kR = await unknownIntent(U2, true);
  const sentF = await intent(U2, "SES", "SENT", { manual: true });
  const expF = await intent(U3, "SES", "EXPIRED", { manual: true });
  await pool.query(`update "PlatformMessageIntent" set "errorCode" = 'UNKNOWN_ACCEPTANCE_EXPIRED' where id = $1`, [expF]);
  const trig = (await pool.query<{ tgenabled: string }>(`select tgenabled from pg_trigger where tgname = 'comm_stamp' and tgrelid = 'comm.attempt'::regclass`)).rows[0];
  assert.equal(trig.tgenabled, "A", "comm.attempt stamp trigger must be back to ENABLE ALWAYS");
  ok("seeded flagged UNKNOWN_ACCEPTANCE rows (recorded UNKNOWN result / old open attempt / fresh open attempt / ACCEPTED result / none), an unflagged one, flagged SENT and EXPIRED rows; stamp trigger restored");

  // The console list carries the evidence on flagged rows only.
  const flaggedPage = await listPlatformIntents({ window: "24h", limit: 100, manual: "true" });
  const withEvidence = await attachManualDecisionEvidence(flaggedPage.rows);
  const ev = (intentId: string) => withEvidence.find(row => row.id === intentId)?.manualDecision ?? null;
  assert.deepEqual([ev(kS.intentId)?.attempts, ev(kS.intentId)?.results.UNKNOWN_ACCEPTANCE, ev(kS.intentId)?.latestResult?.errorCode, ev(kS.intentId)?.allowedActions], [1, 1, "SES_TIMEOUT", ["TREAT_AS_SENT", "TREAT_AS_FAILED"]]);
  assert.deepEqual([ev(kF.intentId)?.openAttempts, ev(kF.intentId)?.attemptInLiveLease, ev(kF.intentId)?.allowedActions], [1, false, ["TREAT_AS_SENT", "TREAT_AS_FAILED"]]);
  assert.deepEqual([ev(kL.intentId)?.openAttempts, ev(kL.intentId)?.attemptInLiveLease, ev(kL.intentId)?.allowedActions], [1, true, []]);
  assert.deepEqual([ev(kA.intentId)?.results.ACCEPTED, ev(kA.intentId)?.hasProviderMessageId, ev(kA.intentId)?.allowedActions], [1, false, ["TREAT_AS_SENT"]]);
  assert.deepEqual(ev(sentF)?.allowedActions, ["CLEAR_FLAG"]);
  assert.deepEqual(ev(expF)?.allowedActions, ["CLEAR_FLAG"]);
  assert.ok(!withEvidence.some(row => row.id === kU.intentId), "unflagged row in the manual-only list");
  const plainPage = await attachManualDecisionEvidence((await listPlatformIntents({ window: "24h", limit: 100 })).rows);
  assert.equal(plainPage.find(row => row.id === kU.intentId)?.manualDecision, null);
  const evidenceText = JSON.stringify(withEvidence);
  for (const address of Object.values(ADDR)) assert.ok(!evidenceText.includes(address));
  assert.ok(!evidenceText.includes(SEALED) && !evidenceText.includes("0109019b-"));
  ok("message list: evidence (attempts, results, latest result, live lease, allowed decisions) on flagged rows only; masked; no payload or provider id");

  // Stale view: new attempt evidence after the admin looked.
  const v1 = ev(kS.intentId)!.version;
  await attemptFor(kS, 2, 300, "UNKNOWN_ACCEPTANCE");
  const v2 = (await evidenceOf(kS.intentId)).version;
  assert.notEqual(v1, v2);
  await assert.rejects(decide(kS.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v1), /INTENT_CHANGED/);
  await assert.rejects(decide(kS.intentId, "TREAT_AS_SENT", "SENT", v2), /INTENT_CHANGED/);
  await assert.rejects(decide(kS.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v2, { confirmation: "TREAT_AS_FAILED" }), /CONFIRMATION_MISMATCH/);
  assert.deepEqual(await state(kS.intentId), { status: "UNKNOWN_ACCEPTANCE", sealed: true, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" });
  assert.equal((await decisionAudits(kS.intentId)).length, 0);
  ok("stale view refused: a new attempt result changes the version (INTENT_CHANGED), a wrong expected status too, a wrong confirmation too; nothing written, no audit row");

  // TREAT_AS_SENT.
  const sentResult = await decide(kS.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v2);
  assert.deepEqual(sentResult, { intentId: kS.intentId, action: "TREAT_AS_SENT", status: "SENT", needsManualDecision: false });
  const afterSent = await full(kS.intentId);
  assert.deepEqual([afterSent.status, afterSent.sealed, afterSent.errorCode, afterSent.manual, afterSent.acceptedAt !== null, afterSent.attempts, afterSent.generation],
    ["SENT", false, "MANUAL_TREATED_AS_SENT", false, true, 1, 1]);
  const sentAudit = await decisionAudits(kS.intentId);
  assert.equal(sentAudit.length, 1);
  assert.deepEqual([sentAudit[0].action, sentAudit[0].reason, sentAudit[0].before, sentAudit[0].after, sentAudit[0].targetTenantId],
    ["PLATFORM_EMAIL_INTENT_TREATED_AS_SENT", "native check treat_as_sent",
      { status: "UNKNOWN_ACCEPTANCE", needsManualDecision: true, errorCode: "UNKNOWN_ACCEPTANCE_OPEN" },
      { status: "SENT", needsManualDecision: false, errorCode: "MANUAL_TREATED_AS_SENT" }, null]);
  assert.deepEqual([sentAudit[0].metadata.attempts, (sentAudit[0].metadata.results as Record<string, number>).UNKNOWN_ACCEPTANCE], [2, 2]);
  assert.equal(sentAudit[0].xmin, await intentXmin(kS.intentId), "audit row and intent change must share one transaction");
  ok("TREAT_AS_SENT: SENT, acceptedAt set, payload cleared, flag off, MANUAL_TREATED_AS_SENT; audit row (before/after/reason/evidence counts) in the same transaction (equal xmin)");

  // TREAT_AS_FAILED (old open attempt: lease long over).
  const failedResult = await decide(kF.intentId, "TREAT_AS_FAILED", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kF.intentId)).version);
  assert.equal(failedResult.status, "FAILED");
  const afterFailed = await full(kF.intentId);
  assert.deepEqual([afterFailed.status, afterFailed.sealed, afterFailed.errorCode, afterFailed.manual, afterFailed.acceptedAt], ["FAILED", false, "MANUAL_TREATED_AS_FAILED", false, null]);
  const failedAudit = await decisionAudits(kF.intentId);
  assert.deepEqual([failedAudit.length, failedAudit[0].action, failedAudit[0].metadata.openAttempts], [1, "PLATFORM_EMAIL_INTENT_TREATED_AS_FAILED", 1]);
  assert.equal(failedAudit[0].xmin, await intentXmin(kF.intentId));
  ok("TREAT_AS_FAILED: FAILED, payload cleared, flag off, MANUAL_TREATED_AS_FAILED, no acceptance; audit row in the same transaction");

  // CLEAR_FLAG on SENT and EXPIRED; impossible transitions refused.
  await assert.rejects(decide(sentF, "TREAT_AS_FAILED", "SENT", (await evidenceOf(sentF)).version), /STATUS_NOT_RESOLVABLE/);
  await assert.rejects(decide(expF, "TREAT_AS_SENT", "EXPIRED", (await evidenceOf(expF)).version), /STATUS_NOT_RESOLVABLE/);
  await assert.rejects(decide(kR.intentId, "CLEAR_FLAG", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kR.intentId)).version), /STATUS_NOT_RESOLVABLE/);
  await decide(sentF, "CLEAR_FLAG", "SENT", (await evidenceOf(sentF)).version);
  await decide(expF, "CLEAR_FLAG", "EXPIRED", (await evidenceOf(expF)).version);
  const [clearedSent, clearedExpired] = [await full(sentF), await full(expF)];
  assert.deepEqual([clearedSent.status, clearedSent.manual, clearedSent.errorCode], ["SENT", false, null]);
  assert.deepEqual([clearedExpired.status, clearedExpired.manual, clearedExpired.errorCode], ["EXPIRED", false, "UNKNOWN_ACCEPTANCE_EXPIRED"]);
  for (const cleared of [sentF, expF]) {
    const rows = await decisionAudits(cleared);
    assert.deepEqual([rows.length, rows[0].action], [1, "PLATFORM_EMAIL_INTENT_FLAG_CLEARED"]);
    assert.equal(rows[0].xmin, await intentXmin(cleared));
  }
  ok("CLEAR_FLAG on flagged SENT and EXPIRED rows: status and code unchanged, flag off, audited in the same transaction; TREAT_AS_* on them and CLEAR_FLAG on UNKNOWN_ACCEPTANCE refused");

  // Refusals: unflagged, live lease, recorded acceptance, tenant rows.
  await assert.rejects(decide(kU.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kU.intentId)).version), /NOT_FLAGGED/);
  await assert.rejects(decide(kL.intentId, "TREAT_AS_FAILED", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kL.intentId)).version), /ATTEMPT_IN_PROGRESS/);
  await assert.rejects(decide(kA.intentId, "TREAT_AS_FAILED", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kA.intentId)).version), /ACCEPTANCE_EVIDENCE_EXISTS/);
  await assert.rejects(decide(kS.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v2, { scope: "TENANT" }), /TENANT_SCOPE_NOT_SUPPORTED/);
  const outboxId = id("outbox");
  await pool.query(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, body) values ($1, $2, 'EMAIL', $3, 'native check')`, [outboxId, tenant, `outbox.${run}@epsilon.test`]);
  await assert.rejects(decide(outboxId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v2), /TENANT_SCOPE_NOT_SUPPORTED/);
  await assert.rejects(decide(id("missing"), "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", v2), /INTENT_NOT_FOUND/);
  for (const refused of [kU, kL, kA]) {
    const row = await full(refused.intentId);
    assert.deepEqual([row.status, row.sealed], ["UNKNOWN_ACCEPTANCE", true]);
    assert.equal((await decisionAudits(refused.intentId)).length, 0);
  }
  ok("refused with nothing written and no audit row: unflagged row, open attempt inside its lease, FAILED over a recorded ACCEPTED result, scope TENANT, a CommunicationOutbox id, an unknown id");

  // A failing audit insert rolls the decision back.
  await pool.query(`create or replace function public.console_check_fail_decision() returns trigger language plpgsql as $$ begin
      if new.action = 'PLATFORM_EMAIL_INTENT_TREATED_AS_SENT' then raise exception 'console check: decision audit refused'; end if; return new; end $$`);
  await pool.query(`create trigger console_check_fail_decision before insert on "PlatformAuditLog" for each row execute function public.console_check_fail_decision()`);
  try {
    await assert.rejects(decide(kR.intentId, "TREAT_AS_SENT", "UNKNOWN_ACCEPTANCE", (await evidenceOf(kR.intentId)).version));
  } finally {
    await pool.query(`drop trigger console_check_fail_decision on "PlatformAuditLog"`);
    await pool.query(`drop function public.console_check_fail_decision()`);
  }
  const rolledBack = await full(kR.intentId);
  assert.deepEqual([rolledBack.status, rolledBack.sealed, rolledBack.manual, rolledBack.errorCode, rolledBack.acceptedAt], ["UNKNOWN_ACCEPTANCE", true, true, "UNKNOWN_ACCEPTANCE_OPEN", null]);
  ok("an audit insert failure rolled the TREAT_AS_SENT decision back (row still UNKNOWN_ACCEPTANCE, flagged, payload sealed)");

  // Never re-queued, never resent: the claim, expiry and reconcile paths leave resolved rows alone.
  const before = { sent: await full(kS.intentId), failed: await full(kF.intentId) };
  await pool.query(`update "PlatformCommunicationSettings" set "systemEmailRoute" = 'SES' where id = 'singleton'`);
  const platformOnly = readCommOperationSettings({});
  const claimed = await claimCommWork({ contractVersion: 1, workload: "auth", batchSize: 25 }, { settings: platformOnly });
  assert.ok(claimed.ok);
  const claimedIds = claimed.value.claims.map(claim => claim.intentRef);
  for (const resolved of [kS.intentId, kF.intentId, sentF, expF]) assert.ok(!claimedIds.includes(resolved), "a resolved intent was claimed");
  await expireCommIntents({ now: new Date(Date.now() + 2 * 3600_000), settings: platformOnly });
  await reconcileCommAttempts({ settings: platformOnly });
  const after = { sent: await full(kS.intentId), failed: await full(kF.intentId) };
  for (const key of ["sent", "failed"] as const) {
    assert.deepEqual(
      [after[key].status, after[key].manual, after[key].attempts, after[key].generation, after[key].claimId, after[key].sealed, after[key].nextAttemptAt.getTime()],
      [before[key].status, false, before[key].attempts, before[key].generation, before[key].claimId, false, before[key].nextAttemptAt.getTime()]);
  }
  const due = (await pool.query(`select id from "PlatformMessageIntent" where id = any($1::text[]) and status in ('QUEUED', 'SENDING')`, [[kS.intentId, kF.intentId, sentF, expF]])).rows;
  assert.equal(due.length, 0);
  ok(`never re-queued: after a claim (${claimedIds.length} other row(s) claimed), the expiry job (+2 h) and reconcile, the resolved rows keep status, attempts, generation, claim and nextAttemptAt; none is QUEUED/SENDING`);

  // ---- no address in audit rows or logs ------------------------------------------------------------
  const auditText = JSON.stringify((await pool.query(`select * from "PlatformAuditLog" where "actorUserId" = $1`, [ADMIN])).rows);
  for (const address of Object.values(ADDR)) assert.ok(!auditText.toLowerCase().includes(address), "an audit row contains an address");
  const auditCount = (await pool.query<{ n: string }>(`select count(*) as n from "PlatformAuditLog" where "actorUserId" = $1`, [ADMIN])).rows[0].n;
  const logText = captured.join("\n").toLowerCase();
  for (const address of Object.values(ADDR)) assert.ok(!logText.includes(address), "a log line contains an address");
  ok(`no address in any of the ${auditCount} audit rows written by this run, nor in captured log output`);

  await pool.end();
  process.stdout.write(`# ${passed} checks passed\n`);
}

main().catch(async error => {
  process.stderr.write(`not ok - ${error instanceof Error ? `${error.name}: ${error.message}` : "failure"}\n`);
  process.exitCode = 1;
  await getPool().end().catch(() => undefined);
});
