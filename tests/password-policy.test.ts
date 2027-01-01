import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const transactionMocks = vi.hoisted(() => ({ client: { query: vi.fn() }, withTransaction: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: transactionMocks.withTransaction }));
vi.mock("@/lib/server/auth", () => ({ verifyPasswordChangeToken: vi.fn(async (token: string) => token === "pending-token" ? "user-1" : null) }));

const policyMocks = vi.hoisted(() => ({ getEffectiveSecurityPolicy: vi.fn(), getEffectiveSecurityPolicyForAuthUser: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const notificationMocks = vi.hoisted(() => ({ createUserNotificationForActor: vi.fn().mockResolvedValue(undefined) }));
const sessionMocks = vi.hoisted(() => ({ revokeAllSessionsForUser: vi.fn().mockResolvedValue(undefined), revokeAllOtherSessions: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => policyMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/server/sessions", () => sessionMocks);
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import {
  validatePasswordStrength,
  isPasswordExpired,
  changeOwnPassword,
  changeExpiredPassword,
  adminGeneratePasswordResetToken,
  resetPasswordWithToken,
  checkSuspiciousLogin,
  passwordRuleForResetToken,
  PasswordPolicyError,
} from "@/lib/server/password-policy";

const STRICT_POLICY = {
  minPasswordLength: 8,
  requireUppercase: true,
  requireLowercase: true,
  requireNumbers: true,
  requireSpecialChars: true,
  preventPasswordReuse: 5,
  passwordExpiryDays: 90,
};

const LOOSE_POLICY = { ...STRICT_POLICY, requireSpecialChars: false, preventPasswordReuse: 0, passwordExpiryDays: 90 };

beforeEach(() => {
  transactionMocks.withTransaction.mockReset().mockImplementation(async (_user, work) => work(transactionMocks.client));
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset().mockImplementation(async (sql, values) => {
    if (sql.includes("for update of u")) return { id: values[0], tenantId: values[1], password: "hashed:correct", passwordChangedAt: "2020-01-01T00:00:00.000Z", tenantStatus: "ACTIVE" };
    if (sql.includes('select status from "Tenant"')) return { status: "ACTIVE" };
    if (sql.includes('set "usedAt"')) return { id: "reset-1" };
    return null;
  });
  dbMocks.execute.mockReset().mockResolvedValue(1);
  policyMocks.getEffectiveSecurityPolicy.mockReset().mockResolvedValue({ ...LOOSE_POLICY });
  policyMocks.getEffectiveSecurityPolicyForAuthUser.mockReset().mockResolvedValue({ ...LOOSE_POLICY });
  crmMocks.createAuditLog.mockClear();
  notificationMocks.createUserNotificationForActor.mockClear();
  sessionMocks.revokeAllSessionsForUser.mockClear();
});

describe("validatePasswordStrength", () => {
  it("accepts a password that satisfies every rule", () => {
    expect(validatePasswordStrength("Str0ng!Pass", STRICT_POLICY)).toEqual([]);
  });

  it("flags each missing requirement independently", () => {
    expect(validatePasswordStrength("short", STRICT_POLICY)).toContain("Must be at least 8 characters");
    expect(validatePasswordStrength("alllowercase1!", STRICT_POLICY)).toContain("Must include an uppercase letter");
    expect(validatePasswordStrength("ALLUPPERCASE1!", STRICT_POLICY)).toContain("Must include a lowercase letter");
    expect(validatePasswordStrength("NoNumbersHere!", STRICT_POLICY)).toContain("Must include a number");
    expect(validatePasswordStrength("NoSpecialChars1", STRICT_POLICY)).toContain("Must include a special character");
  });

  it("skips a rule entirely when the policy doesn't require it", () => {
    const allOff = { ...STRICT_POLICY, minPasswordLength: 4, requireUppercase: false, requireLowercase: false, requireNumbers: false, requireSpecialChars: false };
    expect(validatePasswordStrength("nouppercase", allOff)).toEqual([]);
  });
});

describe("isPasswordExpired", () => {
  it("never expires when passwordExpiryDays is 0", () => {
    expect(isPasswordExpired("2020-01-01T00:00:00.000Z", { passwordExpiryDays: 0 })).toBe(false);
  });

  it("is false when there's no recorded change date", () => {
    expect(isPasswordExpired(null, { passwordExpiryDays: 30 })).toBe(false);
  });

  it("is false within the expiry window", () => {
    expect(isPasswordExpired(new Date().toISOString(), { passwordExpiryDays: 30 })).toBe(false);
  });

  it("is true once the expiry window has passed", () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    expect(isPasswordExpired(old, { passwordExpiryDays: 30 })).toBe(true);
  });
});

describe("changeOwnPassword", () => {
  const user = { id: "user-1", tenantId: "tenant-a" };

  it("rejects the wrong current password", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a", password: "hashed:correct", passwordChangedAt: "2020-01-01T00:00:00.000Z", tenantStatus: "ACTIVE" });
    await expect(changeOwnPassword(user, "wrong", "NewPass123")).rejects.toThrow("INVALID_CURRENT_PASSWORD");
  });

  it("rejects a new password that fails the strength policy", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a", password: "hashed:correct", passwordChangedAt: "2020-01-01T00:00:00.000Z", tenantStatus: "ACTIVE" });
    policyMocks.getEffectiveSecurityPolicy.mockResolvedValueOnce(STRICT_POLICY);
    await expect(changeOwnPassword(user, "correct", "weak")).rejects.toThrow(PasswordPolicyError);
  });

  it("rejects a new password matching one in the reuse window", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a", password: "hashed:correct", passwordChangedAt: "2020-01-01T00:00:00.000Z", tenantStatus: "ACTIVE" });
    policyMocks.getEffectiveSecurityPolicy.mockResolvedValueOnce(STRICT_POLICY);
    dbMocks.query.mockResolvedValueOnce([{ passwordHash: "hashed:OldPass123!" }]);
    await expect(changeOwnPassword(user, "correct", "OldPass123!")).rejects.toThrow(PasswordPolicyError);
  });

  it("updates the password, records history, and writes an audit log on success", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a", password: "hashed:correct", passwordChangedAt: "2020-01-01T00:00:00.000Z", tenantStatus: "ACTIVE" });
    policyMocks.getEffectiveSecurityPolicy.mockResolvedValueOnce(STRICT_POLICY);
    dbMocks.query.mockResolvedValueOnce([]);
    await changeOwnPassword(user, "correct", "NewPass123!");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('update "User" set password'), ["hashed:NewPass123!", "user-1", "tenant-a", "hashed:correct"], transactionMocks.client);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('insert into "PasswordHistory"'), expect.arrayContaining(["hashed:NewPass123!"]), transactionMocks.client);
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "PASSWORD_CHANGED", "USER", "user-1", null, null, null, transactionMocks.client);
    expect(policyMocks.getEffectiveSecurityPolicy).toHaveBeenCalledWith(user.tenantId, transactionMocks.client);
    expect(policyMocks.getEffectiveSecurityPolicyForAuthUser).not.toHaveBeenCalled();
  });
});

