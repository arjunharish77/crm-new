import { randomUUID, randomBytes, createHash } from "crypto";
import bcrypt from "bcryptjs";
import { query, queryOne, execute, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { getEffectiveSecurityPolicy, getEffectiveSecurityPolicyForAuthUser } from "@/lib/server/security-policy";
import { createAuditLog } from "@/lib/server/crm";
import { MAX_PASSWORD_LENGTH } from "@/lib/server/sign-in-input";
import { recordPlatformAuditBestEffort, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { createUserNotificationForActor } from "@/lib/server/notifications";
import { revokeAllOtherSessions, revokeAllSessionsForUser } from "@/lib/server/sessions";
import { withTransaction } from "@/lib/db/transaction";
import { withClient } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { getTenantContext } from "@/lib/db/tenant-context";
import { endSignInLocks } from "@/lib/server/sign-in-locks";
import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";
import { platformAppBaseUrl, platformReplyTo, renderPlatformTemplate } from "@/lib/server/platform-email-templates";
import { enqueuePlatformEmailInOwnTransaction, platformAuthEmailRoute } from "@/lib/server/comm-platform-producer";

const RESET_TOKEN_HOURS = 1;

type TenantUser = { id: string; tenantId: string | null };
type PasswordPolicy = { minPasswordLength: number; requireUppercase: boolean; requireLowercase: boolean; requireNumbers: boolean; requireSpecialChars: boolean; preventPasswordReuse: number; passwordExpiryDays: number };

export class PasswordPolicyError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super("PASSWORD_POLICY_VIOLATION");
    this.errors = errors;
  }
}

