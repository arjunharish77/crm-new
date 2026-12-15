import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// TOTP seeds are encrypted at rest; legacy plain seeds still verify.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "JBSWY3DPEHPK3PXP"),
  generateTotpUri: vi.fn(() => "otpauth://totp/test"),
  matchTotpStep: vi.fn(),
  verifyTotpToken: vi.fn(),
  generateBackupCodes: vi.fn(() => ["AAAA-1111"]),
}));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/totp", () => totpMocks);
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import { startMfaEnrollment, verifyMfaLoginCode } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a" };

beforeEach(() => {
  dbMocks.queryOne.mockReset();
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
});

describe("TOTP seeds at rest", () => {
  it("enrolment stores the seed encrypted and shows the plaintext once", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    const result = await startMfaEnrollment(user, "a@example.com", "pw");
    const stored = dbMocks.execute.mock.calls[0][1][0];
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(decryptSecretAtRest(stored, { purpose: "user.mfa_secret", tenantId: "tenant-1" })).toBe(result.secret);
  });

  it("codes are checked against the decrypted seed", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: encryptSecretAtRest("JBSWY3DPEHPK3PXP", { purpose: "user.mfa_secret", tenantId: "tenant-1" }) });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    expect((await verifyMfaLoginCode(user, "123456")).valid).toBe(true);
    expect(totpMocks.matchTotpStep).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP", "123456");
  });

  it("a legacy plain seed still works until the backfill runs", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "JBSWY3DPEHPK3PXP" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    expect((await verifyMfaLoginCode(user, "123456")).valid).toBe(true);
    expect(totpMocks.matchTotpStep).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP", "123456");
  });
});
