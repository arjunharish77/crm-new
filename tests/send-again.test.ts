import { beforeEach, describe, expect, it, vi } from "vitest";

// The route of "Send again" (SVC-01). What it does in the database: scripts/unclear-sends-smoke.ts.
vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ requireCurrentUser: vi.fn(), queryOne: vi.fn(), withTransaction: vi.fn(), contacts: vi.fn(), approval: vi.fn(), audit: vi.fn(), event: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: mocks.requireCurrentUser }));
vi.mock("@/lib/db/query", () => ({ queryOne: mocks.queryOne }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: mocks.withTransaction }));
vi.mock("@/lib/server/communications", () => ({ recordDeliveryEvent: mocks.event, dispatchDeliveryEventEffects: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/server/manual-messages", () => ({ isExternalSendApprovalRequired: mocks.approval }));
vi.mock("@/lib/server/merged-fields", () => ({ heldMessageColumn: () => `false as "heldBack"` }));
vi.mock("@/lib/server/record-contacts", () => ({ getRecordContactAddresses: mocks.contacts, recipientMatchesRecord: (_channel: string, recipient: string, found: { phones: string[] }) => found.phones.includes(recipient) }));
import { POST } from "@/app/api/communications/outbox/[id]/send-again/route";

const press = async () => {
  const response = await POST(new Request("https://crm.example.com/api/communications/outbox/m1/send-again", { method: "POST" }), { params: Promise.resolve({ id: "m1" }) });
  return [response.status, await response.json()] as const;
};
const message = (over: object = {}) => ({ channel: "SMS", recipient: "+919800000001", body: "Hello", status: "UNKNOWN_ACCEPTANCE", entityType: "LEAD", entityId: "l1", heldBack: false, ...over });
beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.requireCurrentUser.mockResolvedValue({ id: "u1", tenantId: "w1", roleId: "r1" });
  mocks.contacts.mockResolvedValue({ emails: [], phones: ["+919800000001"] });
  mocks.approval.mockResolvedValue(false);
  mocks.withTransaction.mockImplementation((_user: unknown, work: (tx: unknown) => unknown) => work({}));
});

describe("Send again", () => {
  it("puts a waiting message back in the queue, and says who did it", async () => {
    mocks.queryOne.mockResolvedValueOnce(message()).mockResolvedValueOnce({ id: "m1" });
    expect(await press()).toEqual([200, { id: "m1", status: "QUEUED" }]);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.event).toHaveBeenCalledWith("w1", "m1", "SMS", "QUEUED", { sentAgainBy: "u1" }, "LEAD", "l1", {}, true);
  });
  it("does nothing at the second press", async () => {
    mocks.queryOne.mockResolvedValueOnce(message()).mockResolvedValueOnce(null);
    expect((await press())[0]).toBe(409);
    mocks.queryOne.mockResolvedValueOnce(message({ status: "QUEUED" }));
    expect((await press())[0]).toBe(409);
    expect(mocks.event).not.toHaveBeenCalled();
  });
  it.each([
    ["a message that isn't there", null, 404], ["one about nothing", message({ entityId: null }), 404], ["an address that isn't the lead's", message({ recipient: "+919800000009" }), 400],
    ["words this person may not see", message({ heldBack: true }), 403], ["deleted details", message({ body: "" }), 400],
  ] as const)("refuses %s", async (_what, row, status) => {
    mocks.queryOne.mockResolvedValueOnce(row);
    expect((await press())[0]).toBe(status);
    expect(mocks.withTransaction).not.toHaveBeenCalled();
  });
  it("needs an admin where messages need approval, and a person who is signed in", async () => {
    mocks.approval.mockResolvedValue(true);
    mocks.queryOne.mockResolvedValueOnce(message());
    expect((await press())[0]).toBe(403);
    mocks.requireCurrentUser.mockResolvedValue({ id: "u2", tenantId: "w1", isTenantAdmin: true });
    mocks.queryOne.mockResolvedValueOnce(message()).mockResolvedValueOnce({ id: "m1" });
    expect((await press())[0]).toBe(200);
    mocks.requireCurrentUser.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await press())[0]).toBe(401);
  });
});
