/**
 * Communications P1 WP-10, real PostgreSQL 16 check (local, disposable database only):
 * invitations (hashed single-use 72-hour links, resend ends the previous link, revoke, expiry,
 * purpose binding, one live invitation per user) and the forced password change (owner decision 2:
 * server-side gate on real route handlers, MFA untouched, other sessions revoked, audit rows,
 * existing users unaffected, no plaintext password or raw token stored anywhere).
 *
 *   npx tsx scripts/wp10-auth-native-check.ts seed     # before migration 0175: a pre-existing user
 *   (apply 0175, e.g. as a non-superuser owner)
 *   npx tsx scripts/wp10-auth-native-check.ts verify   # after 0175
 *
 * DATABASE_URL must point at a loopback database whose name starts with "wp10_". Nothing is sent:
 * invitations go to a capturing producer. Console output is captured and checked for secrets.
 */
import { createHash, randomUUID } from "crypto";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";

const phase = process.argv[2];
const url = new URL(process.env.DATABASE_URL ?? "postgresql://invalid");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname), "Loopback database required");
assert.ok(url.pathname.replace(/^\//, "").startsWith("wp10_"), "Disposable wp10_ database required");
assert.notEqual(process.env.NODE_ENV, "production");
process.env.JWT_SECRET ||= "wp10-native-check-secret";
process.env.APP_URL ||= "https://app.unnatify.test";
process.env.REDIS_URL = "";
process.env.ENFORCE_TENANT_RLS = "false";

const captured: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    captured.push(args.map((arg) => (typeof arg === "string" ? arg : (() => { try { return JSON.stringify(arg); } catch { return String(arg); } })())).join(" "));
    original(...args);
  };
}

let checks = 0;
const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; console.log(`  ok  ${label}`); };
async function rejects(run: () => Promise<unknown>, code: string, label: string) {
  await assert.rejects(run, (error: any) => error?.message === code || error?.code === code || error?.constructor?.name === code, `${label} (expected ${code})`);
  checks++;
  console.log(`  ok  ${label}`);
}

async function seed() {
  const { getPool } = await import("../src/lib/db/pool");
  const pool = getPool();
  const tenantId = randomUUID(), roleId = randomUUID(), userId = randomUUID();
  await pool.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'WP-10 native', now())`, [tenantId]);
  await pool.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full","leads":"full"}}', now())`, [roleId, tenantId]);
  await pool.query(
    `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, 'existing.admin@wp10.invalid', 'Existing Admin', $3, $4, 'ACTIVE', now())`,
    [userId, tenantId, await bcrypt.hash("Existing-Pass-2026!", 10), roleId],
  );
  // A reset link issued before the migration (no purpose column yet).
  await pool.query(`insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", "createdBy") values ($1, $2, $3, $4, now() + interval '1 hour', $2)`,
    [randomUUID(), userId, tenantId, createHash("sha256").update("pre-0175-token").digest("hex")]);
  console.log(`seeded tenant ${tenantId}`);
  await pool.end();
}

