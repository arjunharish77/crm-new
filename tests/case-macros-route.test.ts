import { beforeEach, describe, expect, it, vi } from "vitest";

// The case macro routes are the example of route() with a schema (CQ-06, audit of January 2027).
const mocks = vi.hoisted(() => ({ user: null as any, create: vi.fn(), update: vi.fn(), remove: vi.fn(), list: vi.fn() }));
const signedIn = async () => { if (!mocks.user) throw new Error("UNAUTHORIZED"); return mocks.user; };
vi.mock("@/lib/server/auth", () => ({
  requireInternalUser: async () => signedIn(),
  requireTenantAdmin: async () => { const user = await signedIn(); if (!user.isTenantAdmin) throw new Error("FORBIDDEN"); return user; },
}));
vi.mock("@/lib/repositories/case-macros-postgres", async (original) => ({
  ...(await original<object>()),
  listCaseMacrosForTenant: mocks.list, createCaseMacroForTenant: mocks.create, updateCaseMacroForTenant: mocks.update, deleteCaseMacroForTenant: mocks.remove,
}));
import { GET, POST } from "@/app/api/case-macros/route";
import { DELETE, PATCH } from "@/app/api/case-macros/[id]/route";

const send = (body: unknown, method = "POST") => new Request("http://crm.test/api/case-macros", { method, body: typeof body === "string" ? body : JSON.stringify(body) });
const at = { params: Promise.resolve({ id: "m1" }) };
const told = async (answer: Promise<Response>) => { const response = await answer; return [response.status, await response.json()]; };
const fromDialog = { name: "Ask for documents", bodyTemplate: " Send {{caseNumber}} ", channel: null, isInternalNote: true, requiresApprovalForExternalReply: false };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
  mocks.list.mockResolvedValue([{ id: "m1" }]); mocks.create.mockResolvedValue({ id: "m2" }); mocks.update.mockResolvedValue({ id: "m1" });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("/api/case-macros", () => {
  it("lists, adds, changes and deletes as before", async () => {
    expect(await told(GET(new Request("http://crm.test/api/case-macros")))).toEqual([200, [{ id: "m1" }]]);
    expect(await told(POST(send(fromDialog)))).toEqual([200, { id: "m2" }]);
    expect(mocks.create).toHaveBeenCalledWith(mocks.user, fromDialog);
    expect(await told(PATCH(send({ isActive: false }, "PATCH"), at))).toEqual([200, { id: "m1" }]);
    expect(mocks.update).toHaveBeenCalledWith(mocks.user, "m1", { isActive: false });
    expect(await told(DELETE(new Request("http://crm.test/x", { method: "DELETE" }), at))).toEqual([200, { success: true }]);
    expect(mocks.remove).toHaveBeenCalledWith(mocks.user, "m1");
  });
  it("says in a sentence what is missing, and saves nothing", async () => {
    expect(await told(POST(send({ name: " ", bodyTemplate: "" })))).toEqual([400, { code: "USER_MESSAGE", errorCode: "INVALID_INPUT", message: "Name is missing. Text is missing.", fieldErrors: { name: "Name is missing.", bodyTemplate: "Text is missing." } }]);
    expect(await told(PATCH(send({ name: "" }, "PATCH"), at))).toMatchObject([400, { message: "Name is missing." }]);
    expect(await told(PATCH(send({ isActive: "no" }, "PATCH"), at))).toMatchObject([400, { message: "Is active must be yes or no." }]);
    expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it("refuses who may not", async () => {
    mocks.user = { id: "u2", tenantId: "t1", isTenantAdmin: false };
    for (const answer of [POST(send(fromDialog)), PATCH(send({}, "PATCH"), at), DELETE(new Request("http://crm.test/x", { method: "DELETE" }), at)]) expect(await told(answer)).toEqual([403, { message: "Forbidden" }]);
    mocks.user = { id: "u3", tenantId: null, isTenantAdmin: true };
    expect(await told(GET(new Request("http://crm.test/x")))).toEqual([403, { message: "Tenant context required" }]);
    mocks.user = null;
    expect(await told(POST(send(fromDialog)))).toEqual([401, { message: "Unauthorized" }]);
  });
  it("names the module that is off, and a fault of ours", async () => {
    mocks.list.mockRejectedValueOnce(new Error("MODULE_DISABLED:SERVICE_DESK"));
    expect(await told(GET(new Request("http://crm.test/x")))).toEqual([403, { code: "MODULE_DISABLED", module: "SERVICE_DESK", message: "Service Desk is not enabled for this workspace" }]);
    mocks.create.mockRejectedValueOnce(new Error("boom"));
    expect(await told(POST(send(fromDialog)))).toMatchObject([500, { message: "Failed to create case macro" }]);
  });
});
