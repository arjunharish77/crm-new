import { beforeEach, describe, expect, it, vi } from "vitest";

// Settings that nothing enforces can't be switched on through the generic patch.
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => dbMocks);

import { updateSecurityPolicy } from "@/lib/server/security-policy";

beforeEach(() => {
  dbMocks.queryOne.mockReset();
});

describe("updateSecurityPolicy ignores unenforced settings", () => {
  it.each([
    ["enforceIpRestrictions", true],
    ["allowedIpRanges", ["203.0.113.0/24"]],
    ["blockedIpRanges", ["198.51.100.0/24"]],
    ["enforceAuditLogging", false],
    ["logFailedLoginAttempts", false],
    ["requireLoginNotifications", true],
    ["enableTwoFactor", true],
  ])("%s is not written", async (field, value) => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" });
    await updateSecurityPolicy("tenant-a", { [field]: value });
    for (const call of dbMocks.queryOne.mock.calls) expect(String(call[0])).not.toContain(`"${field}" =`);
  });

  it("enforced settings in the same save are still written", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", maxLoginAttempts: 4 });
    await updateSecurityPolicy("tenant-a", { maxLoginAttempts: 4, enforceIpRestrictions: true });
    const update = String(dbMocks.queryOne.mock.calls[1][0]);
    expect(update).toContain('"maxLoginAttempts" = $1');
    expect(update).not.toContain('"enforceIpRestrictions" =');
  });
});
