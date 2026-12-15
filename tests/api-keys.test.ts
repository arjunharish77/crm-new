import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { DatabaseError } from "@/lib/db/errors";
import { decryptSecretAtRest } from "@/lib/server/secret-encryption";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const entitlementsMocks = vi.hoisted(() => ({
  assertFeatureEnabled: vi.fn().mockResolvedValue(undefined),
  isFeatureEnabledForTenant: vi.fn().mockResolvedValue(true),
}));
const rateLimitMocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 59, resetSeconds: 60 }),
  clientIpFromRequest: vi.fn().mockReturnValue("203.0.113.10"),
}));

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
vi.mock("@/lib/server/entitlements", () => entitlementsMocks);
vi.mock("@/lib/server/rate-limit", () => rateLimitMocks);

import {
  createApiKeyForTenant,
  listApiKeysForTenant,
  updateApiKeyForTenant,
  revokeApiKeyForTenant,
  rotateApiKeyForTenant,
  authenticateApiKeyRequest,
  runApiKeyRequest,
  hasApiKeyPermission,
  ApiKeyAuthenticationError,
} from "@/lib/repositories/api-keys-postgres";

const user = { id: "user-1", tenantId: "tenant-a" };

function apiKeyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "key-1",
    tenantId: "tenant-a",
    name: "Test Key",
    secret: "current-secret",
    previousSecret: null,
    previousSecretExpiresAt: null,
    permissions: { leads: "full" },
    ipAllowlist: null,
    rateLimitPerMinute: 60,
    expiresAt: null,
    lastUsedAt: null,
    lastUsedIp: null,
    isActive: true,
    revokedAt: null,
    createdBy: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    tenantStatus: "ACTIVE",
    ...overrides,
  };
}

