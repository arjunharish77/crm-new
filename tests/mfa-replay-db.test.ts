import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "SECRET123"),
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

import { verifyMfaLoginCode, disableMfa } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a" };

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
});

describe("TOTP replay", () => {
  it("accepts a code once and records its time step", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    expect(await verifyMfaLoginCode(user, "123456")).toEqual({ valid: true, usedBackupCode: false });
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaLastTotpStep" < $1'), [1234, "user-1"]);
  });

  it("refuses the same code again (no newer step could be claimed) without trying backup codes", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    dbMocks.execute.mockResolvedValueOnce(0); // the claim updated nothing: step 1234 (or later) was already used
    expect(await verifyMfaLoginCode(user, "123456")).toEqual({ valid: false, usedBackupCode: false });
    expect(dbMocks.query).not.toHaveBeenCalled();
  });

  it("disable refuses a replayed code", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123", mfaEnabled: true });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    dbMocks.execute.mockResolvedValueOnce(0);
    await expect(disableMfa(user, "123456")).rejects.toThrow("INVALID_MFA_CODE");
  });

  it("disable forgets the last used step", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123", mfaEnabled: true });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    await disableMfa(user, "123456");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaLastTotpStep" = null'), ["user-1"]);
  });
});

describe("backup code race", () => {
  it("marks a backup code used only while it is still unused", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([{ id: "backup-1", codeHash: "hashed:AAAA-1111" }]);
    expect(await verifyMfaLoginCode(user, "AAAA-1111")).toEqual({ valid: true, usedBackupCode: true });
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringMatching(/where id = \$2 and used = false/), [expect.any(String), "backup-1"]);
  });

  it("the second of two parallel uses fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([{ id: "backup-1", codeHash: "hashed:AAAA-1111" }]);
    dbMocks.execute.mockResolvedValueOnce(0); // the other request marked it used first
    expect(await verifyMfaLoginCode(user, "AAAA-1111")).toEqual({ valid: false, usedBackupCode: false });
  });
});
