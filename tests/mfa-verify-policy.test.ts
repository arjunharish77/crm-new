import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyPending: vi.fn(), getUser: vi.fn(), getPlatformAdmin: vi.fn(), suspended: vi.fn(),
  verifyCode: vi.fn(), policy: vi.fn(), issueSession: vi.fn(), passwordChangeToken: vi.fn(), networkAllowed: vi.fn(),
}));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getLoginUserById: mocks.getUser, getActivePlatformAdminByUserId: mocks.getPlatformAdmin, isTenantSuspended: mocks.suspended,
}));
vi.mock("@/lib/server/auth", () => ({ verifyMfaPendingToken: mocks.verifyPending, signPasswordChangeToken: mocks.passwordChangeToken }));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: mocks.issueSession }));
vi.mock("@/lib/server/mfa", () => ({ verifyMfaLoginCode: mocks.verifyCode, createTrustedDevice: vi.fn() }));
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicyForAuthUser: mocks.policy }));
vi.mock("@/lib/server/workspace-networks", () => ({ isNetworkAllowedForWorkspace: mocks.networkAllowed }));
vi.mock("@/lib/server/sign-in-locks", () => ({ countCodeTry: async () => ({ allowed: true, right: async () => undefined, wrong: async () => ({ tell: false }) }) }));
vi.mock("@/lib/server/sign-in-notices", () => ({ tellAboutSignIn: vi.fn() }));
vi.mock("@/lib/server/rate-limit", () => ({ clientIpFromRequest: vi.fn(() => "203.0.113.5") }));

import { POST } from "@/app/api/auth/mfa/verify/route";

const user = { id: "user-a", tenantId: "tenant-a", email: "a@test.invalid", name: "Generated User", roleId: "role-a", status: "ACTIVE", passwordChangedAt: "2020-01-01T00:00:00.000Z" };
const request = () => new Request("http://localhost/api/auth/mfa/verify", { method: "POST", body: JSON.stringify({ mfaToken: "pending-token", code: "123456", tenantId: "forged-tenant" }) });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyPending.mockResolvedValue(user.id);
  mocks.getUser.mockResolvedValue(user);
  mocks.getPlatformAdmin.mockResolvedValue(null);
  mocks.suspended.mockResolvedValue(false);
  mocks.networkAllowed.mockResolvedValue(true);
  mocks.verifyCode.mockResolvedValue({ valid: true, usedBackupCode: false });
  mocks.policy.mockResolvedValue({ passwordExpiryDays: 1, minPasswordLength: 14 });
  mocks.passwordChangeToken.mockResolvedValue("password-change-token");
  mocks.issueSession.mockResolvedValue({ accessToken: "session-token", expiresInSeconds: 3600 });
});

describe("post-MFA password policy before session creation", () => {
  it("uses the saved user/tenant and enforces expiry before issuing a session", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ passwordExpired: true, passwordRule: { minPasswordLength: 14 } });
    expect(mocks.policy).toHaveBeenCalledWith(user);
    expect(mocks.issueSession).not.toHaveBeenCalled();
  });

  it("does not read policy or issue a session for an invalid pending token", async () => {
    mocks.verifyPending.mockResolvedValueOnce(null);
    expect((await POST(request())).status).toBe(401);
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(mocks.issueSession).not.toHaveBeenCalled();
  });

  it("does not continue to policy/session creation when the MFA code fails", async () => {
    mocks.verifyCode.mockResolvedValueOnce({ valid: false });
    expect((await POST(request())).status).toBe(401);
    expect(mocks.policy).not.toHaveBeenCalled();
    expect(mocks.issueSession).not.toHaveBeenCalled();
  });

  it("retains the cookie-only session response when password policy permits login", async () => {
    mocks.policy.mockResolvedValueOnce({ passwordExpiryDays: 0 });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.cookies.get("token")?.value).toBe("session-token");
    expect((await response.json()).access_token).toBeUndefined();
    expect(mocks.issueSession).toHaveBeenCalledWith(user, expect.any(Object));
  });
});
