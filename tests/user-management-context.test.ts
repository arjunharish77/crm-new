import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { withUserManagementContext } from "@/lib/server/user-management-context";

const a = { id: "admin-a", tenantId: "tenant-a", roleId: "role-a" };
const b = { id: "admin-b", tenantId: "tenant-b", roleId: "role-b" };
const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);

beforeEach(() => { db.queryOneAsSystem.mockReset(); vi.stubEnv("ENFORCE_TENANT_RLS", "true"); });
afterEach(() => vi.unstubAllEnvs());

describe("user-management execution scope", () => {
  it("uses the verified actor and restores unrelated parent context", async () => {
    await runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: b.roleId }, async () => {
      await withUserManagementContext(a.tenantId, a, async (context) => {
        expect(context).toEqual(a);
        expect(getTenantContext()).toMatchObject({ tenantId: a.tenantId, userId: a.id, roleId: a.roleId });
      });
      expect(getTenantContext()).toMatchObject({ tenantId: b.tenantId, userId: b.id });
    });
    expect(db.queryOneAsSystem).not.toHaveBeenCalled();
  });

  it("refuses foreign target tenants even with RLS off", async () => {
    for (const flag of ["true", "false"]) {
      vi.stubEnv("ENFORCE_TENANT_RLS", flag);
      const write = vi.fn();
      await expect(empty(() => withUserManagementContext(b.tenantId, a, write))).rejects.toThrow("FORBIDDEN");
      expect(write).not.toHaveBeenCalled();
    }
  });

  it("does not accept a forged platform flag without active membership", async () => {
    db.queryOneAsSystem.mockResolvedValueOnce(null);
    await expect(empty(() => withUserManagementContext(b.tenantId, { ...a, isPlatformAdmin: true }, async () => undefined))).rejects.toThrow("FORBIDDEN");
  });

  it("targets a tenant through restricted execution after checking platform membership", async () => {
    db.queryOneAsSystem.mockResolvedValueOnce({ id: "platform-membership" });
    const platform = { id: "platform-user", tenantId: null, roleId: "platform-role", isPlatformAdmin: true };
    await empty(() => withUserManagementContext(b.tenantId, platform, async (context) => {
      expect(context).toEqual({ id: platform.id, tenantId: b.tenantId, roleId: platform.roleId });
      expect(getTenantContext()?.tenantId).toBe(b.tenantId);
    }));
    expect(db.queryOneAsSystem).toHaveBeenCalledWith(expect.stringContaining('pa."isActive" = true'), [platform.id]);
  });

  it("refuses a target tenant alone in restricted mode", async () => {
    await expect(empty(() => withUserManagementContext(a.tenantId, undefined, async () => undefined))).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
  });

  it("retains an established matching authenticated context for older internal callers", async () => {
    await runWithTenantContext({ tenantId: a.tenantId, userId: a.id, roleId: a.roleId }, async () => {
      await withUserManagementContext(a.tenantId, undefined, async (context) => { expect(context).toEqual(a); });
      await expect(withUserManagementContext(b.tenantId, undefined, async () => undefined)).rejects.toThrow("FORBIDDEN");
    });
  });

  it("preserves context-free RLS-off CLI behavior", async () => {
    vi.stubEnv("ENFORCE_TENANT_RLS", "false");
    await empty(() => withUserManagementContext(a.tenantId, undefined, async (context) => {
      expect(context).toEqual({ id: "", tenantId: a.tenantId, roleId: null });
    }));
  });

  it("keeps matching RLS-off job scopes compatible while refusing anonymous restricted scopes", async () => {
    await runWithTenantContext({ tenantId: a.tenantId, userId: null, roleId: null }, async () => {
      vi.stubEnv("ENFORCE_TENANT_RLS", "false");
      await withUserManagementContext(a.tenantId, undefined, async (context) => { expect(context.id).toBe(""); });
      await expect(withUserManagementContext(b.tenantId, undefined, async () => undefined)).rejects.toThrow("FORBIDDEN");
      vi.stubEnv("ENFORCE_TENANT_RLS", "true");
      await expect(withUserManagementContext(a.tenantId, undefined, async () => undefined)).rejects.toThrow("TENANT_CONTEXT_REQUIRED");
    });
  });

  it("does not lend concurrent actors each other's tenant context", async () => {
    await empty(() => Promise.all([a, b].map(actor => withUserManagementContext(actor.tenantId, actor, async () => {
      await Promise.resolve();
      expect(getTenantContext()).toMatchObject({ tenantId: actor.tenantId, userId: actor.id });
    }))));
  });

  it("restores parent context after an operation rejects", async () => {
    await empty(async () => {
      await expect(withUserManagementContext(a.tenantId, a, async () => { throw new Error("rollback"); })).rejects.toThrow("rollback");
      expect(getTenantContext()?.tenantId).toBeNull();
    });
  });
});
