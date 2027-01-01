import { ACCOUNT_LOCKED_ACTION } from "@/lib/security-activity";
import { createAuditLog } from "@/lib/server/crm";
import { recordPlatformAuditBestEffort } from "@/lib/server/platform-audit";
import { checkRateLimit, type RateLimitResult } from "@/lib/server/rate-limit";

// Two things the sign-in route records since the owner's decision 10 of 25 Dec 2026. Both are best
// effort and change nothing about what the route answers.
//
// 1. A lockout. The failure that uses up the last allowed attempt locks the account; it used to leave
//    only its LOGIN_FAILED line, and Settings › Security & compliance › Sign-in activity worked the
//    lockouts out from the failures. Now that failure is followed by its own line, ACCOUNT_LOCKED, in the
//    account's workspace (a platform account with no workspace: the platform audit).
//
// 2. A failed sign-in with an email nobody has. It belongs to no workspace, so it goes to the platform
//    audit only (Super Admin › Audit log), never to a workspace's audit log or pages.

/**
 * True for the one failure that makes the account locked: the counter has just reached the limit.
 * (peekRateLimit refuses from `count >= limit`; checkRateLimit answers `remaining = limit - count`.)
 * Later attempts are refused before the password is looked at, so nothing is recorded twice. Without
 * Redis there is no counter and no lockout, and `remaining` stays at the limit.
 */
export function reachedLockout(counted: RateLimitResult, limit: number): boolean {
  return limit > 0 && counted.allowed && counted.remaining === 0;
}

export async function recordAccountLocked(user: { id: string; tenantId: string | null }, policy: { maxLoginAttempts: number; lockoutDurationMinutes: number }, ip: string) {
  const facts = { maxAttempts: policy.maxLoginAttempts, minutes: policy.lockoutDurationMinutes };
  if (!user.tenantId) {
    await recordPlatformAuditBestEffort({
      actor: { kind: "ANONYMOUS" }, action: "PLATFORM_ACCOUNT_LOCKED", outcome: "DENIED",
      target: { type: "USER", id: user.id }, metadata: facts, sourceIp: ip || null, channel: "HTTP",
    });
    return;
  }
  // Saved like a failed sign-in: under the account, with the address in the change (sign-in-activity.ts reads it there).
  await createAuditLog({ id: user.id, tenantId: user.tenantId }, ACCOUNT_LOCKED_ACTION, "AUTH", user.id, null, null, { ...facts, ip }).catch(() => undefined);
}

/** At most this many unknown-email lines are written in an hour, across the whole platform. */
export const UNKNOWN_EMAIL_AUDIT_PER_HOUR = 600;
const LOOKS_LIKE_EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;

/** What is kept of the typed address: an email address as typed (cut to 254), anything else not at all (people type passwords into the wrong box). */
export function unknownEmailForAudit(typed: string): string {
  const value = String(typed ?? "").trim().toLowerCase();
  return LOOKS_LIKE_EMAIL.test(value) ? value.slice(0, 254) : "(not an email address)";
}

/**
 * A sign-in with an email no account has. What bounds the log: the route's own limits come first
 * (sign-in-locks.ts: 5 per email and 50 in all from one connection; a refused try never gets here), and on top
 * of them this writer stops at UNKNOWN_EMAIL_AUDIT_PER_HOUR lines an hour for the whole platform, so
 * many addresses together can't fill it either. Past the cap the attempt is still refused the same way;
 * only the line is left out (the server log has it, as before).
 */
export async function recordUnknownEmailSignIn(email: string, ip: string) {
  const cap = await checkRateLimit({ key: "login-unknown-email-audit", limit: UNKNOWN_EMAIL_AUDIT_PER_HOUR, windowSeconds: 3600 });
  if (!cap.allowed) return;
  await recordPlatformAuditBestEffort({
    actor: { kind: "ANONYMOUS" }, action: "PLATFORM_SIGN_IN_UNKNOWN_EMAIL", outcome: "DENIED",
    target: { type: "SIGN_IN" }, metadata: { stage: "user_lookup", email: unknownEmailForAudit(email) }, sourceIp: ip || null, channel: "HTTP",
  });
}
