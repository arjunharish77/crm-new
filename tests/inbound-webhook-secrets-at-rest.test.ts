import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// Inbound-webhook signing secrets are encrypted at rest.
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryOneAsSystem: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => dbMocks);
// G5: the one-time display after a rotation writes a REVEAL access row; not under test here.
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), recordSecretReveal: vi.fn() }));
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
  it("a read never creates a secret or returns one; the first Create seals it and shows the plaintext once (G5 §3.6)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null); // no setting yet
    expect(await getInboundWebhookSettingsForTenant(admin)).toEqual({ configured: false, lastChangedAt: null, hasPreviousSecret: false, previousSecretExpiresAt: null, isActive: false });
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);

    dbMocks.queryOne
      .mockResolvedValueOnce(null) // still no setting
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: params[0], config: params[2], isActive: true, updatedAt: params[3] }));
    const created = await rotateInboundWebhookSecret(admin);
    const storedConfig = dbMocks.queryOne.mock.calls[2][1][2];
    expect(isEncryptedSecret(storedConfig.currentSecret)).toBe(true);
    expect(decryptSecretAtRest(storedConfig.currentSecret, { purpose: "inbound_webhook.secret", tenantId: "tenant-1" })).toBe(created.currentSecret);
    expect(created.currentSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(created).toMatchObject({ created: true, configured: true, hasPreviousSecret: false });
  });

  it("rotation stores both secrets encrypted, including a legacy plain-text outgoing one", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "s-1", config: { currentSecret: "legacy-plain" }, isActive: true })
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: "s-1", config: params[0], isActive: true }));
    const rotated = await rotateInboundWebhookSecret(admin);
    const next = dbMocks.queryOne.mock.calls[1][1][0];
    expect(decryptSecretAtRest(next.currentSecret, { purpose: "inbound_webhook.secret", tenantId: "tenant-1" })).toBe(rotated.currentSecret);
    expect(decryptSecretAtRest(next.previousSecret, { purpose: "inbound_webhook.secret", tenantId: "tenant-1" })).toBe("legacy-plain");
  });

  it("the admin test signs with decrypted plaintext, not the stored envelope", async () => {
    const ciphertext = encryptSecretAtRest("signing-secret", { purpose: "inbound_webhook.secret", tenantId: "tenant-1" });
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
      config: { currentSecret: encryptSecretAtRest("new-secret", { purpose: "inbound_webhook.secret", tenantId: "tenant-1" }), previousSecret: encryptSecretAtRest("old-secret", { purpose: "inbound_webhook.secret", tenantId: "tenant-1" }), previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("new-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("old-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
  });
});
