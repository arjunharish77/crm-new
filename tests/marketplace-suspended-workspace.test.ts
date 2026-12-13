import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ tenantStatus: "SUSPENDED" as string }));

vi.mock("@/lib/db/query", () => {
  const rows = (sql: string) => {
    if (sql.includes('from "MarketplaceApp" where id = $1 limit 1')) return [{ id: "app-1", isActive: true, rateLimitPerMinute: 600 }];
    if (sql.includes('from "TenantAppSecret" where "appId" = $1')) return [{ tenantId: "t1", secret: "s3cret", previousSecret: null, previousSecretExpiresAt: null, tenantStatus: db.tenantStatus }];
    if (sql.includes('from "TenantAppInstall"') && sql.includes('"recordAccess"')) return [{ id: "inst-1", recordAccess: "ALL", ownerUserId: null, fieldPermissions: null }];
    return [];
  };
  const one = async (sql: string) => rows(sql)[0] ?? null;
  const many = async (sql: string) => rows(sql);
  return { query: vi.fn(many), queryAsSystem: vi.fn(many), queryOne: vi.fn(one), queryOneAsSystem: vi.fn(one), execute: vi.fn(async () => ({ rowCount: 1 })), jsonbParam: (v: unknown) => JSON.stringify(v ?? null) };
});
vi.mock("@/lib/server/secret-encryption", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/secret-encryption")>()),
  decryptSecretAtRestOrNull: (value: string | null | undefined) => value ?? null,
}));

const request = () => new Request("http://localhost/api/v1/apps/leads", { headers: { authorization: "Bearer app-1.s3cret" } });

describe("marketplace app credentials and workspace suspension", () => {
  it("refuses a suspended workspace's app with 403", async () => {
    const { authenticateMarketplaceAppRequest } = await import("@/lib/server/marketplace-inbound");
    await expect(authenticateMarketplaceAppRequest(request())).rejects.toMatchObject({ reason: "WORKSPACE_SUSPENDED" });
    const { marketplaceAppAuthErrorResponse } = await import("@/lib/server/http");
    expect(marketplaceAppAuthErrorResponse("WORKSPACE_SUSPENDED").status).toBe(403);
  });
  it("accepts an active workspace", async () => {
    db.tenantStatus = "ACTIVE";
    const { authenticateMarketplaceAppRequest } = await import("@/lib/server/marketplace-inbound");
    await expect(authenticateMarketplaceAppRequest(request())).resolves.toMatchObject({ tenantId: "t1" });
  });
});
