import { redactForLog } from "@/lib/log-redaction";
import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { getActivePlatformAdminByUserId, getLoginUserByEmail, isTenantSuspended } from "@/lib/repositories/auth-admin-postgres";
import { signMfaPendingToken, signPasswordChangeToken } from "@/lib/server/auth";
import { issueSessionForUser } from "@/lib/server/login-flow";
import { createAuditLog } from "@/lib/server/crm";
import { recordPlatformAuditBestEffort } from "@/lib/server/platform-audit";
import { badRequest, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";
import { beginRequestContext } from "@/lib/db/tenant-context";
import { checkRateLimit, peekRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { DEFAULT_SECURITY_POLICY, getEffectiveSecurityPolicyForAuthUser } from "@/lib/server/security-policy";
import { resolveMfaRequirement, isPastMfaGracePeriod, isTrustedDevice } from "@/lib/server/mfa";
import { isPasswordExpired, passwordRuleForForms } from "@/lib/server/password-policy";
import { reachedLockout, recordAccountLocked, recordUnknownEmailSignIn } from "@/lib/server/sign-in-audit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { emailKeyPart, longerThan, MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

const TRUSTED_DEVICE_COOKIE = "mfa_trusted_device";

function shouldExposeAuthDebug() {
  return process.env.NODE_ENV !== "production" || process.env.AUTH_DEBUG === "true";
}

// Only reachable once a user row was found by email, so tenantId/userId are always real --
// AuditLog.tenantId/userId are both NOT NULL with FK constraints, so an unknown-email attempt
// (no user, no tenant to attribute it to) is never written to a workspace's audit log. Since the
// owner's decision 10 (25 Dec 2026) it goes to the platform audit, for the Super Admin only
// (recordUnknownEmailSignIn in sign-in-audit.ts).
async function logLoginFailure(user: { id: string; tenantId: string | null }, stage: string, ip: string) {
  // B21: a platform account (no workspace) is recorded in the platform audit instead, as an
  // unauthenticated (ANONYMOUS) denied attempt. Best effort, as before.
  if (!user.tenantId) {
    await recordPlatformAuditBestEffort({
      actor: { kind: "ANONYMOUS" }, action: "PLATFORM_SIGN_IN_FAILED", outcome: "DENIED",
      target: { type: "USER", id: user.id }, metadata: { stage }, sourceIp: ip || null, channel: "HTTP",
    });
    return;
  }
  await createAuditLog(
    { id: user.id, tenantId: user.tenantId },
    "LOGIN_FAILED",
    "AUTH",
    user.id,
    null,
    null,
    { stage, ip },
  ).catch(() => undefined);
}

// One more failed password for this account. The failure that reaches the workspace's limit locks the
// account, and that moment gets its own audit line (it used to be worked out from the failures).
async function countFailureTowardsLockout(user: { id: string; tenantId: string | null }, lockoutKey: string, policy: { maxLoginAttempts: number; lockoutDurationMinutes: number }, ip: string) {
  const counted = await checkRateLimit({ key: lockoutKey, limit: policy.maxLoginAttempts, windowSeconds: policy.lockoutDurationMinutes * 60 });
  if (reachedLockout(counted, policy.maxLoginAttempts)) await recordAccountLocked(user, policy, ip);
}

function authDebugResponse(details: Record<string, unknown>) {
  return NextResponse.json(
    {
      message: "Invalid credentials",
      debug: details,
    },
    { status: 401 }
  );
}

// This route uses a raw Request (not next/headers' cookies()), so reading an incoming cookie
// for the trusted-device check needs a manual parse -- there's no other cookie-reading need in
// this route to justify pulling in a general-purpose parser for.
function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const match = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}


// Round-2 plan S12: an unknown email used to be answered without a password check, which made
// it measurably faster than a wrong password and revealed which accounts exist. Comparing against
// a hash of the same cost evens the timing out.
let dummyHash: Promise<string> | null = null;
async function comparePasswordAgainstDummy(password: string) {
  dummyHash ??= bcrypt.hash("not-a-real-password", 10);
  await bcrypt.compare(password || "", await dummyHash).catch(() => false);
}

// Round-2 plan O5: an unexpected failure (e.g. the database is unreachable) gets the normal error
// reply with a reference, logged with this request's id, instead of an empty 500.
export async function POST(request: Request) {
  beginRequestContext(request.headers.get("x-request-id"));
  try {
    return await signIn(request);
  } catch (error) {
    return serverError("Sign-in failed", error);
  }
}

async function signIn(request: Request) {
  // AUTH-01 (audit of January 2027): the limit per network address is counted before the body is read,
  // the body is read up to 16 KB, and an over-long email or password is refused before anything is
  // looked up or compared. The keys below hold a hash of the email, never what was typed.
  const ip = clientIpFromRequest(request);
  const ipLimit = await checkRateLimit({ key: `login:ip:${ip}`, limit: 20, windowSeconds: 15 * 60 });
  if (!ipLimit.allowed) return tooManyRequests("Too many login attempts. Please try again later.", ipLimit.resetSeconds);

  const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
  if (tooLarge) return tooLargeResponse();
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";

  if (!email || !password) {
    return badRequest("Email and password are required");
  }
  if (longerThan(email, MAX_EMAIL_LENGTH) || longerThan(password, MAX_PASSWORD_LENGTH)) {
    return badRequest("The email or password is too long.");
  }

  const emailKey = emailKeyPart(email);
  const emailLimit = await checkRateLimit({ key: `login:email:${emailKey}`, limit: 5, windowSeconds: 15 * 60 });
  if (!emailLimit.allowed) {
    return tooManyRequests("Too many login attempts. Please try again later.", emailLimit.resetSeconds);
  }

  const user = await getLoginUserByEmail(email);

  // Policy-driven account lockout (gap checklist: "failed-login lockout" -- this is real login
  // throttling's missing sibling. The existing checkRateLimit calls above are a coarse,
  // fixed IP/email ceiling that protects against pure brute-force scanning regardless of
  // whether the email is real; this is the tenant-configurable lockout named in the
  // SecurityPolicy table -- maxLoginAttempts/lockoutDurationMinutes, previously a completely
  // dead column pair with zero backing code anywhere. peekRateLimit here (read-only, doesn't
  // count as an attempt) so a locked-out caller is rejected before the password is ever
  // touched, and the counter below only increments on an ACTUAL failed check.
  const lockoutPolicy = user ? await getEffectiveSecurityPolicyForAuthUser(user) : null;
  const lockoutKey = user ? `login-lockout:user:${user.id}` : null;
  if (user && lockoutKey && lockoutPolicy) {
    const lockoutPeek = await peekRateLimit({ key: lockoutKey, limit: lockoutPolicy.maxLoginAttempts, windowSeconds: lockoutPolicy.lockoutDurationMinutes * 60 });
    if (!lockoutPeek.allowed) {
      return tooManyRequests(
        `Too many failed login attempts. Try again in ${Math.ceil(lockoutPeek.resetSeconds / 60)} minute(s).`,
        lockoutPeek.resetSeconds,
      );
    }
  }

  // An email nobody has locks as an account under the usual policy does: the same count, the same minutes and
  // the same answer. Otherwise a sixth try after the 15 minutes above told a real account (429, still locked)
  // from an address without one (401). A workspace with its own attempts or minutes can still differ.
  const unknownKey = user ? null : `login-lockout:unknown:${emailKey}`;
  if (unknownKey) {
    const { maxLoginAttempts, lockoutDurationMinutes } = DEFAULT_SECURITY_POLICY;
    const peek = await peekRateLimit({ key: unknownKey, limit: maxLoginAttempts, windowSeconds: lockoutDurationMinutes * 60 });
    if (!peek.allowed) return tooManyRequests(`Too many failed login attempts. Try again in ${Math.ceil(peek.resetSeconds / 60)} minute(s).`, peek.resetSeconds);
  }

  if (!user) {
    await comparePasswordAgainstDummy(password);
    console.error("AUTH_LOGIN_FAILED", redactForLog({
      stage: "user_lookup",
      error: null,
      foundUser: !!user,
      email,
    }));
    // Platform audit only (no workspace owns this email). The answer below is the same with or without it.
    await recordUnknownEmailSignIn(email, ip);
    await checkRateLimit({ key: unknownKey!, limit: DEFAULT_SECURITY_POLICY.maxLoginAttempts, windowSeconds: DEFAULT_SECURITY_POLICY.lockoutDurationMinutes * 60 });

    if (shouldExposeAuthDebug()) {
      return authDebugResponse({
        stage: "user_lookup",
        error: null,
        foundUser: !!user,
        email,
      });
    }

    return unauthorized("Invalid credentials");
  }

  if (!user.password) {
    await comparePasswordAgainstDummy(password);
    console.error("AUTH_LOGIN_FAILED", redactForLog({
      stage: "missing_password",
      userId: user.id,
      email: user.email,
    }));
    await logLoginFailure(user, "missing_password", ip);
    await countFailureTowardsLockout(user, lockoutKey!, lockoutPolicy!, ip);

    if (shouldExposeAuthDebug()) {
      return authDebugResponse({
        stage: "missing_password",
        userId: user.id,
        email: user.email,
      });
    }

    return unauthorized("Invalid credentials");
  }

  const isPasswordValid = await bcrypt.compare(password, user.password);
  if (!isPasswordValid) {
    console.error("AUTH_LOGIN_FAILED", redactForLog({
      stage: "password_compare",
      userId: user.id,
      email: user.email,
    }));
    await logLoginFailure(user, "password_compare", ip);
    await countFailureTowardsLockout(user, lockoutKey!, lockoutPolicy!, ip);

    if (shouldExposeAuthDebug()) {
      return authDebugResponse({
        stage: "password_compare",
        userId: user.id,
        email: user.email,
      });
    }

    return unauthorized("Invalid credentials");
  }

  const platformAdmin = await getActivePlatformAdminByUserId(user.id);

  // changeTenantStatus (and its suspend/unsuspend platform-admin API routes) has always
  // updated Tenant.status, but nothing ever checked it at login -- confirmed by audit that a
  // "suspended" tenant's users could log in and use the app exactly as before. Platform admins
  // are exempt so they can still investigate/unsuspend a tenant they just locked out.
  if (!platformAdmin && (await isTenantSuspended(user.tenantId))) {
    return unauthorized("This workspace has been suspended. Contact your administrator.");
  }

  // Real, previously-live bug found while building SCIM deprovisioning: the admin Users page's
  // "Deactivate" action (and now SCIM's own deactivation path) has always set User.status to
  // "INACTIVE", but nothing here ever checked it -- a deactivated user could still log in and
  // use the app exactly as an active one. Same scope as the tenant-suspension check above:
  // checked only at login (an already-issued JWT for a user deactivated mid-session keeps
  // working until it naturally expires), and platform admins are exempt for the same
  // investigate/reactivate reason.
  if (!platformAdmin && user.status && user.status !== "ACTIVE") {
    await logLoginFailure(user, "user_deactivated", ip);
    return unauthorized("This account has been deactivated. Contact your administrator.");
  }

  // The workspace only allows approved networks. Checked after the password, so the rule isn't
  // revealed to someone without it, and before the second factor. Platform admins are exempt (break-glass), as for
  // suspension above; partner users are exempt when the workspace turns that on.
  if (!platformAdmin && user.tenantId && !(await isNetworkAllowedForWorkspace(user.tenantId, ip, user))) {
    await logLoginFailure(user, "network_not_allowed", ip);
    return userMessage(NETWORK_NOT_ALLOWED_MESSAGE, 403);
  }

  // MFA (gap checklist: "MFA policy controls") -- password alone isn't enough to complete
  // login when MFA is enabled for this account, unless this exact browser was already marked
  // trusted during a prior MFA verification. No platform-admin exemption here (unlike tenant-
  // suspension/deactivation above, which exist specifically so an admin can investigate a
  // locked-out tenant) -- MFA is a personal-account security control with no equivalent
  // "investigate" rationale for bypassing it.
  if (user.mfaEnabled) {
    const trustedDeviceToken = readCookie(request, TRUSTED_DEVICE_COOKIE);
    const deviceIsTrusted = await isTrustedDevice(user.id, trustedDeviceToken);
    if (!deviceIsTrusted) {
      const mfaToken = await signMfaPendingToken(user.id);
      return NextResponse.json({ mfaRequired: true, mfaToken });
    }
  }

  // MFA required by policy/role but not yet enabled for this account -- within the grace
  // period, login still succeeds (the frontend nags the user to enroll); past it, login is
  // blocked outright until they enroll or an admin resets/adjusts the requirement.
  const mfaRequirement = user.mfaEnabled ? null : await resolveMfaRequirement(user.id, user.tenantId, user.createdAt);
  if (mfaRequirement?.required && isPastMfaGracePeriod(mfaRequirement)) {
    return unauthorized("Multi-factor authentication is required for your account and the enrollment grace period has expired. Contact your administrator.");
  }

  // Password expiry (gap checklist: "password and authentication policy controls") -- checked
  // only once every other login gate has passed (MFA included, when enabled), so an expired
  // password can't be used to bypass a second factor: this just replaces the normal session
  // with a one-time password-change token, it doesn't grant access on its own.
  if (lockoutPolicy && isPasswordExpired(user.passwordChangedAt, lockoutPolicy)) {
    const passwordChangeToken = await signPasswordChangeToken(user.id);
    return NextResponse.json({ passwordExpired: true, passwordChangeToken, passwordRule: passwordRuleForForms(lockoutPolicy) });
  }

  // Real UserSession row (gap checklist: "session and device management") -- see login-flow.ts.
  const { accessToken, expiresInSeconds } = await issueSessionForUser(user, {
    isPlatformAdmin: !!platformAdmin,
    platformAdminId: platformAdmin?.id ?? null,
    userAgent: request.headers.get("user-agent"),
    ipAddress: ip,
  });

  // F06 fix (WP05): the session token no longer appears in the JSON body at all -- only as the
  // HttpOnly cookie below. login/page.tsx doesn't read access_token anymore; it just
  // re-fetches /auth/me after this response, which the browser sends with the new cookie.
  const response = NextResponse.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      tenantId: user.tenantId,
      roleId: user.roleId,
      isPlatformAdmin: !!platformAdmin,
      platformAdminId: platformAdmin?.id ?? null,
    },
    mfaSetupRequired: !!mfaRequirement?.required,
  });

  response.cookies.set("token", accessToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: expiresInSeconds,
  });

  return response;
}
