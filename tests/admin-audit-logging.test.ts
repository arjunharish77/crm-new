import { beforeEach, describe, expect, it, vi } from "vitest";

const pgAdminMocks = vi.hoisted(() => ({
  createTenantRole: vi.fn(),
  updateTenantRole: vi.fn(),
  deleteTenantRole: vi.fn(),
  getTenantRoleById: vi.fn(),
  createPermissionTemplateForTenant: vi.fn(),
  updatePermissionTemplateForTenant: vi.fn(),
  deletePermissionTemplateForTenant: vi.fn(),
  getPermissionTemplateById: vi.fn(),
  updateTenantScopedUser: vi.fn(),
  getTenantScopedUserPermissionSummary: vi.fn(),
  impersonateTenantUser: vi.fn(),
  changeTenantStatus: vi.fn(),
}));

const crmMocks = vi.hoisted(() => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));

// impersonateTenantUser now creates a real UserSession row (see sessions.ts) as part of
// closing the "impersonation gets the same 7-day expiry as a normal login" gap -- this file's
// tests care about the audit-log side effect, not session internals, so a minimal always-empty
// mock is enough to let createUserSession run without touching a real database.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn().mockResolvedValue([]);
  const queryOne = vi.fn().mockResolvedValue(null);
  const execute = vi.fn().mockResolvedValue(undefined);
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});

const RELEASE_NOTHING = {
  suspendedDays: 0, longSuspension: false, cancelledMessageCount: 0, resumedCampaignIds: [] as string[],
  keptPausedCampaignIds: [] as string[], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0, cancelledBacklogEventCount: 0,
};
const suspensionMocks = vi.hoisted(() => ({
  pauseCampaignsForSuspension: vi.fn(async (): Promise<string[]> => []),
  releaseWorkspaceAfterSuspension: vi.fn(),
}));

// B21: platform admin actions run in one owner transaction with a platform audit row and the
// workspace's own (now correctly attributed) copy.
const platformAuditMocks = vi.hoisted(() => {
  const tx = { query: vi.fn() };
  return {
    tx,
    withPlatformAdminTransaction: vi.fn(async (_actor: unknown, _scope: unknown, work: (client: unknown) => unknown) => work(tx)),
    writePlatformAuditRow: vi.fn().mockResolvedValue("platform-audit-1"),
    writePlatformTenantCopy: vi.fn().mockResolvedValue("audit-1"),
  };
});
vi.mock("@/lib/server/platform-audit", () => platformAuditMocks);
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => pgAdminMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: crmMocks.createAuditLog }));
vi.mock("@/lib/server/tenant-suspension", () => suspensionMocks);

import {
  createPermissionTemplateForTenant,
  createTenantRole,
  deletePermissionTemplateForTenant,
  deleteTenantRole,
  impersonateTenantUser,
  setTenantStatusForPlatformAdmin,
  updatePermissionTemplateForTenant,
  updateTenantRole,
  updateTenantScopedUser,
} from "@/lib/server/admin";

import { auditFieldChanges, auditHref } from "@/lib/display/audit";

const actor = { id: "admin-1", tenantId: "tenant-a" };