function hashToken(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

export function validatePasswordStrength(password: string, policy: PasswordPolicy): string[] {
  const errors: string[] = [];
  if (password.length < policy.minPasswordLength) errors.push(`Must be at least ${policy.minPasswordLength} characters`);
  if (password.length > MAX_PASSWORD_LENGTH) errors.push(`Must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (policy.requireUppercase && !/[A-Z]/.test(password)) errors.push("Must include an uppercase letter");
  if (policy.requireLowercase && !/[a-z]/.test(password)) errors.push("Must include a lowercase letter");
  if (policy.requireNumbers && !/[0-9]/.test(password)) errors.push("Must include a number");
  if (policy.requireSpecialChars && !/[^A-Za-z0-9]/.test(password)) errors.push("Must include a special character");
  return errors;
}

// The policy as plain requirements, for the password forms (UI/UX plan Phase 3, "one password
// rule"): every place that sets a password shows the same rule the server enforces.
export function describePasswordPolicy(policy: PasswordPolicy): string[] {
  const rules = [`At least ${policy.minPasswordLength} characters`];
  if (policy.requireUppercase) rules.push("An uppercase letter");
  if (policy.requireLowercase) rules.push("A lowercase letter");
  if (policy.requireNumbers) rules.push("A number");
  if (policy.requireSpecialChars) rules.push("A symbol, such as ! or #");
  if (policy.preventPasswordReuse > 0) rules.push(`Not one of your last ${policy.preventPasswordReuse} passwords`);
  return rules;
}

// The rule as the password forms need it: the plain requirements plus the flags they check as
// you type. Contains nothing about the user or workspace beyond the rule itself, so it can be
// shown before sign-in (expired password, reset link).
export function passwordRuleForForms(policy: PasswordPolicy) {
  return {
    rules: describePasswordPolicy(policy),
    minPasswordLength: policy.minPasswordLength,
    requireUppercase: policy.requireUppercase,
    requireLowercase: policy.requireLowercase,
    requireNumbers: policy.requireNumbers,
    requireSpecialChars: policy.requireSpecialChars,
  };
}

// A link only works on the page for its own purpose (WP-10): a reset link is not an invitation
// and an invitation is not a reset link.
export type PasswordTokenPurpose = "RESET" | "INVITE";

// The rule for a reset link's (or invitation's) workspace, or null when the link isn't valid any more.
export async function passwordRuleForResetToken(rawToken: string, purpose: PasswordTokenPurpose = "RESET") {
  const row = await queryOneAsSystem<TenantUser>(
    `select "userId" as id, "tenantId" from "PasswordResetToken" where "tokenHash" = $1 and purpose = $2 and "usedAt" is null and "expiresAt" > now()`,
    [hashToken(rawToken), purpose],
  );
  if (!row) return null;
  return passwordRuleForForms(await getEffectiveSecurityPolicyForAuthUser(row));
}

function assertPasswordMeetsPolicy(policy: PasswordPolicy, password: string) {
  const errors = validatePasswordStrength(password, policy);
  if (errors.length) throw new PasswordPolicyError(errors);
  return policy;
}

// SecurityPolicy.passwordExpiryDays -- 0 (or a user with no recorded change date, e.g. one
// created before this feature shipped whose backfill somehow didn't reach) never expires.
export function isPasswordExpired(passwordChangedAt: string | null, policy: { passwordExpiryDays: number }): boolean {
  if (!policy.passwordExpiryDays || policy.passwordExpiryDays <= 0) return false;
  if (!passwordChangedAt) return false;
  const deadline = new Date(passwordChangedAt).getTime() + policy.passwordExpiryDays * 24 * 60 * 60 * 1000;
  return Date.now() > deadline;
}

type LockedPasswordUser = TenantUser & { password: string | null; passwordChangedAt: string | null; mustChangePassword?: boolean | null };

// Private auth-only transaction selection. Tenant writes use the normal restricted path.
// Null-tenant platform accounts cannot use tenant RLS: only already-proven auth flows reach
// this private branch, which rechecks saved active platform membership under the user lock.
// No caller can request an owner transaction or pass arbitrary SQL through an exported API.
async function passwordTransaction<T>(user: TenantUser, work: (client: Queryable) => Promise<T>): Promise<T> {
  if (user.tenantId !== null) return withTransaction(user, work);
  return withClient(async client => {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id','',true),set_config('app.user_id',$1,true),set_config('app.role_id','',true)", [user.id]);
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) { await client.query("rollback"); throw error; }
  });
}

async function lockPasswordUser(user: TenantUser, client: Queryable): Promise<LockedPasswordUser> {
  const row = await queryOne<LockedPasswordUser>(
    `select u.id,u."tenantId",u.password,u."passwordChangedAt",u."mustChangePassword"
     from "User" u where u.id=$1 and u."tenantId" is not distinct from $2::text
       and u."deletedAt" is null and u.status='ACTIVE'
     for update of u`, [user.id, user.tenantId], client,
  );
  if (!row) throw new Error("PASSWORD_SUBJECT_UNAVAILABLE");
  // A separate statement rechecks tenant state after any wait for the User lock.
  const tenant = row.tenantId ? await queryOne<{ status: string }>('select status from "Tenant" where id=$1', [row.tenantId], client) : null;
  if (tenant?.status !== "ACTIVE") {
    // Tenant runtime needs no global PlatformAdmin table grant. Reuse the held owner client
    // in legacy/platform paths; only an exceptional restricted tenant check uses CRM discovery.
    const platform = await queryOneAsSystem(
      'select id from "PlatformAdmin" where "userId"=$1 and "isActive"=true', [row.id],
      !row.tenantId || process.env.ENFORCE_TENANT_RLS !== "true" ? client : undefined,
    );
    if (!platform) throw new Error("PASSWORD_SUBJECT_UNAVAILABLE");
  }
  return row;
}

async function applyNewPassword(user: LockedPasswordUser, newPassword: string, policy: PasswordPolicy, client: Queryable) {
  if (policy.preventPasswordReuse > 0) {
    // Include the current password even on older accounts with no history backfill.
    const history = await query<{ passwordHash: string }>(
      `select "passwordHash" from "PasswordHistory" where "userId"=$1 and "tenantId" is not distinct from $2::text
       order by "createdAt" desc,id desc limit $3`, [user.id, user.tenantId, policy.preventPasswordReuse], client,
    );
    for (const hash of [user.password, ...history.map(row => row.passwordHash)]) {
      if (hash && await bcrypt.compare(newPassword, hash)) throw new PasswordPolicyError([`Cannot reuse any of your last ${policy.preventPasswordReuse} password(s)`]);
    }
  }
  const passwordHash = await bcrypt.hash(newPassword, 10);
  // Setting one's own password by any path (change, expired change, reset link, invitation) ends
  // an administrator-required change (WP-10, owner decision 2).
  const changed = await execute(
    `update "User" set password=$1,"passwordChangedAt"=clock_timestamp(),"mustChangePassword"=false,"mustChangePasswordSetAt"=null
     where id=$2 and "tenantId" is not distinct from $3::text and password is not distinct from $4::text`,
    [passwordHash, user.id, user.tenantId, user.password], client,
  );
  if (changed !== 1) throw new Error("PASSWORD_SUBJECT_UNAVAILABLE");
  await execute(
    `insert into "PasswordHistory" (id,"userId","tenantId","passwordHash","createdAt") values ($1,$2,$3,$4,clock_timestamp())`,
    [randomUUID(), user.id, user.tenantId, passwordHash], client,
  );
  // A successful password change also invalidates sibling reset links for this credential.
  await execute(`update "PasswordResetToken" set "usedAt"=clock_timestamp() where "userId"=$1 and "tenantId" is not distinct from $2::text and "usedAt" is null`, [user.id, user.tenantId], client);
}

const PLATFORM_PASSWORD_ACTIONS: Record<string, string> = {
  PASSWORD_CHANGED: "PLATFORM_PASSWORD_CHANGED",
  PASSWORD_CHANGED_AFTER_EXPIRY: "PLATFORM_PASSWORD_EXPIRED_CHANGED",
  PASSWORD_RESET_COMPLETED: "PLATFORM_PASSWORD_RESET",
};

async function auditPasswordChange(user: TenantUser, action: string, client: Queryable) {
  if (user.tenantId) {
    await createAuditLog(user as any, action, "USER", user.id, null, null, null, client);
    return;
  }
  // B21: a platform (no-workspace) account's change goes to the platform audit on the same
  // private owner client, so a failed audit rolls the password change back too.
  await writePlatformAuditRow(client, {
    actor: { kind: "USER", userId: user.id }, action: PLATFORM_PASSWORD_ACTIONS[action] ?? "PLATFORM_PASSWORD_CHANGED",
    target: { type: "USER", id: user.id }, channel: "HTTP",
  });
}

// Security events about an account: the workspace's audit log, or the platform audit for a
// platform account with no workspace (B21; standalone and best effort, as before: a failure is
// logged and never blocks the sign-in).
export async function recordAccountSecurityEvent(
  user: { id: string; tenantId: string | null },
  tenantAction: string,
  details: { metadata?: Record<string, unknown> | null; sourceIp?: string | null; anonymous?: boolean; outcome?: "SUCCEEDED" | "DENIED" } = {},
) {
  if (user.tenantId) {
    await createAuditLog(user as any, tenantAction, "USER", user.id, null, null, details.metadata ?? null).catch(() => undefined);
    return;
  }
  await recordPlatformAuditBestEffort({
    actor: details.anonymous ? { kind: "ANONYMOUS" } : { kind: "USER", userId: user.id },
    action: `PLATFORM_${tenantAction}`,
    target: { type: "USER", id: user.id },
    outcome: details.outcome ?? "SUCCEEDED",
    metadata: details.metadata ?? null,
    sourceIp: details.sourceIp ?? null,
    channel: "HTTP",
  });
}

// ---------------------------------------------------------------------------------------------
// Self-service change (logged in, knows the current password) and the expired-password
// forced-change (post-login, current password already proven correct by the login attempt
// itself -- see signPasswordChangeToken in auth.ts).
// ---------------------------------------------------------------------------------------------

export async function changeOwnPassword(user: TenantUser, currentPassword: string, newPassword: string) {
  const ambient = getTenantContext();
  if (ambient?.tenantId && ambient.tenantId !== user.tenantId) throw new Error("INVALID_CURRENT_PASSWORD");
  await passwordTransaction(user, async client => {
    const locked = await lockPasswordUser(user, client);
    if (!locked.password || !await bcrypt.compare(currentPassword, locked.password)) throw new Error("INVALID_CURRENT_PASSWORD");
    const policy = assertPasswordMeetsPolicy(await getEffectiveSecurityPolicy(user.tenantId, client), newPassword);
    // A required change (administrator-set temporary password) must actually replace it, even
    // where the workspace allows password reuse.
    if (locked.mustChangePassword && await bcrypt.compare(newPassword, locked.password)) throw new PasswordPolicyError(["Choose a password that is different from the temporary one"]);
    await applyNewPassword(locked, newPassword, policy, client);
    // The session making the change stays; every other one ends (it may have been opened with the
    // temporary password by someone else).
    const currentSessionId = (user as { sessionId?: string | null }).sessionId;
    if (currentSessionId) await revokeAllOtherSessions(user.id, currentSessionId, user.id, client);
    else await revokeAllSessionsForUser(user.id, "PASSWORD_CHANGED", client);
    await auditPasswordChange(user, "PASSWORD_CHANGED", client);
    if (locked.mustChangePassword && user.tenantId) {
      await createAuditLog(user as any, "REQUIRED_PASSWORD_CHANGE_COMPLETED", "USER", user.id, { mustChangePassword: true }, { mustChangePassword: false }, { otherSessionsRevoked: true }, client);
    }
  });
}

export async function changeExpiredPassword(user: TenantUser, newPassword: string, passwordChangeToken: string) {
  // Reuse the existing signature/purpose/expiry validator; do not accept an arbitrary saved
  // subject as a credential. Revalidate after locking too, including time spent waiting.
  const { verifyPasswordChangeToken } = await import("@/lib/server/auth");
  if (await verifyPasswordChangeToken(passwordChangeToken) !== user.id) throw new Error("PASSWORD_CHANGE_NO_LONGER_VALID");
  await passwordTransaction(user, async client => {
    const locked = await lockPasswordUser(user, client);
    if (await verifyPasswordChangeToken(passwordChangeToken) !== locked.id) throw new Error("PASSWORD_CHANGE_NO_LONGER_VALID");
    const policy = assertPasswordMeetsPolicy(await getEffectiveSecurityPolicyForAuthUser(user, client), newPassword);
    // The first successful change makes the credential fresh. All outstanding five-minute
    // continuation tokens then fail, even when several requests waited on this same row.
    if (!isPasswordExpired(locked.passwordChangedAt, policy)) throw new Error("PASSWORD_CHANGE_NO_LONGER_VALID");
    await applyNewPassword(locked, newPassword, policy, client);
    await revokeAllSessionsForUser(user.id, "PASSWORD_CHANGED_AFTER_EXPIRY", client);
    await auditPasswordChange(user, "PASSWORD_CHANGED_AFTER_EXPIRY", client);
  });
}

// ---------------------------------------------------------------------------------------------
// Admin-mediated reset ("reset-token expiry" checklist sub-item) -- see migration 0079's
// comment for why this is admin-generated-and-shared rather than emailed: this app has no
// system/transactional email sender, only a tenant-configurable marketing pipeline that would
// silently do nothing for the (most) tenants that haven't configured an email provider.
// ---------------------------------------------------------------------------------------------

export async function adminGeneratePasswordResetToken(adminUser: TenantUser, targetUserId: string, targetTenantId: string) {
  const target = await queryOne<{ id: string }>(`select id from "User" where id = $1 and "tenantId" = $2`, [targetUserId, targetTenantId]);
  if (!target) throw new Error("USER_NOT_FOUND");

  const rawToken = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + RESET_TOKEN_HOURS * 60 * 60 * 1000).toISOString();
  await execute(
    `insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), targetUserId, targetTenantId, hashToken(rawToken), expiresAt, adminUser.id, new Date().toISOString()],
  );
  await createAuditLog(adminUser as any, "PASSWORD_RESET_TOKEN_ISSUED", "USER", targetUserId, null, null, { issuedBy: adminUser.id }).catch(() => undefined);
  return { token: rawToken, expiresAt, expiresInSeconds: RESET_TOKEN_HOURS * 60 * 60 };
}

