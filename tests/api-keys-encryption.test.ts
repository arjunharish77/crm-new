import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// API key secrets are encrypted at rest (not hashed: signed mode needs the raw secret to compute the HMAC).
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
// Mapping/encryption units; native PG checks exercise the real authority/transaction boundary.
vi.mock("@/lib/server/api-key-rotation-context", () => {
  const administration = async (user: {tenantId:string|null;isImpersonating?:boolean}, _id: string|null, action: string, work: (tx: unknown) => Promise<unknown>) => {
    if(user.isImpersonating)throw new Error(`IMPERSONATION_BLOCKED:${action}`);
    if(!user.tenantId)throw new Error("TENANT_CONTEXT_REQUIRED");
    await (await import("@/lib/server/entitlements")).assertFeatureEnabled(user.tenantId,"apiAccessEnabled");
    return work({query:vi.fn()});
  };
  return {
    withKeyAdministrationTransaction: administration,
    withKeyRotationTransaction: (user: {tenantId:string|null;isImpersonating?:boolean}, id: string, work: (tx: unknown) => Promise<unknown>) => administration(user, id, "rotate_api_key", work),
  };
});
vi.mock("@/lib/server/security-policy", () => ({getEffectiveSecurityPolicy:vi.fn(async()=>({privilegedActionApprovalRequired:false}))}));
vi.mock("@/lib/server/crm", () => ({createAuditLog:vi.fn(async()=>"audit-id")}));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn().mockResolvedValue(undefined), isFeatureEnabledForTenant: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 59, resetSeconds: 60 }),
  clientIpFromRequest: vi.fn().mockReturnValue("203.0.113.10"),
}));

import { authenticateApiKeyRequest, createApiKeyForTenant, rotateApiKeyForTenant } from "@/lib/repositories/api-keys-postgres";

const user = { id: "user-1", tenantId: "tenant-a" };
const ctx = { method: "GET", path: "/api/v1/leads", rawBody: "" };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "key-1", tenantId: "tenant-a", name: "Key", secret: encryptSecretAtRest("current-secret", { purpose: "api_key.secret", tenantId: "tenant-1" }), previousSecret: null, previousSecretExpiresAt: null,
  permissions: { leads: "full" }, ipAllowlist: null, rateLimitPerMinute: 60, expiresAt: null, lastUsedAt: null, lastUsedIp: null,
  isActive: true, revokedAt: null, createdBy: "user-1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", tenantStatus: "ACTIVE", ...overrides,
});

beforeEach(() => {
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
});

describe("API key secrets at rest", () => {
  it("create stores ciphertext and returns the plaintext once", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row());
    const created = await createApiKeyForTenant(user, { name: "Key" });
    const storedSecret = dbMocks.queryOne.mock.calls[0][1][3];
    expect(isEncryptedSecret(storedSecret)).toBe(true);
    expect(decryptSecretAtRest(storedSecret, { purpose: "api_key.secret", tenantId: "tenant-1" })).toBe(created.secret);
  });

  it("rotate encrypts both the new secret and a legacy plain-text outgoing one", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: "legacy-plain" })).mockResolvedValueOnce(row());
    const rotated = await rotateApiKeyForTenant(user, "key-1");
    const [newSecret, previousSecret] = dbMocks.queryOne.mock.calls[1][1];
    expect(decryptSecretAtRest(newSecret, { purpose: "api_key.secret", tenantId: "tenant-1" })).toBe(rotated.secret);
    expect(decryptSecretAtRest(previousSecret, { purpose: "api_key.secret", tenantId: "tenant-1" })).toBe("legacy-plain");
  });

  it("bearer mode works against an encrypted secret", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "bearer" });
  });

  it("bearer mode rejects the ciphertext itself as a secret", async () => {
    const stored = encryptSecretAtRest("current-secret", { purpose: "api_key.secret", tenantId: "tenant-1" });
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: stored }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: `Bearer key-1.${stored}` } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "INVALID_SECRET" });
  });

  it("signed mode works against an encrypted secret and an encrypted previous secret", async () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "old-secret").update(`${timestamp}.GET./api/v1/leads.`).digest("hex");
    dbMocks.queryOne.mockResolvedValueOnce(row({ previousSecret: encryptSecretAtRest("old-secret", { purpose: "api_key.secret", tenantId: "tenant-1" }), previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { "x-api-key-id": "key-1", "x-api-timestamp": timestamp, "x-api-signature": signature } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "signed" });
  });

  it("a legacy plain-text key keeps working until the backfill runs", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: "current-secret" }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "bearer" });
  });
});
