import { beforeEach, describe, expect, it, vi } from "vitest";

// B21: GET /api/platform-admin/audit -- active platform admins only, validated filters, no export.
const mocks = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn(), requireSavedPlatformAdmin: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/platform-audit-read", async (original) => ({ ...(await original<object>()), listPlatformAuditRows: mocks.list }));

const get = async (query = "") => {
  const { GET } = await import("@/app/api/platform-admin/audit/route");
  return GET(new Request(`http://localhost/api/platform-admin/audit${query}`));
};

describe("GET /api/platform-admin/audit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAdmin.mockResolvedValue({ id: "admin-1", isPlatformAdmin: true });
    mocks.requireSavedPlatformAdmin.mockResolvedValue({ id: "admin-1" });
    mocks.list.mockResolvedValue({ data: [{ id: "row-1", action: "TENANT_SUSPENDED" }], nextCursor: null });
  });

  it("returns one filtered page for a saved active platform admin", async () => {
    const response = await get("?action=tenant_suspended&targetTenantId=t-1&limit=10");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [{ id: "row-1", action: "TENANT_SUSPENDED" }], nextCursor: null });
    expect(mocks.requireSavedPlatformAdmin).toHaveBeenCalledWith({ id: "admin-1", isPlatformAdmin: true });
    expect(mocks.list).toHaveBeenCalledWith({ action: "TENANT_SUSPENDED", targetTenantId: "t-1", limit: 10 });
  });

  it("refuses workspace users, revoked admins and signed-out callers before reading", async () => {
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await get()).status).toBe(403);
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await get()).status).toBe(403);
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await get()).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("answers 400 for an invalid filter instead of running an unbounded query", async () => {
    for (const query of ["?limit=500", "?outcome=MAYBE", "?cursor=bad", "?from=never"]) expect((await get(query)).status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