// Self-service reset (decision 16): "Forgot password?" emails a one-hour, single-use link through
// the platform's SMTP account (lib/server/system-email). The caller always gets the same answer
// and doesn't wait for this to finish, so neither the reply nor its timing says whether an
// account exists. Only active users in workspaces that aren't suspended get an email; a new link
// replaces any earlier unused one.
export async function requestPasswordResetByEmail(emailInput: string) {
  const email = emailInput.trim().toLowerCase();
  // Intent mode (WP-12A, G-3): the SMTP account is needed only if the intent is routed to SMTP; an
  // SES-routed intent is created without it, and an SMTP-routed one is recorded FAILED
  // (SYSTEM_EMAIL_NOT_CONFIGURED) with no fallback. Default (smtp) mode: unchanged.
  const intentMode = platformAuthEmailRoute() === "intent";
  if (!email || (!intentMode && !isSystemEmailConfigured())) return;
  const user = await queryOneAsSystem<{ id: string; tenantId: string | null; name: string | null; status: string; tenantStatus: string | null }>(
    `select u.id, u."tenantId", u.name, u.status, t.status as "tenantStatus"
     from "User" u left join "Tenant" t on t.id = u."tenantId"
     where lower(u.email) = $1 limit 1`,
    [email],
  );
  if (!user || user.status !== "ACTIVE" || user.tenantStatus === "SUSPENDED") return;
  if (intentMode) return requestPasswordResetThroughIntent(user, email);

  const rawToken = randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RESET_TOKEN_HOURS * 60 * 60 * 1000).toISOString();
  // Earlier reset links end; a pending invitation (purpose INVITE) is left alone.
  await executeAsSystem(`update "PasswordResetToken" set "expiresAt" = $1 where "userId" = $2 and purpose = 'RESET' and "usedAt" is null and "expiresAt" > $1`, [now.toISOString(), user.id]);
  await executeAsSystem(
    `insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, $2, $6)`,
    [randomUUID(), user.id, user.tenantId, hashToken(rawToken), expiresAt, now.toISOString()],
  );
  // P1-4.1: the text lives in the versioned platform template (moved verbatim). P1-4.2 (token and
  // sealed intent in one transaction) is requestPasswordResetThroughIntent, behind
  // PLATFORM_AUTH_EMAIL_ROUTE=intent; by default this is the SMTP path exactly as before.
  const rendered = renderPlatformTemplate("auth.password_reset", { name: user.name, link: `${platformAppBaseUrl()}/reset-password?token=${rawToken}` });
  await sendSystemEmail({ to: email, subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo: platformReplyTo() });
  await recordAccountSecurityEvent({ id: user.id, tenantId: user.tenantId }, "PASSWORD_RESET_REQUESTED", { anonymous: true });
}