describe("api key CRUD", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    entitlementsMocks.assertFeatureEnabled.mockReset().mockResolvedValue(undefined);
    entitlementsMocks.isFeatureEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  describe("createApiKeyForTenant", () => {
    it("throws without a tenant", async () => {
      await expect(createApiKeyForTenant({ id: "u1", tenantId: null }, { name: "x" })).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    });

    it("throws API_KEY_NAME_REQUIRED for a blank name", async () => {
      await expect(createApiKeyForTenant(user, { name: "   " })).rejects.toThrow("API_KEY_NAME_REQUIRED");
    });

    it("propagates a disabled apiAccessEnabled feature", async () => {
      entitlementsMocks.assertFeatureEnabled.mockRejectedValueOnce(new Error("FEATURE_DISABLED:apiAccessEnabled"));
      await expect(createApiKeyForTenant(user, { name: "Key" })).rejects.toThrow("FEATURE_DISABLED");
    });

    it("creates a key and returns the plaintext secret exactly once", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
      const created = await createApiKeyForTenant(user, { name: "Test Key", permissions: { leads: "full" } });
      expect(created.secret).toMatch(/^[0-9a-f]{48}$/);
      expect((created as any).previousSecret).toBeUndefined();
    });

    it("throws DUPLICATE_API_KEY_NAME on a unique-constraint violation", async () => {
      dbMocks.queryOne.mockRejectedValueOnce(new DatabaseError("duplicate", { code: "23505" }));
      await expect(createApiKeyForTenant(user, { name: "Dup" })).rejects.toThrow("DUPLICATE_API_KEY_NAME");
    });
  });

  describe("listApiKeysForTenant", () => {
    it("never returns the secret or previousSecret fields", async () => {
      dbMocks.query.mockResolvedValueOnce([apiKeyRow({ previousSecret: "old-secret" })]);
      const keys = await listApiKeysForTenant(user);
      expect((keys[0] as any).secret).toBeUndefined();
      expect((keys[0] as any).previousSecret).toBeUndefined();
    });
  });

  describe("updateApiKeyForTenant", () => {
    it("refuses a revoked key", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ isActive: false }));
      await expect(updateApiKeyForTenant(user, "key-1", { name: "New" })).rejects.toThrow("API_KEY_REVOKED");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    });

    it("rejects invalid input before touching the database", async () => {
      await expect(updateApiKeyForTenant(user, "key-1", { rateLimitPerMinute: "fast" })).rejects.toThrow("API_KEY_INPUT_INVALID:rateLimitPerMinute");
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
    });

    it("refuses while impersonating", async () => {
      await expect(updateApiKeyForTenant({ ...user, isImpersonating: true }, "key-1", { name: "New" })).rejects.toThrow("IMPERSONATION_BLOCKED:update_api_key");
    });

    it("throws API_KEY_NOT_FOUND when the row doesn't exist for this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(updateApiKeyForTenant(user, "missing", { name: "New" })).rejects.toThrow("API_KEY_NOT_FOUND");
    });

    it("throws DUPLICATE_API_KEY_NAME on rename collision", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow()).mockRejectedValueOnce(new DatabaseError("duplicate", { code: "23505" }));
      await expect(updateApiKeyForTenant(user, "key-1", { name: "Taken" })).rejects.toThrow("DUPLICATE_API_KEY_NAME");
    });
  });

  describe("revokeApiKeyForTenant", () => {
    it("throws API_KEY_NOT_FOUND when the row doesn't exist", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(revokeApiKeyForTenant(user, "missing")).rejects.toThrow("API_KEY_NOT_FOUND");
    });

    it("sets isActive false and stamps revokedAt", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow()).mockResolvedValueOnce(apiKeyRow({ isActive: false, revokedAt: "2026-01-02T00:00:00.000Z" }));
      const revoked = await revokeApiKeyForTenant(user, "key-1");
      expect(revoked.isActive).toBe(false);
      expect(revoked.revokedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(String(dbMocks.queryOne.mock.calls[1][0])).toMatch(/and "isActive" returning/);
    });

    it("is a no-op for an already revoked key: no write, original revokedAt kept", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ isActive: false, revokedAt: "2026-01-02T00:00:00.000Z" }));
      const revoked = await revokeApiKeyForTenant(user, "key-1");
      expect(revoked.revokedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    });

    it("refuses while impersonating before any lookup", async () => {
      await expect(revokeApiKeyForTenant({ ...user, isImpersonating: true }, "key-1")).rejects.toThrow("IMPERSONATION_BLOCKED:revoke_api_key");
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
    });
  });

  describe("rotateApiKeyForTenant", () => {
    it("refuses a revoked key without changing its secret", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ isActive: false }));
      await expect(rotateApiKeyForTenant(user, "key-1")).rejects.toThrow("API_KEY_REVOKED");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    });

    it("throws API_KEY_NOT_FOUND when the row doesn't exist", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(rotateApiKeyForTenant(user, "missing")).rejects.toThrow("API_KEY_NOT_FOUND");
    });

    it("blocks credential rotation while impersonating, without even looking up the key", async () => {
      const impersonatingUser = { ...user, isImpersonating: true };
      await expect(rotateApiKeyForTenant(impersonatingUser, "key-1")).rejects.toThrow("IMPERSONATION_BLOCKED:rotate_api_key");
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
    });

    it("moves the current secret into previousSecret and returns a new plaintext secret", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce(apiKeyRow({ secret: "old-secret" })) // existence lookup
        .mockResolvedValueOnce(apiKeyRow({ secret: "new-secret", previousSecret: "old-secret", previousSecretExpiresAt: "2026-01-02T00:00:00.000Z" }));

      const rotated = await rotateApiKeyForTenant(user, "key-1");

      expect(rotated.secret).not.toBe("old-secret");
      const updateCall = dbMocks.queryOne.mock.calls[1];
      expect(decryptSecretAtRest(updateCall[1][1], { purpose: "api_key.secret", tenantId: "tenant-1" })).toBe("old-secret"); // previousSecret param carries the outgoing secret, encrypted
    });
  });
});

describe("hasApiKeyPermission", () => {
  it("grants any action when the module scope is 'full'", () => {
    expect(hasApiKeyPermission({ leads: "full" }, "leads", "create")).toBe(true);
    expect(hasApiKeyPermission({ leads: "full" }, "leads", "read")).toBe(true);
  });

  it("grants only the explicitly-true action for an object scope", () => {
    expect(hasApiKeyPermission({ leads: { read: true } }, "leads", "read")).toBe(true);
    expect(hasApiKeyPermission({ leads: { read: true } }, "leads", "create")).toBe(false);
  });

  it("denies access for a module with no scope at all", () => {
    expect(hasApiKeyPermission({ leads: "full" }, "opportunities", "read")).toBe(false);
    expect(hasApiKeyPermission(undefined, "leads", "read")).toBe(false);
  });
});