describe("admin.ts audit logging", () => {
  beforeEach(() => {
    Object.values(pgAdminMocks).forEach((mock) => mock.mockReset());
    crmMocks.createAuditLog.mockClear();
    dbMocks.executeAsSystem.mockClear();
    platformAuditMocks.writePlatformAuditRow.mockClear();
    platformAuditMocks.writePlatformTenantCopy.mockClear();
    platformAuditMocks.withPlatformAdminTransaction.mockClear();
  });

  it("audit-logs a role creation when an actor is provided", async () => {
    pgAdminMocks.createTenantRole.mockResolvedValueOnce({ id: "role-1", name: "Sales Rep" });

    await createTenantRole("tenant-a", { name: "Sales Rep", permissions: { modules: {}, recordAccess: "OWN" } }, actor);

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(actor, "CREATE", "ROLE", "role-1", null, { id: "role-1", name: "Sales Rep" }, null);
  });

  it("does not audit-log a role creation when no actor is provided", async () => {
    pgAdminMocks.createTenantRole.mockResolvedValueOnce({ id: "role-1" });

    await createTenantRole("tenant-a", { name: "Sales Rep", permissions: { modules: {}, recordAccess: "OWN" } });

    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("audit-logs a role update with before/after state", async () => {
    pgAdminMocks.getTenantRoleById.mockResolvedValueOnce({ id: "role-1", name: "Old Name" });
    pgAdminMocks.updateTenantRole.mockResolvedValueOnce({ id: "role-1", name: "New Name" });

    await updateTenantRole("tenant-a", "role-1", { name: "New Name", permissions: { modules: {}, recordAccess: "OWN" } }, actor);

    expect(pgAdminMocks.getTenantRoleById).toHaveBeenCalledWith("tenant-a", "role-1");
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
      actor,
      "UPDATE",
      "ROLE",
      "role-1",
      { id: "role-1", name: "Old Name" },
      { id: "role-1", name: "New Name" },
      null,
    );
  });

  it("audit-logs a role deletion with the deleted role's prior state", async () => {
    pgAdminMocks.getTenantRoleById.mockResolvedValueOnce({ id: "role-1", name: "Doomed Role" });

    await deleteTenantRole("tenant-a", "role-1", actor);

    expect(pgAdminMocks.deleteTenantRole).toHaveBeenCalledWith("tenant-a", "role-1");
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(actor, "DELETE", "ROLE", "role-1", { id: "role-1", name: "Doomed Role" }, null, null);
  });

  it("audit-logs a user's role/permission-template change but not unrelated field changes", async () => {
    pgAdminMocks.getTenantScopedUserPermissionSummary.mockResolvedValueOnce({ id: "user-1", roleId: "role-old", permissionTemplateId: null });
    pgAdminMocks.updateTenantScopedUser.mockResolvedValueOnce({ id: "user-1", roleId: "role-new", permissionTemplateId: null });

    await updateTenantScopedUser("tenant-a", "user-1", { roleId: "role-new" }, actor);

    expect(crmMocks.createAuditLog).toHaveBeenCalledTimes(1);
    const [, action, entityType, entityId, , , diff] = crmMocks.createAuditLog.mock.calls[0];
    expect(action).toBe("UPDATE");
    expect(entityType).toBe("USER_PERMISSIONS");
    expect(entityId).toBe("user-1");
    expect(diff).toMatchObject({ roleId: { before: "role-old", after: "role-new" } });
    expect(dbMocks.executeAsSystem).toHaveBeenCalledWith(expect.stringContaining('update "UserSession"'), expect.arrayContaining(["user-1", "PERMISSIONS_CHANGED"]));
  });

  it("does not audit-log a user update that touches no permission fields", async () => {
    pgAdminMocks.updateTenantScopedUser.mockResolvedValueOnce({ id: "user-1", name: "Renamed" });

    await updateTenantScopedUser("tenant-a", "user-1", { name: "Renamed" }, actor);

    expect(pgAdminMocks.getTenantScopedUserPermissionSummary).not.toHaveBeenCalled();
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("keeps sessions active when a supplied role is unchanged", async () => {
    pgAdminMocks.getTenantScopedUserPermissionSummary.mockResolvedValueOnce({ id: "user-1", roleId: "role-1", permissionTemplateId: null });
    pgAdminMocks.updateTenantScopedUser.mockResolvedValueOnce({ id: "user-1", roleId: "role-1", permissionTemplateId: null, phone: "+91 98765 43210" });

    await updateTenantScopedUser("tenant-a", "user-1", { roleId: "role-1", phone: "+91 98765 43210" }, actor);

    expect(dbMocks.executeAsSystem).not.toHaveBeenCalled();
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("audit-logs impersonation attributed to the impersonated tenant, not the platform admin's own", async () => {
    pgAdminMocks.impersonateTenantUser.mockResolvedValueOnce({
      user: { id: "rep-1", email: "rep@example.com", name: "Rep One", tenantId: "tenant-b", roleId: "role-1" },
      platformAdminUserId: "platform-admin-1",
    });

    await impersonateTenantUser("platform-admin-1", "tenant-b", "rep-1", "Investigating support ticket #42");

    expect(platformAuditMocks.withPlatformAdminTransaction).toHaveBeenCalledWith({ id: "platform-admin-1" }, { tenantId: "tenant-b" }, expect.any(Function));
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({
      actor: { kind: "PLATFORM_ADMIN", userId: "platform-admin-1" }, action: "IMPERSONATION_STARTED",
      target: { type: "USER", id: "rep-1", tenantId: "tenant-b" }, reason: "Investigating support ticket #42",
    }));
    expect(platformAuditMocks.writePlatformTenantCopy).toHaveBeenCalledWith(platformAuditMocks.tx, "platform-admin-1", "tenant-b", {
      action: "IMPERSONATE", entityType: "USER", entityId: "rep-1",
      diff: { platformAdminUserId: "platform-admin-1", reason: "Investigating support ticket #42", sessionId: expect.any(String) },
      extraMetadata: { platformAuditId: "platform-audit-1" },
    });
    // The session row is written on the same transaction client.
    expect(dbMocks.executeAsSystem).toHaveBeenCalledWith(expect.stringContaining('insert into "UserSession"'), expect.any(Array), platformAuditMocks.tx);
  });

  // Audit Jan 2027, AUTH-03: leaving the visit goes back to the session it was started from, so the
  // support session's token names that session. It is signed, and never a platform admin's token.
  it("keeps the admin's own session id in the support session's token, and the request's address on what is written", async () => {
    pgAdminMocks.impersonateTenantUser.mockResolvedValueOnce({
      user: { id: "rep-1", email: "rep@example.com", name: "Rep One", tenantId: "tenant-b", roleId: "role-1" },
      platformAdminUserId: "platform-admin-1",
    });

    const started = await impersonateTenantUser("platform-admin-1", "tenant-b", "rep-1", "Support ticket #42", { sessionId: "admin-session-1", ipAddress: "203.0.113.9", userAgent: "Test browser" });

    const claims = JSON.parse(Buffer.from(started.token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ sub: "rep-1", isPlatformAdmin: false, platformAdminId: null, isImpersonating: true, impersonatedBy: "platform-admin-1", impersonatorSid: "admin-session-1" });
    const insert = dbMocks.executeAsSystem.mock.calls.find(([sql]) => String(sql).includes('insert into "UserSession"'))!;
    expect(insert[1]).toEqual(expect.arrayContaining(["203.0.113.9", "Test browser"]));
    expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({ action: "IMPERSONATION_STARTED", sourceIp: "203.0.113.9" }));
  });

  it("starts a support session with no way back when the admin's own session is not known", async () => {
    pgAdminMocks.impersonateTenantUser.mockResolvedValueOnce({
      user: { id: "rep-1", email: "rep@example.com", name: "Rep One", tenantId: "tenant-b", roleId: "role-1" },
      platformAdminUserId: "platform-admin-1",
    });
    const started = await impersonateTenantUser("platform-admin-1", "tenant-b", "rep-1", "Support ticket #42");
    expect(JSON.parse(Buffer.from(started.token.split(".")[1], "base64url").toString()).impersonatorSid ?? null).toBeNull();
  });

  it("requires a non-empty reason to start impersonation", async () => {
    await expect(impersonateTenantUser("platform-admin-1", "tenant-b", "rep-1", "   ")).rejects.toThrow("IMPERSONATION_REASON_REQUIRED");
    expect(pgAdminMocks.impersonateTenantUser).not.toHaveBeenCalled();
  });

  describe("suspend and reactivate", () => {
    beforeEach(() => {
      Object.values(suspensionMocks).forEach((mock) => mock.mockReset());
      suspensionMocks.pauseCampaignsForSuspension.mockResolvedValue([]);
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValue(RELEASE_NOTHING);
      dbMocks.queryOne.mockReset();
      // The status read under lock inside the transaction.
      dbMocks.queryOne.mockResolvedValue({ status: "ACTIVE", suspendedAt: null });
    });

    it("pauses the workspace's running and scheduled campaigns when it is suspended, and records which", async () => {
      suspensionMocks.pauseCampaignsForSuspension.mockResolvedValueOnce(["campaign-1", "campaign-2"]);
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "SUSPENDED", { reason: "Non-payment" });
      expect(suspensionMocks.pauseCampaignsForSuspension).toHaveBeenCalledWith("tenant-a", platformAuditMocks.tx);
      expect(pgAdminMocks.changeTenantStatus).toHaveBeenCalledWith("tenant-a", "SUSPENDED", platformAuditMocks.tx);
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).not.toHaveBeenCalled();
      expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({
        action: "TENANT_SUSPENDED", reason: "Non-payment", before: { status: "ACTIVE" }, after: { status: "SUSPENDED" },
        metadata: expect.objectContaining({ pausedCampaignCount: 2 }),
      }));
      expect(platformAuditMocks.writePlatformTenantCopy).toHaveBeenCalledWith(platformAuditMocks.tx, "platform-1", "tenant-a", expect.objectContaining({
        action: "TENANT_SUSPENDED", entityType: "TENANT", entityId: "tenant-a", after: { status: "SUSPENDED" },
        diff: expect.objectContaining({ pausedCampaignIds: ["campaign-1", "campaign-2"], platformAdminUserId: "platform-1" }),
        extraMetadata: { platformAuditId: "platform-audit-1" },
      }));
    });

    it("a refused audit leaves nothing half-done: the whole transaction fails", async () => {
      platformAuditMocks.writePlatformAuditRow.mockRejectedValueOnce(new Error("FORBIDDEN"));
      await expect(setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "SUSPENDED", { reason: "Non-payment" })).rejects.toThrow("FORBIDDEN");
      expect(platformAuditMocks.writePlatformTenantCopy).not.toHaveBeenCalled();
    });

    it("reactivating a suspended workspace releases its queue first, with the suspension start, then turns it on", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "SUSPENDED", suspendedAt: "2026-12-01T00:00:00.000Z" });
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValueOnce({ ...RELEASE_NOTHING, suspendedDays: 2, cancelledMessageCount: 3, resumedCampaignIds: ["campaign-1"] });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).toHaveBeenCalledWith("tenant-a", { suspendedAt: "2026-12-01T00:00:00.000Z" });
      expect(suspensionMocks.releaseWorkspaceAfterSuspension.mock.invocationCallOrder[0])
        .toBeLessThan(pgAdminMocks.changeTenantStatus.mock.invocationCallOrder[0]);
      expect(suspensionMocks.pauseCampaignsForSuspension).not.toHaveBeenCalled();
      expect(platformAuditMocks.writePlatformTenantCopy).toHaveBeenCalledWith(platformAuditMocks.tx, "platform-1", "tenant-a", expect.objectContaining({
        action: "TENANT_REACTIVATED", after: { status: "ACTIVE" },
        diff: expect.objectContaining({ cancelledMessageCount: 3, resumedCampaignIds: ["campaign-1"], longSuspension: false }),
      }));
      expect(platformAuditMocks.writePlatformAuditRow).toHaveBeenCalledWith(platformAuditMocks.tx, expect.objectContaining({
        action: "TENANT_REACTIVATED", metadata: expect.objectContaining({ cancelledMessageCount: 3, resumedCampaignCount: 1 }),
      }));
    });

    it("after a suspension of more than 7 days, each campaign kept paused gets its own audit entry saying why", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "SUSPENDED", suspendedAt: "2026-11-01T00:00:00.000Z" });
      suspensionMocks.releaseWorkspaceAfterSuspension.mockResolvedValueOnce({
        ...RELEASE_NOTHING, suspendedDays: 12, longSuspension: true, keptPausedCampaignIds: ["campaign-7"], cancelledAutomationStepCount: 4, cancelledWebhookCount: 1,
      });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(platformAuditMocks.writePlatformTenantCopy).toHaveBeenCalledWith(platformAuditMocks.tx, "platform-1", "tenant-a", {
        action: "UPDATE", entityType: "MARKETING_CAMPAIGN", entityId: "campaign-7",
        diff: { reason: "Kept paused: the workspace was suspended for 12 days (more than 7). An admin resumes it.", suspendedDays: 12 },
        extraMetadata: { platformAuditId: "platform-audit-1" },
      });
      expect(platformAuditMocks.writePlatformTenantCopy).toHaveBeenCalledWith(platformAuditMocks.tx, "platform-1", "tenant-a", expect.objectContaining({
        action: "TENANT_REACTIVATED", after: { status: "ACTIVE" },
        diff: expect.objectContaining({ longSuspension: true, keptPausedCampaignIds: ["campaign-7"], cancelledAutomationStepCount: 4, cancelledWebhookCount: 1 }),
      }));
    });

    it("setting an already active workspace active releases nothing", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ status: "ACTIVE", suspendedAt: null });
      await setTenantStatusForPlatformAdmin({ id: "platform-1" }, "tenant-a", "ACTIVE");
      expect(suspensionMocks.releaseWorkspaceAfterSuspension).not.toHaveBeenCalled();
      expect(pgAdminMocks.changeTenantStatus).toHaveBeenCalledWith("tenant-a", "ACTIVE", platformAuditMocks.tx);
    });
  });
});

