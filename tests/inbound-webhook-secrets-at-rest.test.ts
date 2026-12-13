import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// Inbound-webhook signing secrets are encrypted at rest.
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryOneAsSystem: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), createLeadForTenant: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));

import { getInboundWebhookSettingsForTenant, rotateInboundWebhookSecret, sendTestInboundWebhookPayload, verifyInboundWebhookRequest } from "@/lib/server/inbound-webhooks";

const admin = { id: "admin-1", tenantId: "tenant-a" };
const sign = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

beforeEach(() => {
  dbMocks.queryOne.mockReset();
  dbMocks.queryOneAsSystem.mockReset();
});

describe("inbound webhook secrets at rest", () => {
  it("a first-time setting is created with an encrypted secret, and the admin sees the plaintext", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(null) // no setting yet
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: "s-1", config: params[2], isActive: true }));
    const settings = await getInboundWebhookSettingsForTenant(admin);
    const storedConfig = dbMocks.queryOne.mock.calls[1][1][2];
    expect(isEncryptedSecret(storedConfig.currentSecret)).toBe(true);
    expect(decryptSecretAtRest(storedConfig.currentSecret)).toBe(settings.currentSecret);
    expect(settings.currentSecret).toMatch(/^[0-9a-f]{48}$/);
  });

  it("rotation stores both secrets encrypted, including a legacy plain-text outgoing one", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "s-1", config: { currentSecret: "legacy-plain" }, isActive: true })
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: "s-1", config: params[0], isActive: true }));
    const rotated = await rotateInboundWebhookSecret(admin);
    const next = dbMocks.queryOne.mock.calls[1][1][0];
    expect(decryptSecretAtRest(next.currentSecret)).toBe(rotated.currentSecret);
    expect(decryptSecretAtRest(next.previousSecret)).toBe("legacy-plain");
  });

  it("the admin test signs with decrypted plaintext, not the stored envelope", async () => {
    const ciphertext = encryptSecretAtRest("signing-secret");
    dbMocks.queryOne.mockResolvedValue({ id: "s-1", config: { currentSecret: ciphertext }, isActive: true });
    const result = await sendTestInboundWebhookPayload(admin, {});
    const timestamp = result.request.headers["x-webhook-timestamp"];
    expect(result.request.headers["x-webhook-signature"]).toBe(sign("signing-secret", timestamp, result.request.body));
    expect(result.request.headers["x-webhook-signature"]).not.toBe(sign(ciphertext, timestamp, result.request.body));
    expect(result.error).toMatch(/^VALIDATION:/);
  });

  it("verifies signatures against encrypted current and previous secrets", async () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    dbMocks.queryOneAsSystem.mockResolvedValue({
      id: "s-1", tenantId: "tenant-a", isActive: true,
      config: { currentSecret: encryptSecretAtRest("new-secret"), previousSecret: encryptSecretAtRest("old-secret"), previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("new-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("old-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
  });
});
