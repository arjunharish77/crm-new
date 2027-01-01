import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1 WP-10, owner decision 2: an administrator-set temporary password blocks every
// session-authenticated API except the change-password/sign-out/session/MFA-enrolment endpoints,
// enforced on the server (direct requests with a valid session, not only UI redirects).
const fixtures = vi.hoisted(() => ({
  getUser: vi.fn(),
  validate: vi.fn(),
  listUsers: vi.fn(async () => [{ id: "u-2" }]),
  changeOwnPassword: vi.fn(async () => undefined),
  listSessions: vi.fn(async () => []),
  revokeSession: vi.fn(async () => undefined),
  login: {
    getLoginUserByEmail: vi.fn(),
    getActivePlatformAdminByUserId: vi.fn(async () => null),
    isTenantSuspended: vi.fn(async () => false),
  },
  issueSession: vi.fn(async () => ({ accessToken: "session-token", expiresInSeconds: 3600 })),
  isTrustedDevice: vi.fn(async () => false),
  resolveMfaRequirement: vi.fn(async () => ({ required: false, source: "NOT_REQUIRED", graceDeadline: null })),
  isPastMfaGracePeriod: vi.fn(() => false),
}));

vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getCurrentUserById: fixtures.getUser,
  getLoginUserByEmail: fixtures.login.getLoginUserByEmail,
  getActivePlatformAdminByUserId: fixtures.login.getActivePlatformAdminByUserId,
  isTenantSuspended: fixtures.login.isTenantSuspended,
}));
vi.mock("@/lib/server/rate-limit", () => ({
  assertGeneralRateLimit: vi.fn(),
  RateLimitExceededError: class extends Error {},
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 10, resetSeconds: 60 })),
  peekRateLimit: vi.fn(async () => ({ allowed: true, remaining: 10, resetSeconds: 60 })),
  giveBackRateLimit: vi.fn(),
  clientIpFromRequest: vi.fn(() => "203.0.113.5"), connectionFromRequest: vi.fn(() => "203.0.113.5"),
}));
vi.mock("@/lib/server/sessions", () => ({
  validateSession: fixtures.validate,
  touchSessionIfStale: vi.fn().mockResolvedValue(undefined),
  listSessionsForUser: fixtures.listSessions,
  revokeSession: fixtures.revokeSession,
}));
vi.mock("@/lib/server/workspace-networks", () => ({
  assertWorkspaceNetworkAllowed: vi.fn().mockResolvedValue(undefined),
  isNetworkAllowedForWorkspace: vi.fn(async () => true),
}));
vi.mock("@/lib/server/admin", () => ({ listTenantUsers: fixtures.listUsers, createTenantScopedUser: vi.fn() }));
vi.mock("@/lib/server/security-policy", () => ({
  getEffectiveSecurityPolicy: vi.fn(async () => ({ minPasswordLength: 8, requireUppercase: false, requireLowercase: false, requireNumbers: false, requireSpecialChars: false, preventPasswordReuse: 0, passwordExpiryDays: 0 })),
  getEffectiveSecurityPolicyForAuthUser: vi.fn(async () => ({ maxLoginAttempts: 5, lockoutDurationMinutes: 15, passwordExpiryDays: 0 })),
}));
vi.mock("@/lib/server/password-policy", () => ({
  changeOwnPassword: fixtures.changeOwnPassword,
  PasswordPolicyError: class extends Error {},
  passwordRuleForForms: vi.fn(() => ({ rules: [] })),
  isPasswordExpired: vi.fn(() => false),
  validatePasswordStrength: vi.fn(() => []),
}));
vi.mock("@/lib/server/mfa", () => ({
  countRemainingBackupCodes: vi.fn(async () => 0),
  isTrustedDevice: fixtures.isTrustedDevice,
  resolveMfaRequirement: fixtures.resolveMfaRequirement,
  isPastMfaGracePeriod: fixtures.isPastMfaGracePeriod,
}));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: fixtures.issueSession }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/platform-audit", () => ({ recordPlatformAuditBestEffort: vi.fn().mockResolvedValue(undefined) }));
vi.mock("bcryptjs", () => ({
  default: { compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`), hash: vi.fn(async (value: string) => `hashed:${value}`) },
}));

import { getCurrentUser, getUserFromToken, requireCurrentUser, signAuthToken } from "@/lib/server/auth";
import { passwordChangeAllowsRequest } from "@/lib/server/password-change-required";
import { GET as listUsersRoute } from "@/app/api/users/route";
import { GET as meRoute } from "@/app/api/auth/me/route";
import { POST as changePasswordRoute } from "@/app/api/auth/change-password/route";
import { POST as logoutRoute } from "@/app/api/auth/logout/route";
import { GET as passwordPolicyRoute } from "@/app/api/auth/password-policy/route";
import { GET as sessionsRoute } from "@/app/api/sessions/route";
import { GET as mfaStatusRoute } from "@/app/api/mfa/status/route";
import { POST as loginRoute } from "@/app/api/auth/login/route";

const baseUser = {
  id: "user-1", email: "new@example.invalid", tenantId: "tenant-1", roleId: "role-1", status: "ACTIVE", deletedAt: null,
  isPartner: false, isTenantAdmin: false, isPlatformAdmin: false, tenantStatus: "ACTIVE", mfaEnabled: false,
  role: { permissions: { recordAccess: "ALL", modules: { leads: "full", admin: "none" } } },
};

async function bearer(extra: Record<string, unknown> = {}) {
  return signAuthToken({ sub: "user-1", email: baseUser.email, tenantId: "tenant-1", sid: "session-1", ...extra } as never);
}

async function call(path: string, method = "GET", extra: Record<string, unknown> = {}, body?: object) {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${await bearer(extra)}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JWT_SECRET", "test-secret-for-wp10");
  fixtures.validate.mockResolvedValue({ valid: true, row: { lastActiveAt: new Date().toISOString() } });
  fixtures.getUser.mockResolvedValue({ ...baseUser, mustChangePassword: true });
});

describe("server-side gate while a temporary password is pending", () => {
  it("refuses an ordinary API with 403 PASSWORD_CHANGE_REQUIRED and never reaches the handler's data", async () => {
    const response = await listUsersRoute(await call("/api/users"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "PASSWORD_CHANGE_REQUIRED" });
    expect(fixtures.listUsers).not.toHaveBeenCalled();
  });

  it("refuses every method and path outside the allow-list, including path tricks", async () => {
    for (const [method, path] of [
      ["GET", "/api/leads"], ["POST", "/api/leads"], ["DELETE", "/api/users/u-2"], ["PATCH", "/api/auth/me"],
      ["GET", "/api/auth/me/../../leads"], ["GET", "/api/auth/me/extra"], ["POST", "/api/auth/change-password/x"],
      ["GET", "/api/auth/change-password"], ["POST", "/api/mfa/disable"], ["POST", "/api/mfa/regenerate-backup-codes"],
      ["GET", "/api/auth/%2e%2e/leads"], ["GET", "//api/auth/me"], ["POST", "/api/sessions"],
    ]) {
      await expect(requireCurrentUser(await call(path, method)), `${method} ${path}`).rejects.toMatchObject({ code: "PASSWORD_CHANGE_REQUIRED" });
    }
  });

  it("refuses non-request callers (closed by default) and the query-token path", async () => {
    // getCurrentUser() with no request has no path to judge: signed out.
    await expect(getCurrentUser()).resolves.toBeNull();
    await expect(getUserFromToken(await bearer())).resolves.toBeNull();
  });

  it("lets through only who-am-I, the password rule, the change itself, sign-out, own sessions and MFA status", async () => {
    const me = await meRoute(await call("/api/auth/me"));
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: "user-1", passwordChangeRequired: true });
    expect((await passwordPolicyRoute(await call("/api/auth/password-policy"))).status).toBe(200);
    expect((await sessionsRoute(await call("/api/sessions"))).status).toBe(200);
    expect((await mfaStatusRoute(await call("/api/mfa/status"))).status).toBe(200);
    const change = await changePasswordRoute(await call("/api/auth/change-password", "POST", {}, { currentPassword: "Temp-pass-1", newPassword: "Own-pass-22" }));
    expect(change.status).toBe(200);
    expect(fixtures.changeOwnPassword).toHaveBeenCalledWith(expect.objectContaining({ id: "user-1", sessionId: "session-1", passwordChangeRequired: true }), "Temp-pass-1", "Own-pass-22");
    const logout = await logoutRoute(await call("/api/auth/logout", "POST"));
    expect(logout.status).toBe(200);
    expect(fixtures.revokeSession).toHaveBeenCalledWith("user-1", "session-1", "user-1", "USER_LOGOUT");
  });

  it("allow-list is exact", () => {
    expect(passwordChangeAllowsRequest({ method: "POST", pathname: "/api/auth/change-password" })).toBe(true);
    expect(passwordChangeAllowsRequest({ method: "post", pathname: "/api/auth/change-password/" })).toBe(true);
    expect(passwordChangeAllowsRequest({ method: "POST", pathname: "/api/mfa/enroll/start" })).toBe(true);
    expect(passwordChangeAllowsRequest({ method: "DELETE", pathname: "/api/sessions/abc" })).toBe(true);
    expect(passwordChangeAllowsRequest({ method: "DELETE", pathname: "/api/sessions/abc/def" })).toBe(false);
    expect(passwordChangeAllowsRequest({ method: "PUT", pathname: "/api/auth/change-password" })).toBe(false);
    expect(passwordChangeAllowsRequest(null)).toBe(false);
  });

  it("a revoked session is still just signed out (session checks run first)", async () => {
    fixtures.validate.mockResolvedValue({ valid: false, reason: "REVOKED" });
    await expect(requireCurrentUser(await call("/api/leads"))).rejects.toThrow("UNAUTHORIZED");
  });
});

describe("unaffected", () => {
  it("existing users (flag false or absent) use every API as before", async () => {
    for (const user of [{ ...baseUser, mustChangePassword: false }, { ...baseUser }]) {
      fixtures.getUser.mockResolvedValue(user);
      const response = await listUsersRoute(await call("/api/users"));
      expect(response.status).toBe(200);
      const resolved = await requireCurrentUser(await call("/api/leads"));
      expect(resolved.passwordChangeRequired).toBe(false);
    }
    expect(fixtures.listUsers).toHaveBeenCalledTimes(2);
  });

  it("an impersonation session is not the user's own access and is not gated", async () => {
    const resolved = await requireCurrentUser(await call("/api/leads", "GET", { isImpersonating: true, impersonatedBy: "platform-admin" }));
    expect(resolved).toMatchObject({ id: "user-1", isImpersonating: true, passwordChangeRequired: false });
  });
});

describe("MFA is still enforced at sign-in for a user with a pending change", () => {
  const loginUser = { id: "user-1", email: baseUser.email, name: "New", tenantId: "tenant-1", roleId: "role-1", status: "ACTIVE", password: "hashed:Temp-pass-1", mfaEnabled: true, createdAt: new Date().toISOString(), passwordChangedAt: new Date().toISOString(), mustChangePassword: true };

  function loginRequest() {
    return new Request("http://localhost/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: baseUser.email, password: "Temp-pass-1" }) });
  }

  it("with TOTP enabled, the temporary password only yields an MFA challenge, never a session", async () => {
    fixtures.login.getLoginUserByEmail.mockResolvedValue(loginUser);
    const response = await loginRoute(loginRequest());
    const body = await response.json();
    expect(body).toMatchObject({ mfaRequired: true });
    expect(fixtures.issueSession).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("an MFA requirement past its grace period still refuses sign-in", async () => {
    fixtures.login.getLoginUserByEmail.mockResolvedValue({ ...loginUser, mfaEnabled: false });
    fixtures.resolveMfaRequirement.mockResolvedValueOnce({ required: true, source: "POLICY_REQUIRED_ALL", graceDeadline: new Date(0).toISOString() } as never);
    fixtures.isPastMfaGracePeriod.mockReturnValueOnce(true);
    const response = await loginRoute(loginRequest());
    expect(response.status).toBe(401);
    expect(fixtures.issueSession).not.toHaveBeenCalled();
  });
});
