import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-2 (SEC-1 / ADM-1): "All records" is about which records someone sees. Only the
// Admin & Settings module at "full" makes a role a workspace admin.
const db = vi.hoisted(() => {
  const state: { role: any } = { role: null };
  const queryOneAsSystem = vi.fn(async (sql: string) => {
    if (sql.includes('from "User" where id')) {
      return { id: "user-1", email: "a@example.invalid", name: "A", tenantId: "tenant-1", roleId: "role-1", mfaEnabled: false, status: "ACTIVE", deletedAt: null };
    }
    if (sql.includes('from "Role" where id')) return state.role;
    if (sql.includes('from "Tenant" where id')) return { status: "ACTIVE", environment: "PRODUCTION", name: "Tenant" };
    return null;
  });
  return {
    state,
    queryOneAsSystem,
    queryAsSystem: vi.fn(async () => []),
    executeAsSystem: vi.fn(),
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(),
  };
});
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/usage-limits", () => ({ assertSeatAvailable: vi.fn(), lockTenantSeats: vi.fn() }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ seedDefaultLeadStatuses: vi.fn() }));

import { isTenantAdminPermissions, TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";

describe("isTenantAdminPermissions", () => {
  it("All records alone is not admin", () => {
    expect(isTenantAdminPermissions({ recordAccess: "ALL" })).toBe(false);
    expect(isTenantAdminPermissions({ recordAccess: "ALL", modules: { admin: "write" } })).toBe(false);
  });
  it("Admin & Settings at Full is admin, whatever the record access", () => {
    expect(isTenantAdminPermissions({ recordAccess: "OWN", modules: { admin: "full" } })).toBe(true);
    expect(isTenantAdminPermissions({ recordAccess: "ALL", modules: { admin: "full" } })).toBe(true);
  });
  it("a partner role is never admin", () => {
    expect(isTenantAdminPermissions({ isPartnerRole: true, modules: { admin: "full" } })).toBe(false);
  });
  it("missing or malformed permissions are not admin", () => {
    expect(isTenantAdminPermissions(null)).toBe(false);
    expect(isTenantAdminPermissions("full")).toBe(false);
    expect(isTenantAdminPermissions({ modules: "full" })).toBe(false);
  });
});

describe("getCurrentUserById", () => {
  beforeEach(() => { db.state.role = null; });

  it("a role with All records but no admin module is not a tenant admin", async () => {
    db.state.role = { id: "role-1", name: "Head of admissions", permissionTemplateId: null, permissions: { recordAccess: "ALL", modules: { admin: "none" } } };
    const user = await getCurrentUserById("user-1");
    expect(user?.isTenantAdmin).toBe(false);
  });

  it("a role with Admin & Settings at Full is a tenant admin", async () => {
    db.state.role = { id: "role-1", name: "Tenant Admin", permissionTemplateId: null, permissions: { recordAccess: "ALL", modules: { admin: "full" } } };
    const user = await getCurrentUserById("user-1");
    expect(user?.isTenantAdmin).toBe(true);
  });
});

describe("SQL copies of the admin rule", () => {
  const files = [
    "src/lib/server/module-emergency.ts",
    "src/lib/server/module-entitlements.ts",
    "src/lib/server/module-health.ts",
    "src/lib/server/usage-limits.ts",
  ];
  it.each(files)("%s picks admins with the shared predicate, never by All records", (file) => {
    const source = readFileSync(file, "utf8");
    expect(source).not.toContain("->> 'recordAccess' = 'ALL'");
    expect(source).toContain("TENANT_ADMIN_ROLE_SQL");
  });
  it("the shared predicate checks only the admin module and excludes partners", () => {
    expect(TENANT_ADMIN_ROLE_SQL).toContain("'admin' = 'full'");
    expect(TENANT_ADMIN_ROLE_SQL).toContain("isPartnerRole");
    expect(TENANT_ADMIN_ROLE_SQL).not.toContain("recordAccess");
  });
});