describe("changeExpiredPassword", () => {
  it("does not require the current password, and audits as a post-expiry change", async () => {
    const user = { id: "user-1", tenantId: "tenant-a" };
    dbMocks.query.mockResolvedValueOnce([]);
    await changeExpiredPassword(user, "NewPass123!", "pending-token");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('update "User" set password'), expect.anything(), transactionMocks.client);
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "PASSWORD_CHANGED_AFTER_EXPIRY", "USER", "user-1", null, null, null, transactionMocks.client);
    expect(policyMocks.getEffectiveSecurityPolicyForAuthUser).toHaveBeenCalledWith(user, transactionMocks.client);
    expect(policyMocks.getEffectiveSecurityPolicy).not.toHaveBeenCalled();
  });

  it("still enforces strength and reuse rules", async () => {
    const user = { id: "user-1", tenantId: "tenant-a" };
    policyMocks.getEffectiveSecurityPolicyForAuthUser.mockResolvedValueOnce(STRICT_POLICY);
    await expect(changeExpiredPassword(user, "weak", "pending-token")).rejects.toThrow(PasswordPolicyError);
  });
  it("refuses a wrong-purpose or expired continuation before any password transaction", async () => {
    await expect(changeExpiredPassword({ id: "user-1", tenantId: "tenant-a" }, "NewPass123!", "invalid-token")).rejects.toThrow("PASSWORD_CHANGE_NO_LONGER_VALID");
    expect(transactionMocks.withTransaction).not.toHaveBeenCalled();
  });

  it("refuses replay once the saved password is fresh", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a", password: "hashed:correct", tenantStatus: "ACTIVE", passwordChangedAt: new Date().toISOString() });
    await expect(changeExpiredPassword({ id: "user-1", tenantId: "tenant-a" }, "NewPass123!", "pending-token")).rejects.toThrow("PASSWORD_CHANGE_NO_LONGER_VALID");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

});