// P1-4.2 (WP-12A), PLATFORM_AUTH_EMAIL_ROUTE=intent: the same token rules, but the earlier links'
// end, the new token and its sealed intent ("reset:<tokenId>") commit together in one CRM owner
// transaction (platform users included, D23), and a newer link cancels the older link's still-queued
// intent so an outdated link is not delivered after a newer one. The only network work is the single
// send of an SMTP-routed intent after the commit; an SES-routed intent is sent by the service. No
// SMTP fallback. The raw token exists only in the rendered email (sealed for SES).
async function requestPasswordResetThroughIntent(user: { id: string; tenantId: string | null; name: string | null }, email: string) {
  const rawToken = randomBytes(32).toString("hex");
  const tokenId = randomUUID();
  await enqueuePlatformEmailInOwnTransaction(async (tx, producer) => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + RESET_TOKEN_HOURS * 60 * 60 * 1000);
    const ended = (await tx.query<{ id: string }>(
      `update "PasswordResetToken" set "expiresAt" = $1 where "userId" = $2 and purpose = 'RESET' and "usedAt" is null and "expiresAt" > $1 returning id`,
      [now.toISOString(), user.id],
    )).rows;
    await tx.query(
      `insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", "createdBy", "createdAt")
       values ($1, $2, $3, $4, $5, $2, $6)`,
      [tokenId, user.id, user.tenantId, hashToken(rawToken), expiresAt.toISOString(), now.toISOString()],
    );
    for (const row of ended) await producer.cancel(tx, `reset:${row.id}`);
    const rendered = renderPlatformTemplate("auth.password_reset", { name: user.name, link: `${platformAppBaseUrl()}/reset-password?token=${rawToken}` });
    return producer.enqueue(tx, {
      purpose: "AUTH_PASSWORD_RESET", subjectUserId: user.id, subjectTenantId: user.tenantId, recipient: email,
      rendered, expiresAt, idempotencyKey: `reset:${tokenId}`,
    });
  });
  await recordAccountSecurityEvent({ id: user.id, tenantId: user.tenantId }, "PASSWORD_RESET_REQUESTED", { anonymous: true });
}

