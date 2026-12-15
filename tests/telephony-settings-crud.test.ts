import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leadsRepoMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/server/phone", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/outbound-request-guard", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/outbound-request-guard")>(), assertSafeOutboundUrl: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);

import { saveTelephonySettingsForTenant } from "@/lib/server/crm";
import { isEncryptedSecret, readStoredSecret } from "@/lib/server/secret-encryption";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));


const user = { id: "user-1", tenantId: "tenant-a" };

describe("saveTelephonySettingsForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset();
    leadsRepoMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });

  it("stores click-to-call header values encrypted, keeping the key names", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "setting-1", webhookToken: "t".repeat(64), config: { provider: "custom" } })
      .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: {}, isActive: true });

    await saveTelephonySettingsForTenant(user, { provider: "custom", clickToCallUrl: "https://dialer.example.com/call", clickToCallHeaders: [{ key: "X-Api-Key", value: "dialer-key" }], isActive: true });

    const stored = dbMocks.queryOne.mock.calls[1][1][0].clickToCallHeaders;
    expect(stored[0].key).toBe("X-Api-Key");
    expect(isEncryptedSecret(stored[0].value)).toBe(true);
    expect(readStoredSecret(stored[0].value, { purpose: "telephony.click_to_call_header", tenantId: "tenant-1" })).toBe("dialer-key");
  });

  it("preserves the existing webhook secret even when the client payload omits it", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "setting-1", webhookToken: "t".repeat(64), config: { provider: "old", webhookSecret: "live-secret", previousWebhookSecret: null } })
      .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: { provider: "new" }, isActive: true });

    await saveTelephonySettingsForTenant(user, { provider: "new", clickToCallUrl: "https://dialer.example.com/call", isActive: true });

    const updateCall = dbMocks.queryOne.mock.calls[1];
    // A legacy plain-text secret is carried over sealed (G5 review fix M4), never dropped.
    expect(isEncryptedSecret(updateCall[1][0].webhookSecret)).toBe(true);
    expect(readStoredSecret(updateCall[1][0].webhookSecret, { purpose: "telephony.webhook_secret", tenantId: "tenant-a" })).toBe("live-secret");
    expect(updateCall[1][0]).toMatchObject({ provider: "custom", customProviderName: "new" });
  });

  it("preserves the existing webhook secret even if the client sends a different, stale value for it", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "setting-1", webhookToken: "t".repeat(64), config: { provider: "old", webhookSecret: "live-secret" } })
      .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: {}, isActive: true });

    await saveTelephonySettingsForTenant(user, { provider: "new", clickToCallUrl: "https://dialer.example.com/call", webhookSecret: "stale-client-side-value", isActive: true });

    const updateCall = dbMocks.queryOne.mock.calls[1];
    expect(readStoredSecret(updateCall[1][0].webhookSecret, { purpose: "telephony.webhook_secret", tenantId: "tenant-a" })).toBe("live-secret");
  });

  it("leaves the secret null when creating telephony settings for the first time", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(null) // getTelephonySettingsForTenant finds no existing row
      .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: { provider: "new" }, isActive: true })
      .mockResolvedValueOnce({ webhookToken: "t".repeat(64) }); // the new row gets its call-update token

    await saveTelephonySettingsForTenant(user, { provider: "new", clickToCallUrl: "https://dialer.example.com/call", isActive: true });

    const insertCall = dbMocks.queryOne.mock.calls[1];
    expect(insertCall[1][2].webhookSecret).toBeNull();
  });

  it("encrypts a new Plivo token and never stores the browser's plaintext field", async () => {
    const previousKey = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
    process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = "test-plivo-encryption-key";
    try {
      dbMocks.queryOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "setting-1", type: "TELEPHONY", config: {}, isActive: false })
        .mockResolvedValueOnce({ webhookToken: "t".repeat(64) });

      await saveTelephonySettingsForTenant(user, { provider: "plivo", plivoAuthId: "AUTH", plivoAuthToken: "secret-token", isActive: false });

      const stored = dbMocks.queryOne.mock.calls[1][1][2];
      expect(stored.plivoAuthTokenEncrypted).toMatch(/^v1:/);
      expect(stored.plivoAuthTokenEncrypted).not.toContain("secret-token");
      expect(stored).not.toHaveProperty("plivoAuthToken");
    } finally {
      if (previousKey === undefined) delete process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY;
      else process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY = previousKey;
    }
  });
});
