import { NextResponse } from "next/server";
import { getActivePlatformAdminByUserId, getLoginUserById, isTenantSuspended } from "@/lib/repositories/auth-admin-postgres";
import { verifyMfaPendingToken, signPasswordChangeToken } from "@/lib/server/auth";
import { issueSessionForUser } from "@/lib/server/login-flow";
import { verifyMfaLoginCode, createTrustedDevice } from "@/lib/server/mfa";
import { badRequest, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
import { isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { getEffectiveSecurityPolicyForAuthUser } from "@/lib/server/security-policy";
import { isPasswordExpired, passwordRuleForForms } from "@/lib/server/password-policy";
import { readJsonAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { longerThan, MAX_CODE_LENGTH, MAX_STEP_TOKEN_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

const TRUSTED_DEVICE_COOKIE = "mfa_trusted_device";

// The second step of a login for an MFA-enabled account -- see auth/login/route.ts, which
// issues the short-lived mfaToken this route consumes instead of a real session token.
export async function POST(request: Request) {
  const { body, tooLarge } = await readJsonAtMost(request, SIGN_IN_BODY_BYTES);
  if (tooLarge) return tooLargeResponse();
  const mfaToken = body?.mfaToken;
  const code = body?.code;
  const rememberDevice = !!body?.rememberDevice;

  if (!mfaToken || !code) return badRequest("mfaToken and code are required");
  if (longerThan(mfaToken, MAX_STEP_TOKEN_LENGTH)) return unauthorized("This MFA session has expired -- please log in again");
  if (longerThan(code, MAX_CODE_LENGTH)) return unauthorized("Invalid or expired code");

  const userId = await verifyMfaPendingToken(String(mfaToken));
  if (!userId) return unauthorized("This MFA session has expired -- please log in again");

  // Per-user attempt throttle, independent of the main login lockout (which only tracks
  // password failures) -- a 6-digit TOTP code is far more brute-forceable in principle than a
  // real password, so this gets its own tight ceiling.
  const throttle = await checkRateLimit({ key: `mfa-verify:user:${userId}`, limit: 10, windowSeconds: 15 * 60 });
  if (!throttle.allowed) {
    return tooManyRequests(`Too many MFA attempts. Try again in ${Math.ceil(throttle.resetSeconds / 60)} minute(s).`, throttle.resetSeconds);
  }

  const user = await getLoginUserById(userId);
  if (!user) return unauthorized("Account not found");

  const platformAdmin = await getActivePlatformAdminByUserId(user.id);
  if (!platformAdmin && (await isTenantSuspended(user.tenantId))) {
    return unauthorized("This workspace has been suspended. Contact your administrator.");
  }
  if (!platformAdmin && user.status && user.status !== "ACTIVE") {
    return unauthorized("This account has been deactivated. Contact your administrator.");
  }

  // Same network rule as the password step (the address can change between the two steps).
  const ip = clientIpFromRequest(request);
  if (!platformAdmin && user.tenantId && !(await isNetworkAllowedForWorkspace(user.tenantId, ip, user))) {
    return userMessage(NETWORK_NOT_ALLOWED_MESSAGE, 403);
  }

  const verification = await verifyMfaLoginCode(user, String(code));
  if (!verification.valid) return unauthorized("Invalid or expired code");

  // Same password-expiry gate as the plain login path (auth/login/route.ts) -- placed after
  // MFA is verified here too, so an expired password never lets a real session issue without
  // the second factor also having been proven first.
  const policy = await getEffectiveSecurityPolicyForAuthUser(user);
  if (isPasswordExpired(user.passwordChangedAt, policy)) {
    const passwordChangeToken = await signPasswordChangeToken(user.id);
    return NextResponse.json({ passwordExpired: true, passwordChangeToken, passwordRule: passwordRuleForForms(policy) });
  }

  const { accessToken, expiresInSeconds } = await issueSessionForUser(user, {
    isPlatformAdmin: !!platformAdmin,
    platformAdminId: platformAdmin?.id ?? null,
    userAgent: request.headers.get("user-agent"),
    ipAddress: ip,
  });

  // F06 fix (WP05): the session token no longer appears in the JSON body at all -- only as the
  // HttpOnly cookie below. The client (login/page.tsx) doesn't read access_token anymore; it
  // just re-fetches /auth/me after this response, which the browser will send with the
  // already-attached new cookie.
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
    usedBackupCode: verification.usedBackupCode,
  });

  response.cookies.set("token", accessToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: expiresInSeconds,
  });

  if (rememberDevice) {
    const trustedDevice = await createTrustedDevice(user, request.headers.get("user-agent"), ip);
    response.cookies.set(TRUSTED_DEVICE_COOKIE, trustedDevice.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: trustedDevice.expiresInSeconds,
    });
  }

  return response;
}
