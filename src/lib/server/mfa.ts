import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from "crypto";
import bcrypt from "bcryptjs";
import QRCode from "qrcode";
import { query, queryOne, execute, queryOneAsSystem, executeAsSystem } from "@/lib/db/query";
import { generateTotpSecret, generateTotpUri, matchTotpStep, generateBackupCodes } from "@/lib/server/totp";
import { getEffectiveSecurityPolicyForAuthUser } from "@/lib/server/security-policy";
import { createAuditLog } from "@/lib/server/crm";
import { recordAccountSecurityEvent } from "@/lib/server/password-policy";
import { revokeAllOtherSessions, revokeAllSessionsForUser } from "@/lib/server/sessions";
import { endSignInLocks } from "@/lib/server/sign-in-locks";
import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";
import { platformReplyTo, renderPlatformTemplate, type MfaChange } from "@/lib/server/platform-email-templates";
import { notifyMfaChangeThroughIntent, platformAuthEmailRoute } from "@/lib/server/comm-platform-producer";
import { readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

const TRUSTED_DEVICE_DAYS = 30;
const BACKUP_CODE_COUNT = 10;

// sessionId: the request's own session (from requireCurrentUser), kept when other sessions end.
type TenantUser = { id: string; tenantId: string | null; sessionId?: string | null };

function hashToken(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

// A TOTP code is accepted once. The time step it matched is claimed atomically: a second use of
// the same code (or an older one) inside its drift window updates no row.
type TotpCheck = "ACCEPTED" | "REPLAYED" | "NO_MATCH";
// G5: the seed is sealed for its account's workspace, or platform scope for a no-workspace account.
const mfaSecretContext = (user: TenantUser) => ({ purpose: "user.mfa_secret" as const, tenantId: user.tenantId ?? null, ref: credentialRef("user.mfa_secret", user.id) });

// The seed is stored encrypted (legacy rows may still be plain text until rewrapped). One that can't be opened is "",
// which matches nothing; the failure is recorded by the crypto module.
function openSeed(user: TenantUser, secret: string): string {
  try {
    return readStoredSecret(secret, mfaSecretContext(user)) ?? "";
  } catch {
    return "";
  }
}

async function claimTotpCode(user: TenantUser, secret: string, code: string, system = false): Promise<TotpCheck> {
  const userId = user.id;
  const seed = openSeed(user, secret);
  const step = seed ? matchTotpStep(seed, code) : null;
  if (step === null) return "NO_MATCH";
  const run = system ? executeAsSystem : execute;
  const claimed = await run(
    `update "User" set "mfaLastTotpStep" = $1 where id = $2 and ("mfaLastTotpStep" is null or "mfaLastTotpStep" < $1)`,
    [step, userId],
  );
  return claimed > 0 ? "ACCEPTED" : "REPLAYED";
}

// A two-factor change ends every other signed-in device and tells the account holder, so a
// change they didn't make is noticed. Best effort: email failures never block it.
async function afterMfaChange(user: TenantUser, change: "ENABLED" | "DISABLED" | "BACKUP_CODES_REGENERATED") {
  if (change !== "BACKUP_CODES_REGENERATED" && user.sessionId) {
    await revokeAllOtherSessions(user.id, user.sessionId, user.id).catch(() => undefined);
  }
  void notifyMfaChange(user.id, change).catch(() => undefined);
}

// Communications P1 WP-10 (P1-4.1): the text lives in the versioned platform template
// "system.mfa_change" (moved verbatim). P1-4.3 (intent path): behind PLATFORM_AUTH_EMAIL_ROUTE below.
async function notifyMfaChange(userId: string, change: MfaChange) {
  // P1-4.3 (WP-12A), PLATFORM_AUTH_EMAIL_ROUTE=intent: a SYSTEM intent in its own short owner
  // transaction (key "mfa:<user>:<change>:<minute>"; still best effort for the MFA change itself).
  // No SMTP check here (G-3): an SES-routed intent needs no SMTP account; an SMTP-routed one without
  // it is recorded FAILED (SYSTEM_EMAIL_NOT_CONFIGURED), never sent another way.
  if (platformAuthEmailRoute() === "intent") {
    await notifyMfaChangeThroughIntent(userId, change);
    return;
  }
  if (!isSystemEmailConfigured()) return;
  const row = await queryOne<{ email: string | null; name: string | null }>(`select email, name from "User" where id = $1`, [userId]);
  if (!row?.email) return;
  const rendered = renderPlatformTemplate("system.mfa_change", { name: row.name, change });
  await sendSystemEmail({ to: row.email, subject: rendered.subject, text: rendered.text, html: rendered.html, replyTo: platformReplyTo() });
}

// ---------------------------------------------------------------------------------------------
// Requirement resolution ("required MFA by role/user") -- team is NOT built, stated honestly
// (no per-team MFA requirement concept anywhere in this schema; the three axes the checklist
// names are role, user, and team, and this pass covers 2 of 3).
// ---------------------------------------------------------------------------------------------

export type MfaRequirement = { required: boolean; source: "USER_OVERRIDE" | "ROLE" | "POLICY_REQUIRED_ALL" | "POLICY_REQUIRED_NEW_USERS" | "NOT_REQUIRED"; graceDeadline: string | null };

export async function resolveMfaRequirement(userId: string, tenantId: string | null, userCreatedAt: string): Promise<MfaRequirement> {
  const policy = await getEffectiveSecurityPolicyForAuthUser({ id: userId, tenantId });
  // The only caller is the login flow, before tenant context exists. Preserve user/role
  // overrides there too; bind the saved user to its tenant and reject foreign role links.
  const row = await queryOneAsSystem<{ userOverride: boolean | null; roleRequired: boolean | null; assignedRoleId: string | null; roleId: string | null }>(
    `select u."mfaRequired" as "userOverride", r."mfaRequired" as "roleRequired",
       u."roleId" as "assignedRoleId", r.id as "roleId"
     from "User" u left join "Role" r on r.id = u."roleId"
       and (r."tenantId" = u."tenantId" or r."tenantId" is null)
     where u.id = $1 and u."tenantId" is not distinct from $2::text
       and u."deletedAt" is null limit 1`,
    [userId, tenantId],
  );
  if (!row || (row.assignedRoleId && !row.roleId)) throw new Error("AUTH_POLICY_SUBJECT_NOT_FOUND");

  const graceDeadline = (reason: "REQUIRED_ALL" | "REQUIRED_NEW_USERS") => {
    if (!policy.mfaEnforcedSince) return null;
    const deadline = new Date(policy.mfaEnforcedSince).getTime() + policy.mfaGracePeriodDays * 24 * 60 * 60 * 1000;
    return new Date(deadline).toISOString();
  };

  // Explicit per-user override always wins -- an admin exempting or forcing one specific
  // person is a deliberate decision that should never be silently overridden by a broader
  // role or tenant-wide policy change.
  if (row?.userOverride === false) return { required: false, source: "NOT_REQUIRED", graceDeadline: null };
  if (row?.userOverride === true) return { required: true, source: "USER_OVERRIDE", graceDeadline: null };
  if (row?.roleRequired) return { required: true, source: "ROLE", graceDeadline: null };
  if (policy.mfaEnforcementMode === "REQUIRED_ALL") return { required: true, source: "POLICY_REQUIRED_ALL", graceDeadline: graceDeadline("REQUIRED_ALL") };
  if (policy.mfaEnforcementMode === "REQUIRED_NEW_USERS" && policy.mfaEnforcedSince && new Date(userCreatedAt) > new Date(policy.mfaEnforcedSince)) {
    return { required: true, source: "POLICY_REQUIRED_NEW_USERS", graceDeadline: graceDeadline("REQUIRED_NEW_USERS") };
  }
  return { required: false, source: "NOT_REQUIRED", graceDeadline: null };
}

// Called at login once MFA is confirmed required-but-not-enabled: within the grace period,
// login still succeeds (the frontend nags); past it, login is blocked outright until the user
// enrolls or an admin intervenes.
export function isPastMfaGracePeriod(requirement: MfaRequirement): boolean {
  return requirement.required && !!requirement.graceDeadline && Date.now() > new Date(requirement.graceDeadline).getTime();
}

// ---------------------------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------------------------

// Needs the current password and never replaces an active factor: to move two-factor to a new
// phone, turn it off first (that needs a code from the current one). The secret is written with
// mfaEnabled still false until confirm proves it, so an abandoned enrolment leaves an inert secret.
export async function startMfaEnrollment(user: TenantUser, accountEmail: string, currentPassword: string) {
  const row = await queryOne<{ mfaEnabled: boolean; password: string | null }>(`select "mfaEnabled", password from "User" where id = $1`, [user.id]);
  if (!row) throw new Error("UNAUTHORIZED");
  if (row.mfaEnabled) throw new Error("MFA_ALREADY_ENABLED");
  if (!currentPassword || !row.password || !(await bcrypt.compare(currentPassword, row.password))) throw new Error("INVALID_CURRENT_PASSWORD");
  const secret = generateTotpSecret();
  // The "mfaEnabled" = false guard also covers a confirm racing this request. The last accepted
  // step belongs to the old secret, so it is cleared or it could reject the new secret's first code.
  await execute(`update "User" set "mfaSecret" = $1, "mfaLastTotpStep" = null where id = $2 and "mfaEnabled" = false`, [sealSecret(secret, mfaSecretContext(user)), user.id]);
  const uri = generateTotpUri(secret, accountEmail);
  const qrCodeDataUri = await QRCode.toDataURL(uri);
  return { secret, otpauthUri: uri, qrCodeDataUri };
}

export async function confirmMfaEnrollment(user: TenantUser, token: string) {
  const row = await queryOne<{ mfaSecret: string | null; mfaEnabled: boolean }>(`select "mfaSecret", "mfaEnabled" from "User" where id = $1`, [user.id]);
  if (row?.mfaEnabled) throw new Error("MFA_ALREADY_ENABLED");
  if (!row?.mfaSecret) throw new Error("MFA_ENROLLMENT_NOT_STARTED");
  if ((await claimTotpCode(user, row.mfaSecret, token)) !== "ACCEPTED") throw new Error("INVALID_MFA_CODE");

  const now = new Date().toISOString();
  await execute(`update "User" set "mfaEnabled" = true, "mfaEnrolledAt" = $1 where id = $2 and "mfaEnabled" = false`, [now, user.id]);

  const backupCodes = generateBackupCodes(BACKUP_CODE_COUNT), seed = openSeed(user, row.mfaSecret);
  await execute(`delete from "MfaBackupCode" where "userId" = $1`, [user.id]); // clear any codes from a prior enrollment
  for (const code of backupCodes) {
    const codeHash = backupCodeHash(seed, user.id, code);
    await execute(
      `insert into "MfaBackupCode" (id, "userId", "tenantId", "codeHash", used, "createdAt") values ($1, $2, $3, $4, false, $5)`,
      [randomUUID(), user.id, user.tenantId, codeHash, now],
    );
  }

  await recordAccountSecurityEvent(user, "MFA_ENROLLED");
  await afterMfaChange(user, "ENABLED");
  return { backupCodes };
}

export async function disableMfa(user: TenantUser, token: string) {
  const row = await queryOne<{ mfaSecret: string | null; mfaEnabled: boolean }>(`select "mfaSecret", "mfaEnabled" from "User" where id = $1`, [user.id]);
  if (!row?.mfaEnabled || !row.mfaSecret) throw new Error("MFA_NOT_ENABLED");
  const totp = await claimTotpCode(user, row.mfaSecret, token);
  if (totp === "REPLAYED") throw new Error("INVALID_MFA_CODE");
  if (totp === "NO_MATCH" && !(await consumeBackupCodeIfValid(user, row.mfaSecret, token))) throw new Error("INVALID_MFA_CODE");

  await execute(`update "User" set "mfaEnabled" = false, "mfaSecret" = null, "mfaEnrolledAt" = null, "mfaLastTotpStep" = null where id = $1`, [user.id]);
  await execute(`delete from "MfaBackupCode" where "userId" = $1`, [user.id]);
  await execute(`delete from "TrustedDevice" where "userId" = $1`, [user.id]);
  await recordAccountSecurityEvent(user, "MFA_DISABLED");
  await afterMfaChange(user, "DISABLED");
}

// ---------------------------------------------------------------------------------------------
// Verification (TOTP or a backup code) -- the actual login-time check.
// ---------------------------------------------------------------------------------------------

// Backup codes are random, so a slow hash protects nothing that a key doesn't, and ten slow ones for each wrong code
// kept the server busy (audit of January 2027, AUTH-04). The key is the account's own two-factor seed, which is stored
// encrypted and is made, replaced and removed together with these codes. Codes stored before keep their bcrypt hash.
const BACKUP_CODE_SHAPE = /^([A-Z0-9]{4})-?([A-Z0-9]{4})$/;
const KEYED_HASH = "h1$";

function backupCodeHash(seed: string, userId: string, code: string): string {
  if (!seed) throw new Error("MFA_SECRET_UNREADABLE");
  return `${KEYED_HASH}${createHmac("sha256", seed).update(`backup-code:${userId}:${code}`).digest("hex")}`;
}

async function consumeBackupCodeIfValid(user: TenantUser, secret: string, rawCode: string): Promise<boolean> {
  // Six digits from the app, and anything else that can't be a backup code, are wrong without a look at the codes.
  const parts = BACKUP_CODE_SHAPE.exec(rawCode.replace(/\s/g, "").toUpperCase());
  if (!parts) return false;
  const code = `${parts[1]}-${parts[2]}`, seed = openSeed(user, secret);
  const keyed = seed ? Buffer.from(backupCodeHash(seed, user.id, code)) : null;
  const candidates = await query<{ id: string; codeHash: string }>(`select id, "codeHash" from "MfaBackupCode" where "userId" = $1 and used = false`, [user.id]);
  for (const candidate of candidates) {
    const stored = Buffer.from(candidate.codeHash);
    const matches = candidate.codeHash.startsWith(KEYED_HASH) ? !!keyed && stored.length === keyed.length && timingSafeEqual(stored, keyed) : await bcrypt.compare(code, candidate.codeHash);
    if (matches) {
      // Only the request that flips it from unused wins; a parallel one updates 0 rows.
      const claimed = await execute(`update "MfaBackupCode" set used = true, "usedAt" = $1 where id = $2 and used = false`, [new Date().toISOString(), candidate.id]);
      return claimed > 0;
    }
  }
  return false;
}

// WP07 (F04): PRE_AUTH, disposition B -- its one caller (auth/mfa/verify/route.ts) runs entirely
// pre-session. (consumeBackupCodeIfValid below is NOT converted -- it's shared with the
// post-auth disableMfa/resetMfaForUserAsAdmin callers; see plan doc open question.)
// `event`: what the audit line of this check also says. Leaving a support session asks a platform admin
// for a code as well (exit-impersonation route): it gives the request's address and the visit's session.
export async function verifyMfaLoginCode(
  user: TenantUser, code: string, event?: { sourceIp?: string | null; metadata?: Record<string, unknown> | null },
): Promise<{ valid: boolean; usedBackupCode: boolean }> {
  const row = await queryOneAsSystem<{ mfaSecret: string | null }>(`select "mfaSecret" from "User" where id = $1`, [user.id]);
  if (!row?.mfaSecret) return { valid: false, usedBackupCode: false };
  const totp = await claimTotpCode(user, row.mfaSecret, code, true);
  if (totp === "ACCEPTED") {
    await recordAccountSecurityEvent(user, "MFA_VERIFIED", ...(event ? [event] : []));
    return { valid: true, usedBackupCode: false };
  }
  if (totp === "NO_MATCH" && (await consumeBackupCodeIfValid(user, row.mfaSecret, code))) {
    await recordAccountSecurityEvent(user, "MFA_VERIFIED_WITH_BACKUP_CODE", ...(event ? [event] : []));
    return { valid: true, usedBackupCode: true };
  }
  await recordAccountSecurityEvent(user, totp === "REPLAYED" ? "MFA_CODE_REPLAYED" : "MFA_VERIFICATION_FAILED", { ...event, outcome: "DENIED" });
  return { valid: false, usedBackupCode: false };
}

export async function countRemainingBackupCodes(userId: string) {
  const row = await queryOne<{ count: string }>(`select count(*) as count from "MfaBackupCode" where "userId" = $1 and used = false`, [userId]);
  return Number(row?.count ?? 0);
}

export async function regenerateBackupCodes(user: TenantUser, token: string) {
  const row = await queryOne<{ mfaSecret: string | null; mfaEnabled: boolean }>(`select "mfaSecret", "mfaEnabled" from "User" where id = $1`, [user.id]);
  if (!row?.mfaEnabled || !row.mfaSecret) throw new Error("MFA_NOT_ENABLED");
  if ((await claimTotpCode(user, row.mfaSecret, token)) !== "ACCEPTED") throw new Error("INVALID_MFA_CODE");

  const backupCodes = generateBackupCodes(BACKUP_CODE_COUNT), seed = openSeed(user, row.mfaSecret);
  const now = new Date().toISOString();
  await execute(`delete from "MfaBackupCode" where "userId" = $1`, [user.id]);
  for (const code of backupCodes) {
    const codeHash = backupCodeHash(seed, user.id, code);
    await execute(
      `insert into "MfaBackupCode" (id, "userId", "tenantId", "codeHash", used, "createdAt") values ($1, $2, $3, $4, false, $5)`,
      [randomUUID(), user.id, user.tenantId, codeHash, now],
    );
  }
  await recordAccountSecurityEvent(user, "MFA_BACKUP_CODES_REGENERATED");
  await afterMfaChange(user, "BACKUP_CODES_REGENERATED");
  return { backupCodes };
}

// ---------------------------------------------------------------------------------------------
// Remembered devices
// ---------------------------------------------------------------------------------------------

// WP07 (F04): PRE_AUTH, disposition B -- its one caller (auth/mfa/verify/route.ts, when
// rememberDevice is set) runs pre-session.
export async function createTrustedDevice(user: TenantUser, userAgent: string | null, ipAddress: string | null) {
  const rawToken = randomBytes(32).toString("hex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TRUSTED_DEVICE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await executeAsSystem(
    `insert into "TrustedDevice" (id, "userId", "tenantId", "tokenHash", "userAgent", "ipAddress", "createdAt", "lastUsedAt", "expiresAt")
     values ($1, $2, $3, $4, $5, $6, $7, $7, $8)`,
    [randomUUID(), user.id, user.tenantId, hashToken(rawToken), userAgent, ipAddress, now.toISOString(), expiresAt],
  );
  return { token: rawToken, expiresInSeconds: TRUSTED_DEVICE_DAYS * 24 * 60 * 60 };
}

// WP07 (F04): PRE_AUTH, disposition B -- its one caller (auth/login/route.ts) checks this
// before a session exists, to decide whether MFA can be skipped for this device.
export async function isTrustedDevice(userId: string, rawToken: string | null): Promise<boolean> {
  if (!rawToken) return false;
  const row = await queryOneAsSystem<{ id: string }>(
    `select id from "TrustedDevice" where "userId" = $1 and "tokenHash" = $2 and "expiresAt" > now()`,
    [userId, hashToken(rawToken)],
  );
  if (!row) return false;
  await executeAsSystem(`update "TrustedDevice" set "lastUsedAt" = $1 where id = $2`, [new Date().toISOString(), row.id]).catch(() => undefined);
  return true;
}

export async function listTrustedDevicesForUser(userId: string) {
  return query<{ id: string; userAgent: string | null; ipAddress: string | null; createdAt: string; lastUsedAt: string; expiresAt: string }>(
    `select id, "userAgent", "ipAddress", "createdAt", "lastUsedAt", "expiresAt" from "TrustedDevice" where "userId" = $1 and "expiresAt" > now() order by "lastUsedAt" desc`,
    [userId],
  );
}

export async function revokeTrustedDevice(userId: string, deviceId: string) {
  await execute(`delete from "TrustedDevice" where id = $1 and "userId" = $2`, [deviceId, userId]);
}

// ---------------------------------------------------------------------------------------------
// Admin reset -- the "lost my phone" support flow.
// ---------------------------------------------------------------------------------------------

export async function resetMfaForUserAsAdmin(adminUser: TenantUser, targetUserId: string, targetTenantId: string) {
  const person = await queryOne<{ id: string }>(`select id from "User" where id = $1 and "tenantId" = $2`, [targetUserId, targetTenantId]);
  if (!person) throw new Error("USER_NOT_FOUND");
  await execute(`update "User" set "mfaEnabled" = false, "mfaSecret" = null, "mfaEnrolledAt" = null, "mfaLastTotpStep" = null where id = $1`, [targetUserId]);
  await execute(`delete from "MfaBackupCode" where "userId" = $1`, [targetUserId]);
  await execute(`delete from "TrustedDevice" where "userId" = $1`, [targetUserId]);
  // Whoever is signed in as that user signs in again (with their password, then a new two-factor set-up) (S3).
  await revokeAllSessionsForUser(targetUserId, "MFA_RESET_BY_ADMIN");
  // Nor does a wait after wrong codes of the old set-up hold up the new one.
  await endSignInLocks(person.id);
  await createAuditLog(adminUser as any, "MFA_ADMIN_RESET", "USER", targetUserId, null, null, { resetBy: adminUser.id }).catch(() => undefined);
}

/** Super Admin › People reset it (platform-people-actions.ts): the person is told by email. Best effort. */
export function sendMfaResetNotice(userId: string) {
  void notifyMfaChange(userId, "DISABLED").catch(() => undefined);
}