// WP07 (F04): PRE_AUTH, disposition B -- the token is opaque; which tenant it belongs to is
// exactly what this lookup discovers, so it must search across every tenant with no context.
export async function resetPasswordWithToken(rawToken: string, newPassword: string) {
  return consumePasswordToken(rawToken, newPassword, "RESET");
}

// WP-10 (Q6): an invitation is a single-use set-password link with the same rules as a reset link;
// it only works for purpose INVITE. Audited as an accepted invitation.
export async function acceptInvitationWithToken(rawToken: string, newPassword: string) {
  return consumePasswordToken(rawToken, newPassword, "INVITE");
}

async function consumePasswordToken(rawToken: string, newPassword: string, purpose: PasswordTokenPurpose) {
  const tokenHash = hashToken(rawToken);
  const row = await queryOneAsSystem<{ id: string; userId: string; tenantId: string | null }>(
    `select id,"userId","tenantId" from "PasswordResetToken" where "tokenHash"=$1 and purpose=$2 and "usedAt" is null and "expiresAt">clock_timestamp()`, [tokenHash, purpose],
  );
  if (!row) throw new Error("INVALID_OR_EXPIRED_TOKEN");
  const user = { id: row.userId, tenantId: row.tenantId };
  await passwordTransaction(user, async client => {
    // All password flows lock the User first, serializing different reset links and normal
    // changes too. Never trust the discovery snapshot after waiting for another request.
    const locked = await lockPasswordUser(user, client);
    const valid = await queryOne<{ id: string }>(
      `update "PasswordResetToken" set "usedAt"=clock_timestamp()
       where id=$1 and "userId"=$2 and "tenantId" is not distinct from $3::text
         and "tokenHash"=$4 and purpose=$5 and "usedAt" is null and "expiresAt">clock_timestamp() returning id`,
      [row.id, user.id, user.tenantId, tokenHash, purpose], client,
    );
    if (!valid) throw new Error("INVALID_OR_EXPIRED_TOKEN");
    const policy = assertPasswordMeetsPolicy(await getEffectiveSecurityPolicyForAuthUser(user, client), newPassword);
    await applyNewPassword(locked, newPassword, policy, client);
    await revokeAllSessionsForUser(user.id, purpose === "INVITE" ? "INVITATION_ACCEPTED" : "PASSWORD_RESET", client);
    if (purpose === "INVITE" && user.tenantId) {
      await createAuditLog(user as any, "USER_INVITATION_ACCEPTED", "USER", user.id, null, null, { invitationId: row.id }, client);
    } else {
      await auditPasswordChange(user, "PASSWORD_RESET_COMPLETED", client);
    }
  });
  // The person has shown that the mailbox is theirs: no lock is left at any place (AUTH-06).
  await endSignInLocks(user.id);
}

