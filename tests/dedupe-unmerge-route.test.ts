import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requireTenantAdmin: vi.fn(), unmergeForTenant: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: mocks.requireTenantAdmin }));
vi.mock("@/lib/server/dedupe", () => ({ unmergeForTenant: mocks.unmergeForTenant }));

import { POST } from "@/app/api/dedupe/unmerge/[id]/route";

const user = { id: "user-1", tenantId: "tenant-a" };
const press = () => POST(new Request("http://localhost/api/dedupe/unmerge/audit-1", { method: "POST" }), { params: Promise.resolve({ id: "audit-1" }) });

describe("undoing a merge", () => {
  beforeEach(() => { mocks.requireTenantAdmin.mockReset().mockResolvedValue(user); mocks.unmergeForTenant.mockReset(); });

  it("answers with the names of what was changed since and kept", async () => {
    mocks.unmergeForTenant.mockResolvedValue({ loserId: "b", survivorId: "a", reversed: [], notRecoverable: [], kept: [{ key: "phone", label: "Phone" }] });
    const answer = await press();
    expect([answer.status, (await answer.json()).kept]).toEqual([200, [{ key: "phone", label: "Phone" }]]);
    expect(mocks.unmergeForTenant).toHaveBeenCalledWith(user, "audit-1");
  });

  it.each([
    ["ALREADY_UNMERGED", 400, "This merge has already been undone"],
    ["MERGE_AUDIT_NOT_FOUND", 400, "Merge record not found"],
    ["RECORD_NOT_FOUND", 400, "The record that was merged in no longer exists, so this merge can't be undone."],
    ["DUPLICATE_RULE_BLOCK: Same phone", 409, "Duplicate blocked by rule: Same phone"],
  ])("says in words why it can't: %s", async (code, status, message) => {
    mocks.unmergeForTenant.mockRejectedValue(new Error(code));
    const answer = await press();
    expect([answer.status, (await answer.json()).message]).toEqual([status, message]);
  });

  it("is for admins", async () => {
    mocks.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    expect((await press()).status).toBe(403);
    expect(mocks.unmergeForTenant).not.toHaveBeenCalled();
  });
});
