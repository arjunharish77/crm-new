import { afterEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ form: vi.fn() }));
vi.mock("@/lib/server/tenant-branding-read", () => ({ findPublicFormTenant: m.form }));
import { withPublicFormContext } from "@/lib/server/public-form-context";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
afterEach(() => vi.resetAllMocks());
it("uses the saved form scope and restores the parent's scope and actor afterwards", async () => {
  m.form.mockResolvedValue({ tenantId: "saved-form-tenant" });
  await runWithTenantContext({ tenantId: "parent-tenant", userId: "parent-user", roleId: "parent-role" }, async () => {
    const context = await withPublicFormContext("saved-form", async () => getTenantContext());
    expect(context).toEqual({ tenantId: "saved-form-tenant", userId: null, roleId: null });
    expect(getTenantContext()?.tenantId).toBe("parent-tenant");
  });
});
it("does not run public form work for an unknown or suspended tenant form", async () => { m.form.mockResolvedValue(null); const work = vi.fn(); expect(await withPublicFormContext("unknown-form", work)).toBeNull(); expect(work).not.toHaveBeenCalled(); });