describe("authenticateApiKeyRequest", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    entitlementsMocks.isFeatureEnabledForTenant.mockReset().mockResolvedValue(true);
    rateLimitMocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 59, resetSeconds: 60 });
    rateLimitMocks.clientIpFromRequest.mockReset().mockReturnValue("203.0.113.10");
  });

  const ctx = { method: "GET", path: "/api/v1/leads", rawBody: "" };

  it("refuses every key of a suspended workspace (also covers SCIM, which authenticates the same way)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ tenantStatus: "SUSPENDED" }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "WORKSPACE_SUSPENDED" });
    expect(rateLimitMocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it("reads the workspace status in the same lookup as the key", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await authenticateApiKeyRequest(request, ctx);
    expect(String(dbMocks.queryOne.mock.calls[0][0])).toContain('"tenantStatus"');
  });

  it("does not leak tenantStatus in the authenticated key", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.apiKey).not.toHaveProperty("tenantStatus");
  });

  it("throws MISSING_CREDENTIALS when no auth headers are present at all", async () => {
    const request = new Request("http://localhost/api/v1/leads");
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "MISSING_CREDENTIALS" });
  });

  it("throws MISSING_CREDENTIALS for a bearer token with no '.' separator", async () => {
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer garbage" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "MISSING_CREDENTIALS" });
  });

  it("throws API_KEY_NOT_FOUND for an unknown key id", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "API_KEY_NOT_FOUND" });
  });

  it("throws API_KEY_REVOKED for a revoked key", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ isActive: false }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "API_KEY_REVOKED" });
  });

  it("throws API_KEY_EXPIRED for a key past its expiresAt", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ expiresAt: "2020-01-01T00:00:00.000Z" }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "API_KEY_EXPIRED" });
  });

  it("throws FEATURE_DISABLED when the tenant has since disabled API access", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    entitlementsMocks.isFeatureEnabledForTenant.mockResolvedValueOnce(false);
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "FEATURE_DISABLED" });
  });

  it("throws INVALID_SECRET for a wrong bearer secret", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.wrong-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "INVALID_SECRET" });
  });

  it("authenticates successfully with the correct bearer secret and records last-used", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.mode).toBe("bearer");
    expect(result.tenantId).toBe("tenant-a");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("lastUsedAt"), expect.arrayContaining(["203.0.113.10", "key-1", "tenant-a"]));
  });

  it("still accepts the previous secret within its rotation grace window", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(
      apiKeyRow({ secret: "new-secret", previousSecret: "old-secret", previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.old-secret" } });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.mode).toBe("bearer");
  });

  it("rejects the previous secret once its grace window has expired", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(
      apiKeyRow({ secret: "new-secret", previousSecret: "old-secret", previousSecretExpiresAt: new Date(Date.now() - 60_000).toISOString() }),
    );
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.old-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "INVALID_SECRET" });
  });

  it("throws STALE_TIMESTAMP for a signed request outside the replay window", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const request = new Request("http://localhost/api/v1/leads", {
      headers: { "x-api-key-id": "key-1", "x-api-timestamp": "100", "x-api-signature": "deadbeef" },
    });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "STALE_TIMESTAMP" });
  });

  it("throws INVALID_SIGNATURE for a signed request with a wrong signature", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const timestamp = String(Math.floor(Date.now() / 1000));
    const request = new Request("http://localhost/api/v1/leads", {
      headers: { "x-api-key-id": "key-1", "x-api-timestamp": timestamp, "x-api-signature": "deadbeef" },
    });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "INVALID_SIGNATURE" });
  });

  it("authenticates successfully with a real, correctly-computed HMAC signature", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signedPayload = `${timestamp}.${ctx.method.toUpperCase()}.${ctx.path}.${ctx.rawBody}`;
    const signature = createHmac("sha256", "current-secret").update(signedPayload).digest("hex");
    const request = new Request("http://localhost/api/v1/leads", {
      headers: { "x-api-key-id": "key-1", "x-api-timestamp": timestamp, "x-api-signature": signature },
    });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.mode).toBe("signed");
  });

  it("throws IP_NOT_ALLOWED when the caller's IP isn't on the key's allowlist", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ ipAllowlist: ["198.51.100.1"] }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "IP_NOT_ALLOWED" });
  });

  it("allows the request when the caller's IP is on the key's allowlist", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow({ ipAllowlist: ["203.0.113.10"] }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    const result = await authenticateApiKeyRequest(request, ctx);
    expect(result.mode).toBe("bearer");
  });

  it("throws RATE_LIMITED once the key's per-minute limit is exceeded", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(apiKeyRow());
    rateLimitMocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 30 });
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "RATE_LIMITED" });
  });

  it("errors from authenticateApiKeyRequest are instances of ApiKeyAuthenticationError", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toBeInstanceOf(ApiKeyAuthenticationError);
  });
});


