import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-3 (SEC-9): a SCIM/users:write API key must not be able to take over or create an
// administrator (email change + "Forgot password", or provisioning someone as Tenant Admin).
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
const adminMocks = vi.hoisted(() => ({ createTenantScopedUser: vi.fn(), updateTenantScopedUser: vi.fn() }));
const adminModulesMocks = vi.hoisted(() => ({
  createTeamForTenant: vi.fn(), updateTeamForTenant: vi.fn(), deleteTeamForTenant: vi.fn(),
  addTeamMemberForTenant: vi.fn(), removeTeamMemberForTenant: vi.fn(),
}));
const sessionMocks = vi.hoisted(() => ({ revokeAllSessionsForUser: vi.fn() }));

// Mapping/serialization tests; actual transaction/authority is exercised by the native fixture.
const mutation = vi.hoisted(() => {
  const tx = { query: vi.fn(async (_sql: string, args: unknown[] = []) => ({ rows: _sql.includes('from "TeamMember"') ? [] : [{ id: args[0], permissions: String(args[0]).includes("admin") ? { modules: { admin: "full" } } : {} }] })) };
  return { unit: { tx, afterCommit: [] } };
});
vi.mock("@/lib/server/scim-mutation", () => ({
  ScimMutationDeniedError: class extends Error {},
  withScimMutation: async (_ctx: unknown, work: (unit: typeof mutation.unit) => Promise<unknown>) => work(mutation.unit),
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => "audit-id") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/admin", () => adminMocks);
vi.mock("@/lib/server/admin-modules", () => adminModulesMocks);
vi.mock("@/lib/server/sessions", () => sessionMocks);

import { createScimUser, patchScimUser, replaceScimUser, createScimGroup, setDefaultScimRoleId } from "@/lib/server/scim";

const ctx = { tenantId: "tenant-a", actorId: "apikey-1", writeActor: { id: "admin-1", tenantId: "tenant-a", apiKeyId: "apikey-1", changeSource: { kind: "SCIM" as const, id: "apikey-1" } } };
const ADMIN = { modules: { admin: "full" }, recordAccess: "ALL" };
const REP = { modules: { admin: "none" }, recordAccess: "OWN" };
const userRow = (overrides: Record<string, unknown> = {}) => ({
  id: "user-1", email: "rep@example.com", name: "Rep", status: "ACTIVE", externalId: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", roleName: "Rep", ...overrides,
});

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  adminMocks.createTenantScopedUser.mockReset();
  adminMocks.updateTenantScopedUser.mockReset().mockResolvedValue(1);
  adminModulesMocks.createTeamForTenant.mockReset();
  adminModulesMocks.addTeamMemberForTenant.mockReset().mockResolvedValue(1);
  sessionMocks.revokeAllSessionsForUser.mockReset().mockResolvedValue(1);
});

