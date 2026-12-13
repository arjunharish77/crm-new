import { beforeEach, describe, expect, it, vi } from "vitest";

// B21: a platform admin saving a workspace's sign-in networks used to answer 500 after the save
// (the workspace audit copy refused a platform admin with no workspace). Now the save, the platform
// audit row and the attributed workspace copy commit together, or not at all.
const mocks = vi.hoisted(() => {
  const tx = { query: vi.fn(async () => ({ rowCount: 1, rows: [{ id: "tenant-a" }] })) };
  return {
    tx,
    requirePlatformAdmin: vi.fn(),
    withPlatformAdminTransaction: vi.fn(async (_actor: unknown, _scope: unknown, work: (client: unknown) => unknown) => work(tx)),
    writePlatformAuditRow: vi.fn(),
    writePlatformTenantCopy: vi.fn(),
    saveWorkspaceNetworkPolicy: vi.fn(),
    forgetWorkspaceNetworkPolicy: vi.fn(),
  };
});
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-audit", () => ({
  withPlatformAdminTransaction: mocks.withPlatformAdminTransaction, writePlatformAuditRow: mocks.writePlatformAuditRow, writePlatformTenantCopy: mocks.writePlatformTenantCopy,
}));
vi.mock("@/lib/server/workspace-networks", async (original) => ({
  ...(await original<object>()), saveWorkspaceNetworkPolicy: mocks.saveWorkspaceNetworkPolicy, forgetWorkspaceNetworkPolicy: mocks.forgetWorkspaceNetworkPolicy,
}));

const put = async (body: unknown) => {
  const { PUT } = await import("@/app/api/platform-admin/security/policy/[tenantId]/networks/route");
  return PUT(new Request("http://localhost/api/platform-admin/security/policy/tenant-a/networks", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ tenantId: "tenant-a" }) });
};

describe("PUT /api/platform-admin/security/policy/[tenantId]/networks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAdmin.mockResolvedValue({ id: "platform-1", tenantId: null, isPlatformAdmin: true });
    mocks.writePlatformAuditRow.mockResolvedValue("platform-audit-1");
    mocks.writePlatformTenantCopy.mockResolvedValue("audit-1");
    mocks.saveWorkspaceNetworkPolicy.mockResolvedValue({
      before: { id: "policy-1", enforceIpRestrictions: false, allowedIpRanges: [], blockedIpRanges: [], ipRestrictionsApplyToPartners: true },
      after: { id: "policy-1", enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24"], blockedIpRanges: [], ipRestrictionsApplyToPartners: true },
    });
  });

  it("saves, writes the platform row and the linked workspace copy on one transaction", async () => {
    const response = await put({ enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24"] });
    expect(response.status).toBe(200);
    expect(mocks.withPlatformAdminTransaction).toHaveBeenCalledWith(expect.objectContaining({ id: "platform-1" }), { tenantId: "tenant-a" }, expect.any(Function));
    expect(mocks.saveWorkspaceNetworkPolicy).toHaveBeenCalledWith("tenant-a", expect.objectContaining({ enforceIpRestrictions: true }), mocks.tx);
    expect(mocks.writePlatformAuditRow).toHaveBeenCalledWith(mocks.tx, expect.objectContaining({
      action: "SIGN_IN_NETWORKS_CHANGED", actor: { kind: "PLATFORM_ADMIN", userId: "platform-1" }, target: { type: "TENANT_SECURITY_POLICY", id: "policy-1", tenantId: "tenant-a" },
    }));
    expect(mocks.writePlatformTenantCopy).toHaveBeenCalledWith(mocks.tx, "platform-1", "tenant-a", expect.objectContaining({
      action: "SECURITY_POLICY_NETWORKS_UPDATED", diff: { by: "platform_admin" }, extraMetadata: { platformAuditId: "platform-audit-1" },
    }));
    expect(mocks.forgetWorkspaceNetworkPolicy).toHaveBeenCalledWith("tenant-a");
  });

  it("answers 500 when the audit fails, and the transaction (with the save) is abandoned", async () => {
    mocks.writePlatformAuditRow.mockRejectedValueOnce(new Error("injected audit failure"));
    const response = await put({ enforceIpRestrictions: false, allowedIpRanges: [] });
    expect(response.status).toBe(500);
    expect(mocks.writePlatformTenantCopy).not.toHaveBeenCalled();
    expect(mocks.forgetWorkspaceNetworkPolicy).not.toHaveBeenCalled();
  });

  it("refuses a revoked platform admin with 403", async () => {
    mocks.withPlatformAdminTransaction.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await put({ enforceIpRestrictions: false })).status).toBe(403);
  });
});
