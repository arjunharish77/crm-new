import { beforeEach, describe, expect, it, vi } from "vitest";

// A session alone must not be enough to move someone's two-factor to a new authenticator.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "NEWSECRET"),
  generateTotpUri: vi.fn(() => "otpauth://totp/test"),
  matchTotpStep: vi.fn(),
  verifyTotpToken: vi.fn(),
  generateBackupCodes: vi.fn(() => ["AAAA-1111"]),
}));
const sessionMocks = vi.hoisted(() => ({ revokeAllSessionsForUser: vi.fn(), revokeAllOtherSessions: vi.fn() }));
const emailMocks = vi.hoisted(() => ({ isSystemEmailConfigured: vi.fn(() => true), sendSystemEmail: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/totp", () => totpMocks);
vi.mock("@/lib/server/sessions", () => sessionMocks);
vi.mock("@/lib/server/system-email", () => emailMocks);
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import { startMfaEnrollment, confirmMfaEnrollment, disableMfa } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a", sessionId: "session-1" };

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
  sessionMocks.revokeAllOtherSessions.mockReset().mockResolvedValue({ revoked: 1 });
  emailMocks.sendSystemEmail.mockReset().mockResolvedValue(undefined);
});

describe("startMfaEnrollment", () => {
  it("refuses while two-factor is already on, without touching the stored secret", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: true, password: "hashed:pw" });
    await expect(startMfaEnrollment(user, "a@example.com", "pw")).rejects.toThrow("MFA_ALREADY_ENABLED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a wrong current password", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    await expect(startMfaEnrollment(user, "a@example.com", "wrong")).rejects.toThrow("INVALID_CURRENT_PASSWORD");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("with the right password, stores the pending secret only while two-factor is off", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    const result = await startMfaEnrollment(user, "a@example.com", "pw");
    expect(result.secret).toBe("NEWSECRET");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('and "mfaEnabled" = false'), expect.arrayContaining(["user-1"]));
    // A step claimed under the old secret must not reject the first code of the new one.
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaLastTotpStep" = null'), expect.arrayContaining(["user-1"]));
  });
});

describe("confirmMfaEnrollment", () => {
  it("refuses when two-factor is already on (no new backup codes)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: true });
    await expect(confirmMfaEnrollment(user, "123456")).rejects.toThrow("MFA_ALREADY_ENABLED");
    expect(totpMocks.matchTotpStep).not.toHaveBeenCalled();
  });

  it("turning it on ends the account's other sessions and tells the account holder", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: false })
      .mockResolvedValueOnce({ email: "a@example.com", name: "Asha" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    await confirmMfaEnrollment(user, "123456");
    expect(sessionMocks.revokeAllOtherSessions).toHaveBeenCalledWith("user-1", "session-1", "user-1");
    await vi.waitFor(() => expect(emailMocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "a@example.com", subject: "Two-factor sign-in was turned on" })));
  });
});

describe("disableMfa", () => {
  it("turning it off ends the account's other sessions and tells the account holder", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: true })
      .mockResolvedValueOnce({ email: "a@example.com", name: "Asha" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    await disableMfa(user, "123456");
    expect(sessionMocks.revokeAllOtherSessions).toHaveBeenCalledWith("user-1", "session-1", "user-1");
    await vi.waitFor(() => expect(emailMocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: "Two-factor sign-in was turned off" })));
  });
});
