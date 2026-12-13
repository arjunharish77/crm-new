import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A6-1 (audit item 13a): any rep could rename the workspace and change its time zone
// (which drives calling quiet hours) or currency. Reading stays open: every screen loads it.
const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn(), requireTenantAdmin: vi.fn() }));
const settings = vi.hoisted(() => ({ getGeneralSettingsForTenant: vi.fn(), updateGeneralSettingsForTenant: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/admin-modules", () => settings);

import { GET, PATCH } from "@/app/api/settings/general/route";

const rep = { id: "rep-1", tenantId: "tenant-1", isTenantAdmin: false };
const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
const stored = { companyName: "Acme Edu", timezone: "Asia/Kolkata", currency: "INR", language: "en", dateFormat: "dd/MM/yyyy" };

function patch(body: Record<string, unknown>) {
  return new Request("http://localhost/api/settings/general", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

describe("workspace general settings", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue(rep);
    auth.requireTenantAdmin.mockReset();
    settings.getGeneralSettingsForTenant.mockReset().mockResolvedValue(stored);
    settings.updateGeneralSettingsForTenant.mockReset().mockImplementation(async (_user: unknown, input: Record<string, unknown>) => ({ ...stored, ...input }));
  });

  it("any internal user can still read them", async () => {
    const response = await GET(new Request("http://localhost/api/settings/general"));
    expect(response.status).toBe(200);
    expect((await response.json()).timezone).toBe("Asia/Kolkata");
  });

  it("a rep can't change them", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    const response = await PATCH(patch({ companyName: "Renamed", timezone: "America/New_York", currency: "USD" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Only workspace admins can change workspace settings." });
    expect(settings.updateGeneralSettingsForTenant).not.toHaveBeenCalled();
    expect(auth.requireInternalUser).not.toHaveBeenCalled();
  });

  it("a workspace admin can", async () => {
    auth.requireTenantAdmin.mockResolvedValue(admin);
    const response = await PATCH(patch({ companyName: "Acme Education", timezone: "Asia/Kolkata", currency: "INR" }));
    expect(response.status).toBe(200);
    expect(settings.updateGeneralSettingsForTenant).toHaveBeenCalledWith(admin, { companyName: "Acme Education", timezone: "Asia/Kolkata", currency: "INR" });
  });

  it("signed out is 401", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await PATCH(patch({ companyName: "x" }))).status).toBe(401);
  });
});
