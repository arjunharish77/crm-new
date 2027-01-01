import { beforeEach, describe, expect, it, vi } from "vitest";

// AUTH-01 (audit of January 2027): the sign-in and account routes refuse an over-long email, password,
// code or token, and a body over 16 KB, before any other work: no account is looked up, no password is
// compared and nothing is stored. The per-address limit is counted before the body is read, and no
// rate-limit key holds an email as it was typed.
const { mocks, used } = vi.hoisted(() => {
  const mocks = {
    // Everything a route could do after its checks: an account looked up, a password or code checked, a row written.
    work: vi.fn(async (..._args: unknown[]): Promise<any> => null),
    compare: vi.fn(async (..._args: unknown[]) => false),
    keys: [] as string[],
    limited: new Set<string>(),
  };
  return { mocks, used: (name: string) => (...args: unknown[]) => mocks.work(name, ...args) };
});

vi.mock("@/lib/server/rate-limit", () => {
  const limit = async ({ key }: { key: string }) => { mocks.keys.push(key); return { allowed: !mocks.limited.has(key), remaining: 1, resetSeconds: 600 }; };
  return { checkRateLimit: vi.fn(limit), peekRateLimit: vi.fn(limit), giveBackRateLimit: vi.fn(), clientIpFromRequest: vi.fn(() => "203.0.113.5"), connectionFromRequest: vi.fn(() => "203.0.113.5") };
});
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  getLoginUserByEmail: used("getLoginUserByEmail"), getLoginUserById: used("getLoginUserById"),
  getActivePlatformAdminByUserId: used("getActivePlatformAdminByUserId"), isTenantSuspended: used("isTenantSuspended"),
}));
vi.mock("@/lib/server/auth", () => ({
  signMfaPendingToken: used("signMfaPendingToken"), signPasswordChangeToken: used("signPasswordChangeToken"),
  verifyMfaPendingToken: used("verifyMfaPendingToken"), verifyPasswordChangeToken: used("verifyPasswordChangeToken"),
  requireCurrentUser: vi.fn(async () => ({ id: "user-1", tenantId: "tenant-a", email: "asha@example.invalid" })),
  getCurrentUserForSignOut: vi.fn(async () => null),
}));
vi.mock("@/lib/server/password-policy", () => ({
  PasswordPolicyError: class PasswordPolicyError extends Error { errors: string[] = []; },
  passwordRuleForForms: vi.fn(() => ({ rules: [] })), isPasswordExpired: vi.fn(() => false),
  changeOwnPassword: used("changeOwnPassword"), changeExpiredPassword: used("changeExpiredPassword"),
  resetPasswordWithToken: used("resetPasswordWithToken"), acceptInvitationWithToken: used("acceptInvitationWithToken"),
  passwordRuleForResetToken: used("passwordRuleForResetToken"), requestPasswordResetByEmail: used("requestPasswordResetByEmail"),
}));
vi.mock("@/lib/server/mfa", () => ({
  isTrustedDevice: used("isTrustedDevice"), resolveMfaRequirement: used("resolveMfaRequirement"), isPastMfaGracePeriod: vi.fn(() => false),
  verifyMfaLoginCode: used("verifyMfaLoginCode"), createTrustedDevice: used("createTrustedDevice"), disableMfa: used("disableMfa"),
  regenerateBackupCodes: used("regenerateBackupCodes"), confirmMfaEnrollment: used("confirmMfaEnrollment"), startMfaEnrollment: used("startMfaEnrollment"),
}));
vi.mock("@/lib/server/security-policy", () => ({
  DEFAULT_SECURITY_POLICY: { maxLoginAttempts: 5, lockoutDurationMinutes: 30 },
  getEffectiveSecurityPolicyForAuthUser: used("getEffectiveSecurityPolicyForAuthUser"),
}));
vi.mock("@/lib/server/admin", () => ({ bootstrapPlatformAdmin: used("bootstrapPlatformAdmin") }));
vi.mock("@/lib/server/comm-platform-producer", () => ({ passwordResetAvailable: vi.fn(async () => true), passwordResetMayRun: vi.fn(() => true) }));
vi.mock("@/lib/server/workspace-networks", () => ({ isNetworkAllowedForWorkspace: used("isNetworkAllowedForWorkspace") }));
vi.mock("@/lib/server/login-flow", () => ({ issueSessionForUser: used("issueSessionForUser") }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: used("createAuditLog") }));
vi.mock("@/lib/server/platform-audit", () => ({ recordPlatformAuditBestEffort: used("recordPlatformAuditBestEffort") }));
vi.mock("@/lib/server/sign-in-audit", () => ({ reachedLockout: vi.fn(() => false), recordAccountLocked: used("recordAccountLocked"), recordUnknownEmailSignIn: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/sessions", () => ({ revokeSession: used("revokeSession") }));
vi.mock("@/lib/server/push/sealed", () => ({ endAlerts: used("endAlerts") }));
vi.mock("bcryptjs", () => ({ default: { compare: mocks.compare, hash: vi.fn(async () => "hashed") } }));

import { POST as signIn } from "@/app/api/auth/login/route";
import { POST as forgotPassword } from "@/app/api/auth/forgot-password/route";
import { POST as resetPassword } from "@/app/api/auth/reset-password/route";
import { POST as acceptInvitation } from "@/app/api/auth/invitation/route";
import { POST as checkInvitation } from "@/app/api/auth/invitation/check/route";
import { POST as changeExpired } from "@/app/api/auth/change-expired-password/route";
import { POST as changePassword } from "@/app/api/auth/change-password/route";
import { POST as verifyMfa } from "@/app/api/auth/mfa/verify/route";
import { POST as bootstrap } from "@/app/api/auth/bootstrap/route";
import { POST as disableMfa } from "@/app/api/mfa/disable/route";
import { POST as regenerateCodes } from "@/app/api/mfa/regenerate-backup-codes/route";
import { POST as confirmEnrollment } from "@/app/api/mfa/enroll/confirm/route";
import { POST as startEnrollment } from "@/app/api/mfa/enroll/start/route";
import { emailKeyPart, longerThan, MAX_CODE_LENGTH, MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH, MAX_STEP_TOKEN_LENGTH, SIGN_IN_BODY_BYTES } from "@/lib/server/sign-in-input";

type Route = (request: Request) => Promise<Response>;
const post = (body: unknown) => new Request("http://localhost/api/auth/x", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const email = (length: number) => `${"a".repeat(length - "@example.invalid".length)}@example.invalid`;
const text = (length: number) => "p".repeat(length);

beforeEach(() => {
  mocks.work.mockReset().mockResolvedValue(null);
  mocks.compare.mockClear();
  mocks.keys.length = 0;
  mocks.limited.clear();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("BOOTSTRAP_TOKEN", "setup-token-for-this-test");
});

describe("the limits themselves", () => {
  it("are the agreed ones", () => {
    expect([SIGN_IN_BODY_BYTES, MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH, MAX_CODE_LENGTH]).toEqual([16 * 1024, 320, 200, 200]);
    expect(MAX_STEP_TOKEN_LENGTH).toBeLessThan(SIGN_IN_BODY_BYTES);
  });
  it("measure what was sent, and nothing sent is not too long", () => {
    expect(longerThan(text(200), 200)).toBe(false);
    expect(longerThan(text(201), 200)).toBe(true);
    expect(longerThan(undefined, 200)).toBe(false);
    expect(longerThan(null, 200)).toBe(false);
    expect(longerThan([text(150), text(150)], 200)).toBe(true);
  });
});

describe("sign-in", () => {
  it("refuses an email of 321 characters before the account is looked up", async () => {
    const response = await signIn(post({ email: email(321), password: "whatever" }));
    expect([response.status, (await response.json()).message]).toEqual([400, "The email or password is too long."]);
    expect(mocks.work).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.keys).toEqual(["login:ip:203.0.113.5"]);
  });

  it("refuses a password of 201 characters before it is compared with anything", async () => {
    const response = await signIn(post({ email: "asha@example.invalid", password: text(201) }));
    expect([response.status, (await response.json()).message]).toEqual([400, "The email or password is too long."]);
    expect(mocks.work).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.keys).toEqual(["login:ip:203.0.113.5"]);
  });

  it("lets through an email of 320 and a password of 200 characters", async () => {
    const response = await signIn(post({ email: email(320), password: text(200) }));
    expect(response.status).toBe(401);
    expect(mocks.work).toHaveBeenCalledWith("getLoginUserByEmail", email(320));
    expect(mocks.compare).toHaveBeenCalledTimes(1);
  });

  it("refuses a body over 16 KB with 413, before anything is looked up", async () => {
    const response = await signIn(post({ email: "asha@example.invalid", password: "whatever", padding: text(SIGN_IN_BODY_BYTES) }));
    expect(response.status).toBe(413);
    expect(mocks.work).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it("counts the per-address limit before the body is read", async () => {
    mocks.limited.add("login:ip:203.0.113.5");
    const request = post({ email: "asha@example.invalid", password: "whatever" });
    const response = await signIn(request);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("600");
    expect(request.bodyUsed).toBe(false);
    expect(mocks.keys).toEqual(["login:ip:203.0.113.5"]);
  });

  it("builds its keys from a hash of the email, never from the text", async () => {
    await signIn(post({ email: "  Nobody@Example.invalid ", password: "whatever" }));
    const hash = emailKeyPart("nobody@example.invalid");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // The lock: this email at this connection.
    expect(mocks.keys.filter((key) => key.startsWith(`login-lockout:unknown:${hash}:`) && key.endsWith(":203.0.113.5"))).toHaveLength(1);
    expect(mocks.keys.filter((key) => key.toLowerCase().includes("nobody"))).toEqual([]);
  });

  it("still limits each email on its own", async () => {
    await signIn(post({ email: "asha@example.invalid", password: "whatever" }));
    mocks.limited.add(mocks.keys.find((key) => key.startsWith(`login-lockout:unknown:${emailKeyPart("asha@example.invalid")}:`))!);
    mocks.compare.mockClear();
    expect((await signIn(post({ email: "Asha@example.invalid", password: "whatever" }))).status).toBe(429);
    expect((await signIn(post({ email: "ravi@example.invalid", password: "whatever" }))).status).toBe(401);
    // Ravi's password was compared, Asha's wasn't.
    expect(mocks.compare).toHaveBeenCalledTimes(1);
  });
});

describe("the other sign-in and account routes", () => {
  const cases: Array<[string, Route, Record<string, unknown>, number]> = [
    ["reset password: long link secret", resetPassword, { token: text(201), newPassword: "Good-password-1" }, 401],
    ["reset password: long password", resetPassword, { token: text(64), newPassword: text(201) }, 400],
    ["invitation: long link secret", acceptInvitation, { token: text(201), newPassword: "Good-password-1" }, 401],
    ["invitation: long password", acceptInvitation, { token: text(64), newPassword: text(201) }, 400],
    ["expired password: long step token", changeExpired, { passwordChangeToken: text(1001), newPassword: "Good-password-1" }, 401],
    ["expired password: long password", changeExpired, { passwordChangeToken: text(300), newPassword: text(201) }, 400],
    ["change password: long current password", changePassword, { currentPassword: text(201), newPassword: "Good-password-1" }, 400],
    ["change password: long new password", changePassword, { currentPassword: "whatever", newPassword: text(201) }, 400],
    ["two-factor step: long step token", verifyMfa, { mfaToken: text(1001), code: "123456" }, 401],
    ["two-factor step: long code", verifyMfa, { mfaToken: text(300), code: text(201) }, 401],
    ["first admin: long setup token", bootstrap, { setupToken: text(201), name: "Asha", email: "asha@example.invalid", password: "Good-password-1" }, 403],
    ["first admin: long email", bootstrap, { setupToken: "setup-token-for-this-test", name: "Asha", email: email(321), password: "Good-password-1" }, 400],
    ["first admin: long password", bootstrap, { setupToken: "setup-token-for-this-test", name: "Asha", email: "asha@example.invalid", password: text(201) }, 400],
    ["two-factor off: long code", disableMfa, { token: text(201) }, 400],
    ["new backup codes: long code", regenerateCodes, { token: text(201) }, 400],
    ["two-factor set-up, confirm: long code", confirmEnrollment, { token: text(201) }, 400],
    ["two-factor set-up, start: long password", startEnrollment, { currentPassword: text(201) }, 400],
  ];
  it.each(cases)("%s is refused before any other work", async (_name, route, body, status) => {
    const response = await route(post(body));
    expect(response.status).toBe(status);
    expect(mocks.work).not.toHaveBeenCalled();
  });

  it("an invitation check with a long link secret says the link does not work", async () => {
    const response = await checkInvitation(post({ token: text(201) }));
    expect([response.status, await response.json()]).toEqual([200, { valid: false }]);
    expect(mocks.work).not.toHaveBeenCalled();
  });

  it("forgot password: the email's limit is keyed by its hash, and an over-long email is refused", async () => {
    expect((await forgotPassword(post({ email: "Nobody@Example.invalid" }))).status).toBe(200);
    expect(mocks.keys).toEqual(["forgot-password:ip:203.0.113.5", `forgot-password:email:${emailKeyPart("nobody@example.invalid")}`]);
    mocks.work.mockClear();
    expect((await forgotPassword(post({ email: email(321) }))).status).toBe(400);
    expect(mocks.work).not.toHaveBeenCalled();
  });

  const routes: Array<[string, Route]> = [
    ["forgot password", forgotPassword], ["reset password", resetPassword], ["invitation", acceptInvitation], ["invitation check", checkInvitation],
    ["expired password", changeExpired], ["change password", changePassword], ["two-factor step", verifyMfa], ["first admin", bootstrap],
    ["two-factor off", disableMfa], ["new backup codes", regenerateCodes], ["two-factor set-up, confirm", confirmEnrollment], ["two-factor set-up, start", startEnrollment],
  ];
  it.each(routes)("%s refuses a body over 16 KB with 413", async (_name, route) => {
    const response = await route(post({ padding: text(SIGN_IN_BODY_BYTES) }));
    expect(response.status).toBe(413);
    expect(mocks.work).not.toHaveBeenCalled();
  });
});

describe("values that aren't text (CQ-04)", () => {
  // Each used to be turned into text: {} became the password "[object Object]".
  const sent: Array<[string, Route, Record<string, unknown>]> = [
    ["an expired password", changeExpired, { passwordChangeToken: "step", newPassword: { a: 1 } }],
    ["a changed password", changePassword, { currentPassword: "before", newPassword: ["Long-enough-1"] }],
    ["a reset password", resetPassword, { token: "link", newPassword: { a: 1 } }],
    ["a two-factor code", verifyMfa, { mfaToken: "step", code: ["123456"] }],
    ["switching two-factor off", disableMfa, { token: { a: 1 } }],
    ["new backup codes", regenerateCodes, { token: [123456] }],
    ["the first code", confirmEnrollment, { token: true }],
  ];
  it.each(sent)("are refused before any other work: %s", async (_name, route, body) => {
    expect((await route(post(body))).status).toBe(400);
    expect(mocks.work).not.toHaveBeenCalled();
  });
});
