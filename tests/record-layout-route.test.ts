import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ user: null as any, get: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: async () => { if (!mocks.user) throw new Error("UNAUTHORIZED"); return mocks.user; } }));
vi.mock("@/lib/server/record-layout", () => ({ getRecordLayoutForTenant: mocks.get, updateRecordLayoutForTenant: mocks.update }));

import { GET, PUT } from "@/app/api/settings/record-layout/route";

const layout = { leadDetails: ["company"], opportunityDetails: ["amount"], dispositionLead: [], dispositionOpportunity: [] };
const put = (body: unknown) => PUT(new Request("http://localhost/api/settings/record-layout", { method: "PUT", body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue(layout);
  mocks.update.mockResolvedValue(layout);
});

// Record details settings (22 Dec 2026): everyone in the workspace reads them; only admins change them.
describe("/api/settings/record-layout", () => {
  it("any signed-in workspace user reads the layout (the record pages and the Disposition form need it)", async () => {
    mocks.user = { id: "u1", tenantId: "t1", isTenantAdmin: false };
    const response = await GET(new Request("http://localhost/api/settings/record-layout"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(layout);
  });

  it("refuses without a workspace and without a sign-in", async () => {
    mocks.user = { id: "u1", tenantId: null, isPlatformAdmin: true };
    expect((await GET(new Request("http://localhost/api/settings/record-layout"))).status).toBe(403);
    mocks.user = null;
    expect((await GET(new Request("http://localhost/api/settings/record-layout"))).status).toBe(401);
  });

  it("a non-admin can't change it", async () => {
    mocks.user = { id: "u1", tenantId: "t1", isTenantAdmin: false, role: { permissions: { modules: { leads: "full" } } } };
    expect((await put({ leadDetails: ["company"] })).status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("a workspace admin saves it", async () => {
    mocks.user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
    const response = await put({ dispositionLead: ["status"] });
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith(mocks.user, { dispositionLead: ["status"] });
  });
});