describe("adminGeneratePasswordResetToken", () => {
  const admin = { id: "admin-1", tenantId: "tenant-a" };

  it("throws when the target user isn't found in this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(adminGeneratePasswordResetToken(admin, "user-1", "tenant-a")).rejects.toThrow("USER_NOT_FOUND");
  });

  it("issues a token, stores only its hash, and audits the issuance", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1" });
    const result = await adminGeneratePasswordResetToken(admin, "user-1", "tenant-a");
    expect(result.token).toEqual(expect.any(String));
    expect(result.expiresAt).toEqual(expect.any(String));
    const insertCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "PasswordResetToken"'));
    expect(insertCall).toBeTruthy();
    expect(insertCall![1]).not.toContain(result.token); // only the hash is persisted, never the raw token
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(admin, "PASSWORD_RESET_TOKEN_ISSUED", "USER", "user-1", null, null, { issuedBy: "admin-1" });
  });
});

describe("resetPasswordWithToken", () => {
  it("rejects an invalid or expired token", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(resetPasswordWithToken("bad-token", "NewPass123!")).rejects.toThrow("INVALID_OR_EXPIRED_TOKEN");
  });

  it("still enforces strength/reuse for the token's target user", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "reset-1", userId: "user-1", tenantId: "tenant-a" });
    policyMocks.getEffectiveSecurityPolicyForAuthUser.mockResolvedValueOnce(STRICT_POLICY);
    await expect(resetPasswordWithToken("raw-token", "weak")).rejects.toThrow(PasswordPolicyError);
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("resets the password, marks the token used, revokes every session, and audits completion", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "reset-1", userId: "user-1", tenantId: "tenant-a" });
    dbMocks.query.mockResolvedValueOnce([]);
    await resetPasswordWithToken("raw-token", "NewPass123!");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('update "User" set password'), expect.anything(), transactionMocks.client);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('update "PasswordResetToken" set "usedAt"'), expect.anything(), transactionMocks.client);
    expect(sessionMocks.revokeAllSessionsForUser).toHaveBeenCalledWith("user-1", "PASSWORD_RESET", transactionMocks.client);
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith({ id: "user-1", tenantId: "tenant-a" }, "PASSWORD_RESET_COMPLETED", "USER", "user-1", null, null, null, transactionMocks.client);
  });
  it("fails the transaction if session revocation fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "reset-1", userId: "user-1", tenantId: "tenant-a" });
    sessionMocks.revokeAllSessionsForUser.mockRejectedValueOnce(new Error("session write failed"));
    await expect(resetPasswordWithToken("raw-token", "NewPass123!")).rejects.toThrow("session write failed");
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("does not record history or report success for a missing password update", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "reset-1", userId: "user-1", tenantId: "tenant-a" });
    dbMocks.execute.mockResolvedValueOnce(0);
    await expect(resetPasswordWithToken("raw-token", "NewPass123!")).rejects.toThrow("PASSWORD_SUBJECT_UNAVAILABLE");
    expect(sessionMocks.revokeAllSessionsForUser).not.toHaveBeenCalled();
    expect(dbMocks.execute).not.toHaveBeenCalledWith(expect.stringContaining('insert into "PasswordHistory"'), expect.anything(), expect.anything());
  });

});