describe("permission templates in the audit log (28 Dec 2026)", () => {
  const before = { id: "t1", name: "Callers", permissions: { fieldPermissions: {} } };
  const after = { id: "t1", name: "Callers", permissions: { fieldPermissions: { lead: { phone: "hidden" } } } };
  beforeEach(() => {
    Object.values(pgAdminMocks).forEach((mock) => mock.mockReset());
    crmMocks.createAuditLog.mockClear();
  });

  it("notes a new template, a change with what it was before, and a deletion", async () => {
    pgAdminMocks.createPermissionTemplateForTenant.mockResolvedValue(before);
    await createPermissionTemplateForTenant("tenant-a", before as any, actor);
    expect(crmMocks.createAuditLog).toHaveBeenLastCalledWith(actor, "CREATE", "PERMISSION_TEMPLATE", "t1", null, before, null);

    pgAdminMocks.getPermissionTemplateById.mockResolvedValue(before);
    pgAdminMocks.updatePermissionTemplateForTenant.mockResolvedValue(after);
    await updatePermissionTemplateForTenant("tenant-a", "t1", after as any, actor, { approvedBy: "admin-2" });
    expect(crmMocks.createAuditLog).toHaveBeenLastCalledWith(actor, "UPDATE", "PERMISSION_TEMPLATE", "t1", before, after, { approvedBy: "admin-2" });

    pgAdminMocks.getPermissionTemplateById.mockResolvedValue(after);
    await deletePermissionTemplateForTenant("tenant-a", "t1", actor);
    expect(crmMocks.createAuditLog).toHaveBeenLastCalledWith(actor, "DELETE", "PERMISSION_TEMPLATE", "t1", after, null, null);
  });

  it("notes nothing when the template isn't there, or its deletion is refused", async () => {
    pgAdminMocks.getPermissionTemplateById.mockResolvedValue(null);
    pgAdminMocks.updatePermissionTemplateForTenant.mockResolvedValue(null);
    await updatePermissionTemplateForTenant("tenant-a", "gone", after as any, actor);
    pgAdminMocks.getPermissionTemplateById.mockResolvedValue(after);
    pgAdminMocks.deletePermissionTemplateForTenant.mockRejectedValue(new Error("in use"));
    await expect(deletePermissionTemplateForTenant("tenant-a", "t1", actor)).rejects.toThrow("in use");
    expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("says in words which field changed, with a link for admins", () => {
    expect(auditFieldChanges({ before, after }).map((row) => [row.label, row.before, row.after])).toEqual([["Permissions › Field permissions › Lead", "—", "Phone: hidden"]]);
    const row = { action: "UPDATE", entityType: "PERMISSION_TEMPLATE", entityId: "t1" };
    expect(auditHref(row, { isAdmin: true })).toBe("/dashboard/settings/access/roles?tab=templates");
    expect(auditHref(row, { isAdmin: false })).toBeNull();
  });
});