// ---------------------------------------------------------------------------------------------
// Suspicious login alerts -- reuses the raw ingredients the session-management pass already
// captures (UserSession.ipAddress history) rather than a new fingerprinting mechanism. Must be
// called BEFORE the new session row for this login is created, or it would always find itself
// as "a session from this IP" and never fire.
// ---------------------------------------------------------------------------------------------

// WP07 (F04): PRE_AUTH, disposition B -- its single caller, login-flow.ts's
// issueSessionForUser, runs entirely pre-session (both the plain-login and post-MFA success
// paths call it before any tenant context is established).
export async function checkSuspiciousLogin(user: TenantUser, ip: string | null) {
  if (!ip) return;
  const priorSessions = await queryAsSystem<{ id: string }>(`select id from "UserSession" where "userId" = $1 limit 1`, [user.id]);
  if (priorSessions.length === 0) return; // first-ever login -- nothing to compare against yet

  const seenBefore = await queryOneAsSystem<{ id: string }>(
    `select id from "UserSession" where "userId" = $1 and "ipAddress" = $2 limit 1`,
    [user.id, ip],
  );
  if (seenBefore) return;

  await createUserNotificationForActor(user, {
    tenantId: user.tenantId,
    userId: user.id,
    title: "New sign-in from an unrecognized location",
    message: `Your account was just signed into from a new IP address (${ip}). If this wasn't you, change your password immediately.`,
    data: { type: "auth.suspiciousLogin", ip },
    category: "SECURITY",
  }).catch(() => undefined);
  if (user.tenantId) await createAuditLog(user as any, "SUSPICIOUS_LOGIN_NEW_IP", "USER", user.id, null, null, { ip }).catch(() => undefined);
  else await recordAccountSecurityEvent(user, "SUSPICIOUS_SIGN_IN", { sourceIp: ip });
}