describe("passwordRuleForResetToken", () => {
  it("does not look up any policy for an invalid token", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    expect(await passwordRuleForResetToken("expired-token")).toBeNull();
    expect(policyMocks.getEffectiveSecurityPolicyForAuthUser).not.toHaveBeenCalled();
  });

  it("uses the valid token's saved user/tenant rather than a submitted tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a" });
    policyMocks.getEffectiveSecurityPolicyForAuthUser.mockResolvedValueOnce({ ...STRICT_POLICY, minPasswordLength: 14 });
    expect((await passwordRuleForResetToken("valid-token"))?.minPasswordLength).toBe(14);
    expect(policyMocks.getEffectiveSecurityPolicyForAuthUser).toHaveBeenCalledWith({ id: "user-1", tenantId: "tenant-a" });
    expect(policyMocks.getEffectiveSecurityPolicy).not.toHaveBeenCalled();
  });
});

describe("checkSuspiciousLogin", () => {
  const user = { id: "user-1", tenantId: "tenant-a" };

  it("does nothing when no IP is available", async () => {
    await checkSuspiciousLogin(user, null);
    expect(dbMocks.query).not.toHaveBeenCalled();
    expect(notificationMocks.createUserNotificationForActor).not.toHaveBeenCalled();
  });

  it("does nothing on a user's very first-ever login (nothing to compare against)", async () => {
    dbMocks.query.mockResolvedValueOnce([]);
    await checkSuspiciousLogin(user, "1.2.3.4");
    expect(notificationMocks.createUserNotificationForActor).not.toHaveBeenCalled();
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("does nothing when this IP has been seen before", async () => {
    dbMocks.query.mockResolvedValueOnce([{ id: "session-old" }]);
    dbMocks.queryOne.mockResolvedValueOnce({ id: "session-old" });
    await checkSuspiciousLogin(user, "1.2.3.4");
    expect(notificationMocks.createUserNotificationForActor).not.toHaveBeenCalled();
  });

  it("notifies and audits a login from a brand-new IP when history exists", async () => {
    dbMocks.query.mockResolvedValueOnce([{ id: "session-old" }]);
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await checkSuspiciousLogin(user, "9.9.9.9");
    expect(notificationMocks.createUserNotificationForActor).toHaveBeenCalledWith(
      user, expect.objectContaining({ userId: "user-1", tenantId: "tenant-a", data: { type: "auth.suspiciousLogin", ip: "9.9.9.9" } }),
    );
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "SUSPICIOUS_LOGIN_NEW_IP", "USER", "user-1", null, null, { ip: "9.9.9.9" });
  });
});

// Sign-in refuses a longer password (sign-in-input.ts), so nobody may be given one.
describe("the longest password that can be set", () => {
  const policy = { minPasswordLength: 8, requireUppercase: false, requireLowercase: false, requireNumbers: false, requireSpecialChars: false, preventPasswordReuse: 0, passwordExpiryDays: 0 };
  it("is the longest one sign-in accepts", () => {
    expect(validatePasswordStrength("a".repeat(200), policy)).toEqual([]);
    expect(validatePasswordStrength("a".repeat(201), policy)).toEqual(["Must be at most 200 characters"]);
  });
});