describe("delegated API scope and strict proof", () => {
  const context = { method: "POST", path: "/api/v1/leads", rawBody: '{"name":"Generated"}' };
  const request = () => new Request(`http://localhost${context.path}`, { headers: { authorization: "Bearer key-1.current-secret" } });
  beforeEach(() => {
    dbMocks.queryOne.mockReset().mockResolvedValue(apiKeyRow());
    dbMocks.execute.mockReset().mockResolvedValue(1);
    entitlementsMocks.isFeatureEnabledForTenant.mockReset().mockResolvedValue(true);
    rateLimitMocks.checkRateLimit.mockReset().mockResolvedValue({ allowed: true });
    rateLimitMocks.clientIpFromRequest.mockReset().mockReturnValue("203.0.113.10");
  });
  it.each(["zz", "00", "g"])("rejects a valid digest with suffix %s", async suffix => {
    const timestamp = String(Math.floor(Date.now()/1000));
    const signature = createHmac("sha256", "current-secret").update(`${timestamp}.${context.method}.${context.path}.${context.rawBody}`).digest("hex");
    const signed = new Request(`http://localhost${context.path}`, { headers: { "x-api-key-id": "key-1", "x-api-timestamp": timestamp, "x-api-signature": signature+suffix } });
    await expect(authenticateApiKeyRequest(signed, context)).rejects.toMatchObject({ reason: "INVALID_SIGNATURE" });
    expect(entitlementsMocks.isFeatureEnabledForTenant).not.toHaveBeenCalled(); expect(dbMocks.execute).not.toHaveBeenCalled();
  });
  it("rejects wrong proof before ordinary tenant policy reads", async () => {
    const bad = new Request(`http://localhost${context.path}`, { headers: { authorization: "Bearer key-1.wrong" } });
    await expect(authenticateApiKeyRequest(bad, context)).rejects.toMatchObject({ reason: "INVALID_SECRET" });
    expect(entitlementsMocks.isFeatureEnabledForTenant).not.toHaveBeenCalled();
  });
  it("scopes policy and handler work while preserving a foreign request store, including exceptions", async () => {
    const parent = { tenantId: "tenant-b", userId: "user-b", roleId: "role-b", requestId: "request-b", requestScoped: true };
    entitlementsMocks.isFeatureEnabledForTenant.mockImplementation(async () => {
      expect(getTenantContext()).toMatchObject({ tenantId: "tenant-a", userId: null, roleId: null, requestId: "request-b" }); return true;
    });
    await runWithTenantContext(parent, async () => {
      await authenticateApiKeyRequest(request(), context);
      expect(getTenantContext()).toBe(parent); expect(parent.tenantId).toBe("tenant-b");
      await expect(runApiKeyRequest(request(), context, async () => {
        expect(getTenantContext()).toMatchObject({ tenantId: "tenant-a", userId: null, roleId: null }); throw new Error("handler failed");
      })).rejects.toThrow("handler failed");
      expect(getTenantContext()).toBe(parent); expect(parent.userId).toBe("user-b");
    });
  });
  it("does not execute a callback for a disabled credential tenant", async () => {
    entitlementsMocks.isFeatureEnabledForTenant.mockResolvedValue(false);
    const work = vi.fn(); await expect(runApiKeyRequest(request(), context, work)).rejects.toMatchObject({ reason: "FEATURE_DISABLED" });
    expect(work).not.toHaveBeenCalled();
  });
});
