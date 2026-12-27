import { describe, expect, it, vi } from "vitest";

const crmMocks = vi.hoisted(() => ({ cloneSavedViewForTenant: vi.fn(), deleteSavedViewForTenant: vi.fn(), updateSavedViewForTenant: vi.fn() }));
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => ({ id: "user-1", tenantId: "tenant-1" })) }));

import { PATCH } from "@/app/api/saved-views/[id]/route";

describe("changing a saved view", () => {
  it("says it in plain words, which the screen shows as they are, when the new owner isn't in the workspace", async () => {
    crmMocks.updateSavedViewForTenant.mockRejectedValueOnce(new Error("OWNER_NOT_FOUND"));
    const response = await PATCH(new Request("http://localhost/api/saved-views/view-1", { method: "PATCH", body: "{}" }), { params: Promise.resolve({ id: "view-1" }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "That person isn't part of this workspace." });
  });
});