async function verify() {
  const { getPool } = await import("../src/lib/db/pool");
  const pool = getPool();
  const q = async <T = any>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
  const { signAuthToken, requireCurrentUser } = await import("../src/lib/server/auth");
  const { createUserSession, validateSession } = await import("../src/lib/server/sessions");
  const { getCurrentUserById } = await import("../src/lib/repositories/auth-admin-postgres");
  const onboarding = await import("../src/lib/server/user-onboarding");
  const policy = await import("../src/lib/server/password-policy");
  const { GET: listUsersRoute } = await import("../src/app/api/users/route");
  const { GET: meRoute } = await import("../src/app/api/auth/me/route");
  const { POST: changePasswordRoute } = await import("../src/app/api/auth/change-password/route");
  const { GET: accessStatusRoute } = await import("../src/app/api/users/access-status/route");
  const { POST: acceptRoute } = await import("../src/app/api/auth/invitation/route");
  const { POST: checkRoute } = await import("../src/app/api/auth/invitation/check/route");
  type Producer = import("../src/lib/server/platform-email-dispatch").PlatformIntentProducer;
  type Request_ = import("../src/lib/server/platform-email-dispatch").PlatformEmailRequest;

  const secrets: string[] = [];

  // --- Existing data after the migration --------------------------------------------------------
  const [existing] = await q(`select u.id, u."tenantId", u."roleId", u."mustChangePassword", u."mustChangePasswordSetAt" from "User" u where email = 'existing.admin@wp10.invalid'`);
  check(existing && existing.mustChangePassword === false && existing.mustChangePasswordSetAt === null, "existing user is not forced (mustChangePassword false after 0175)");
  const [oldToken] = await q(`select purpose, "deliveryStatus", "invalidatedReason" from "PasswordResetToken" where "tokenHash" = $1`, [createHash("sha256").update("pre-0175-token").digest("hex")]);
  check(oldToken?.purpose === "RESET" && oldToken.deliveryStatus === null && oldToken.invalidatedReason === null, "pre-existing reset link became purpose RESET");
  check(!!(await policy.passwordRuleForResetToken("pre-0175-token")), "pre-existing reset link still works on the reset page");
  const tenantId = existing.tenantId as string;
  const adminUser = await getCurrentUserById(existing.id);
  assert.ok(adminUser);
  const admin = { ...adminUser, roleId: existing.roleId };

  async function sessionRequest(userId: string, path: string, method = "GET", body?: object, sid?: string) {
    const session = sid ? { id: sid } : await createUserSession({ userId, tenantId });
    const token = await signAuthToken({ sub: userId, email: "x@wp10.invalid", tenantId, sid: session.id } as never);
    return { request: new Request(`http://localhost${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), sid: session.id };
  }
  const existingLeads = await sessionRequest(existing.id, "/api/leads");
  check((await requireCurrentUser(existingLeads.request)).passwordChangeRequired === false, "existing user passes the server gate on an ordinary API");

  // --- Invitations ------------------------------------------------------------------------------
  const sent: Request_[] = [];
  const cancelled: string[] = [];
  const producer: Producer = {
    name: "capture",
    async enqueue(_client, request) { sent.push(request); return { route: "INTENT", initialStatus: "QUEUED", afterCommit: async () => ({ status: "QUEUED" }) }; },
    async cancel(_client, key) { cancelled.push(key); },
  };
  const tokenOf = (request: Request_) => /#token=([a-f0-9]{64})/.exec(request.rendered.text)?.[1] ?? "";
  const hash = (token: string) => createHash("sha256").update(token).digest("hex");

  const invitedEmail = `invitee.${randomUUID().slice(0, 8)}@wp10.invalid`;
  const created = await onboarding.createUserWithInvitation(admin, { name: "Ravi Invitee", email: invitedEmail, roleId: existing.roleId }, { producer });
  const token1 = tokenOf(sent[0]);
  secrets.push(token1);
  check(/^[a-f0-9]{64}$/.test(token1) && !JSON.stringify(created).includes(token1), "invitation reply has no token; the email has a 32-byte token");
  const [row1] = await q(`select * from "PasswordResetToken" where id = $1`, [created.invitation.id]);
  check(row1.tokenHash === hash(token1) && row1.purpose === "INVITE" && row1.deliveryStatus === "QUEUED" && row1.usedAt === null, "only the SHA-256 hash is stored, purpose INVITE, delivery QUEUED");
  const hours = (new Date(row1.expiresAt).getTime() - new Date(row1.createdAt).getTime()) / 3600_000;
  check(Math.abs(hours - 72) < 0.01, `invitation expires 72 hours after creation (${hours.toFixed(3)} h)`);
  const [invitee] = await q(`select id, "mustChangePassword" from "User" where email = $1`, [invitedEmail]);
  check(invitee.mustChangePassword === false, "invited user is not flagged for a forced change");
  check((await q(`select 1 from "AuditLog" where action = 'USER_INVITATION_CREATED' and "entityId" = $1`, [invitee.id])).length === 1, "audit row USER_INVITATION_CREATED");

  // Purpose binding: an invitation is not a reset link.
  check((await policy.passwordRuleForResetToken(token1, "RESET")) === null, "reset page does not accept an invitation token");
  await rejects(() => policy.resetPasswordWithToken(token1, "Whatever-Pass-1!"), "INVALID_OR_EXPIRED_TOKEN", "reset endpoint refuses an invitation token");
  const checkResponse = await checkRoute(new Request("http://localhost/api/auth/invitation/check", { method: "POST", body: JSON.stringify({ token: token1 }) }));
  check((await checkResponse.json()).valid === true, "invitation check endpoint accepts the live token (POST body)");

  // One live invitation per user (concurrent resends cannot leave two working links).
  await rejects(() => pool.query(`insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", purpose) values ($1, $2, $3, 'x', now() + interval '1 day', 'INVITE')`, [randomUUID(), invitee.id, tenantId]), "23505", "unique index refuses a second live invitation");

  // Resend ends the previous link.
  const resent = await onboarding.resendInvitation(admin, invitee.id, { producer });
  const token2 = tokenOf(sent[1]);
  secrets.push(token2);
  const [old1] = await q(`select "usedAt", "invalidatedReason", "invalidatedBy" from "PasswordResetToken" where id = $1`, [created.invitation.id]);
  check(old1.usedAt && old1.invalidatedReason === "SUPERSEDED" && old1.invalidatedBy === admin.id, "resend marks the previous invitation SUPERSEDED");
  check(cancelled.includes(`invite:${created.invitation.id}`), "resend cancels the previous queued email");
  await rejects(() => policy.acceptInvitationWithToken(token1, "Brand-New-Pass-1!"), "INVALID_OR_EXPIRED_TOKEN", "previous invitation link no longer works");
  check(token2 !== token1 && !!(await policy.passwordRuleForResetToken(token2, "INVITE")), "the new invitation link works");

  // Revoke.
  check((await onboarding.revokeInvitation(admin, invitee.id, { producer })).revoked === 1, "revoke ends the open invitation");
  await rejects(() => policy.acceptInvitationWithToken(token2, "Brand-New-Pass-1!"), "INVALID_OR_EXPIRED_TOKEN", "revoked invitation link no longer works");
  await rejects(() => onboarding.revokeInvitation(admin, invitee.id, { producer }), "INVITATION_NOT_PENDING", "nothing left to revoke");
  let status = (await onboarding.listUserAccessStatus(admin)).find((entry) => entry.userId === invitee.id);
  check(status?.invitation?.status === "REVOKED", "admin status shows REVOKED");

  // Expiry.
  const resent3 = await onboarding.resendInvitation(admin, invitee.id, { producer });
  const token3 = tokenOf(sent[2]);
  secrets.push(token3);
  await pool.query(`update "PasswordResetToken" set "expiresAt" = now() - interval '1 second' where id = $1`, [resent3.id]);
  await rejects(() => policy.acceptInvitationWithToken(token3, "Brand-New-Pass-1!"), "INVALID_OR_EXPIRED_TOKEN", "expired invitation link is refused");
  status = (await onboarding.listUserAccessStatus(admin)).find((entry) => entry.userId === invitee.id);
  check(status?.invitation?.status === "EXPIRED", "admin status shows EXPIRED");

  // Accept once (through the real route), then never again.
  await onboarding.resendInvitation(admin, invitee.id, { producer });
  const token4 = tokenOf(sent[3]);
  secrets.push(token4);
  const inviteePassword = "Invitee-Own-Pass-2026!";
  secrets.push(inviteePassword);
  const accepted = await acceptRoute(new Request("http://localhost/api/auth/invitation", { method: "POST", body: JSON.stringify({ token: token4, newPassword: inviteePassword }) }));
  check(accepted.status === 200, "invitation accepted through POST /api/auth/invitation");
  const reused = await acceptRoute(new Request("http://localhost/api/auth/invitation", { method: "POST", body: JSON.stringify({ token: token4, newPassword: "Another-Pass-2026!" }) }));
  check(reused.status === 401, "the same invitation link cannot be used twice");
  const [inviteeAfter] = await q(`select password from "User" where id = $1`, [invitee.id]);
  check(await bcrypt.compare(inviteePassword, inviteeAfter.password), "invitee's own password is set (bcrypt hash)");
  check((await q(`select 1 from "AuditLog" where action = 'USER_INVITATION_ACCEPTED' and "entityId" = $1`, [invitee.id])).length === 1, "audit row USER_INVITATION_ACCEPTED");
  await rejects(() => onboarding.resendInvitation(admin, invitee.id, { producer }), "INVITATION_ALREADY_ACCEPTED", "resend refused once the user set a password");
  check(resent.status === "PENDING", "resend returned a pending summary");

  // --- Forced password change -------------------------------------------------------------------
  const tempPassword = "Temp-Pass-2026!x";
  secrets.push(tempPassword);
  const tempEmail = `temp.${randomUUID().slice(0, 8)}@wp10.invalid`;
  const tempUser = await onboarding.createUserWithTemporaryPassword(admin, { name: "Tara Temp", email: tempEmail, roleId: existing.roleId, password: tempPassword });
  const [flagged] = await q(`select "mustChangePassword", "mustChangePasswordSetAt", password from "User" where id = $1`, [tempUser.id]);
  check(flagged.mustChangePassword === true && flagged.mustChangePasswordSetAt !== null, "admin-set password marks mustChangePassword with a time");
  check(flagged.password !== tempPassword && await bcrypt.compare(tempPassword, flagged.password), "temporary password stored only as a bcrypt hash");
  check((await q(`select 1 from "AuditLog" where action = 'USER_TEMPORARY_PASSWORD_SET' and "entityId" = $1`, [tempUser.id])).length === 1, "audit row USER_TEMPORARY_PASSWORD_SET");

  const other = await sessionRequest(tempUser.id, "/api/users");
  const current = await sessionRequest(tempUser.id, "/api/users");
  const blocked = await listUsersRoute(current.request);
  check(blocked.status === 403 && (await blocked.json()).code === "PASSWORD_CHANGE_REQUIRED", "direct GET /api/users with a valid session is refused (403 PASSWORD_CHANGE_REQUIRED)");
  await rejects(async () => requireCurrentUser((await sessionRequest(tempUser.id, "/api/leads", "POST", {}, current.sid)).request), "PASSWORD_CHANGE_REQUIRED", "direct POST /api/leads is refused");
  await rejects(async () => requireCurrentUser((await sessionRequest(tempUser.id, "/api/users/access-status", "GET", undefined, current.sid)).request), "PASSWORD_CHANGE_REQUIRED", "admin-only status API is refused too");
  const me = await meRoute((await sessionRequest(tempUser.id, "/api/auth/me", "GET", undefined, current.sid)).request);
  check(me.status === 200 && (await me.json()).passwordChangeRequired === true, "GET /api/auth/me answers with passwordChangeRequired");

  const sameAgain = await changePasswordRoute((await sessionRequest(tempUser.id, "/api/auth/change-password", "POST", { currentPassword: tempPassword, newPassword: tempPassword }, current.sid)).request);
  check(sameAgain.status === 400, "the temporary password cannot be kept as the new one");
  const wrongCurrent = await changePasswordRoute((await sessionRequest(tempUser.id, "/api/auth/change-password", "POST", { currentPassword: "wrong", newPassword: "Tara-Own-Pass-2026!" }, current.sid)).request);
  check(wrongCurrent.status === 400, "a wrong temporary password is refused");
  const ownPassword = "Tara-Own-Pass-2026!";
  secrets.push(ownPassword);
  const changed = await changePasswordRoute((await sessionRequest(tempUser.id, "/api/auth/change-password", "POST", { currentPassword: tempPassword, newPassword: ownPassword }, current.sid)).request);
  check(changed.status === 200, "POST /api/auth/change-password succeeds with the temporary password");
  const [cleared] = await q(`select "mustChangePassword", "mustChangePasswordSetAt" from "User" where id = $1`, [tempUser.id]);
  check(cleared.mustChangePassword === false && cleared.mustChangePasswordSetAt === null, "the change clears mustChangePassword");
  check((await validateSession(other.sid)).valid === false, "the user's other session is revoked");
  check((await validateSession(current.sid)).valid === true, "the session that made the change stays valid");
  const audit = (await q(`select action from "AuditLog" where "entityId" = $1 and action in ('PASSWORD_CHANGED', 'REQUIRED_PASSWORD_CHANGE_COMPLETED')`, [tempUser.id])).map((row) => row.action).sort();
  check(JSON.stringify(audit) === JSON.stringify(["PASSWORD_CHANGED", "REQUIRED_PASSWORD_CHANGE_COMPLETED"]), "audit rows PASSWORD_CHANGED and REQUIRED_PASSWORD_CHANGE_COMPLETED");
  const after = await listUsersRoute((await sessionRequest(tempUser.id, "/api/users", "GET", undefined, current.sid)).request);
  check(after.status === 200, "after the change the same session uses ordinary APIs again");
  const statusAdmin = await accessStatusRoute((await sessionRequest(existing.id, "/api/users/access-status", "GET", undefined, existingLeads.sid)).request);
  const statusBody = await statusAdmin.json();
  check(statusAdmin.status === 200 && statusBody.invitationEmail === "OFF" && !JSON.stringify(statusBody).match(/[a-f0-9]{64}/), "admin status API answers, with no token in it");

  // --- No secret anywhere in the database or the logs --------------------------------------------
  const columns = await q<{ table_name: string; column_name: string }>(
    `select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type in ('text', 'character varying', 'json', 'jsonb')`,
  );
  let scanned = 0;
  for (const column of columns) {
    for (const secret of secrets) {
      const [hit] = await q(`select count(*)::int as n from "${column.table_name}" where "${column.column_name}"::text like '%' || $1 || '%'`, [secret]);
      assert.equal(hit.n, 0, `secret found in ${column.table_name}.${column.column_name}`);
      scanned++;
    }
  }
  check(scanned > 0, `no raw token or plaintext password in any text/json column (${columns.length} columns x ${secrets.length} secrets)`);
  const logText = captured.join("\n");
  for (const secret of secrets) assert.ok(!logText.includes(secret), "secret found in console output");
  check(true, "no raw token or plaintext password in console output");

  console.log(`WP-10 native check: ${checks} checks passed`);
  await pool.end();
}

(phase === "seed" ? seed() : phase === "verify" ? verify() : Promise.reject(new Error("usage: seed | verify"))).catch((error) => {
  console.error(error);
  process.exit(1);
});
