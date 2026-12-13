import { beforeEach, describe, expect, it, vi } from "vitest";
const lookup = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/query", () => ({ queryOneAsSystem: lookup }));
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";

describe("saved platform authority", () => {
  beforeEach(() => lookup.mockReset());
  it("requires a saved active account and membership, without trusting request flags", async () => {
    lookup.mockResolvedValue(null);
    await expect(requireSavedPlatformAdmin({ id: "tenant-admin" })).rejects.toThrow("FORBIDDEN");
    expect(lookup).toHaveBeenCalledWith(expect.stringMatching(/p\."isActive" = true/), ["tenant-admin"]);
    const sql = lookup.mock.calls[0][0];
    expect(sql).toContain('u."deletedAt" is null');
    expect(sql).toContain("coalesce(u.status, 'ACTIVE') = 'ACTIVE'");
    lookup.mockResolvedValue({ id: "platform", tenantId: null, roleId: "saved-role" });
    await expect(requireSavedPlatformAdmin({ id: "platform" })).resolves.toEqual({ id: "platform", tenantId: null, roleId: "saved-role" });
  });
  it("rejects missing identity before accessing the owner pool", async () => {
    await expect(requireSavedPlatformAdmin({ id: "" })).rejects.toThrow("FORBIDDEN");
    expect(lookup).not.toHaveBeenCalled();
  });
});