describe("provisioning", () => {
  it("refuses to create a user with an administrator role named in `roles`", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "role-admin", permissions: ADMIN });
    await expect(createScimUser(ctx, { userName: "x@example.com", roles: [{ value: "Tenant Admin" }] })).rejects.toMatchObject({ status: 403, scimType: "mutability" });
    expect(adminMocks.createTenantScopedUser).not.toHaveBeenCalled();
  });

  it("refuses when the workspace's default SCIM role is an administrator role", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ defaultScimRoleId: "role-admin", defaultRolePermissions: ADMIN });
    await expect(createScimUser(ctx, { userName: "x@example.com" })).rejects.toMatchObject({ status: 403 });
    expect(adminMocks.createTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("changing an existing user", () => {
  it("refuses to change an administrator's email", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN });
    await expect(patchScimUser(ctx, "admin-1", [{ op: "replace", path: "userName", value: "attacker@evil.example" }])).rejects.toMatchObject({ status: 403 });
    expect(dbMocks.execute).not.toHaveBeenCalledWith(expect.stringContaining("email ="), expect.anything());
  });

  it("accepts the same email for an administrator (IdPs resend it)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN })
      .mockResolvedValueOnce(userRow({ id: "admin-1", email: "boss@example.com" }));
    await expect(patchScimUser(ctx, "admin-1", [{ op: "replace", path: "userName", value: "Boss@Example.com" }])).resolves.toBeTruthy();
    expect(sessionMocks.revokeAllSessionsForUser).not.toHaveBeenCalled();
  });

  it("changing a non-admin's email ends their sessions, reset links and remembered devices", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "user-1", status: "ACTIVE", email: "old@example.com", roleId: "role-rep", rolePermissions: REP })
      .mockResolvedValueOnce(userRow({ email: "new@example.com" }));
    await patchScimUser(ctx, "user-1", [{ op: "replace", path: "userName", value: "new@example.com" }]);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("email ="), expect.arrayContaining(["new@example.com", "tenant-a", "user-1"]), mutation.unit.tx);
    expect(sessionMocks.revokeAllSessionsForUser).toHaveBeenCalledWith("user-1", "SCIM_EMAIL_CHANGED", mutation.unit.tx, "tenant-a");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"PasswordResetToken"'), ["user-1", "tenant-a"], mutation.unit.tx);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('delete from "TrustedDevice"'), ["user-1", "tenant-a"], mutation.unit.tx);
  });

  it("ignores a role sent for an administrator on PUT (their role stays)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "role-rep", permissions: REP }) // roles[0] lookup
      .mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN })
      .mockResolvedValueOnce(userRow({ id: "admin-1" }));
    await replaceScimUser(ctx, "admin-1", { userName: "boss@example.com", displayName: "Boss", roles: [{ value: "Rep" }] });
    expect(adminMocks.updateTenantScopedUser).toHaveBeenCalledTimes(1);
    expect(adminMocks.updateTenantScopedUser.mock.calls[0][2].roleId).toBeUndefined();
  });

  it("refuses to give a non-admin an administrator role on PUT", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "role-admin", permissions: ADMIN });
    await expect(replaceScimUser(ctx, "user-1", { userName: "rep@example.com", roles: [{ value: "Tenant Admin" }] })).rejects.toMatchObject({ status: 403 });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("group default roles", () => {
  const team = { id: "team-1", name: "Sales", externalId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

  it("never applies an administrator default role", async () => {
    adminModulesMocks.createTeamForTenant.mockResolvedValueOnce({ id: "team-1" });
    dbMocks.queryOne
      .mockResolvedValueOnce({ defaultRoleId: "role-admin", defaultSalesGroupId: null, defaultRolePermissions: ADMIN, memberRolePermissions: REP })
      .mockResolvedValueOnce(team);
    await createScimGroup(ctx, { displayName: "Sales", members: [{ value: "user-1" }] });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });

  it("never changes an administrator's role through a group", async () => {
    adminModulesMocks.createTeamForTenant.mockResolvedValueOnce({ id: "team-1" });
    dbMocks.queryOne
      .mockResolvedValueOnce({ defaultRoleId: "role-rep", defaultSalesGroupId: null, defaultRolePermissions: REP, memberRolePermissions: ADMIN })
      .mockResolvedValueOnce(team);
    await createScimGroup(ctx, { displayName: "Sales", members: [{ value: "admin-1" }] });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("setDefaultScimRoleId", () => {
  it("refuses an administrator role", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ permissions: ADMIN });
    await expect(setDefaultScimRoleId("tenant-a", "role-admin")).rejects.toThrow("SCIM_DEFAULT_ROLE_IS_ADMIN");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a role from another workspace", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(setDefaultScimRoleId("tenant-a", "role-elsewhere")).rejects.toThrow("SCIM_DEFAULT_ROLE_NOT_FOUND");
  });

  it("clearing it needs no lookup", async () => {
    await setDefaultScimRoleId("tenant-a", null);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"defaultScimRoleId"'), expect.arrayContaining([null, "tenant-a"]));
  });
});
