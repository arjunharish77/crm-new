import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision 14 Dec 2026: the do-not-contact routes (lead / opportunity card, single change, bulk) map
// the service to HTTP with stable codes. The service is mocked (tests/dnc-contact-flags-service.test.ts).
const service = vi.hoisted(() => ({ getContactFlagsCard: vi.fn(), updateContactFlags: vi.fn() }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn(async () => ({ id: "u1", tenantId: "t1" })) }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/contact-flags-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/contact-flags-service")>();
  return { ...actual, getContactFlagsCard: service.getContactFlagsCard, updateContactFlags: service.updateContactFlags };
});

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  service.getContactFlagsCard.mockReset().mockResolvedValue({ leadId: "l1", flags: { doNotEmail: true } });
  service.updateContactFlags.mockReset().mockResolvedValue({ requested: 1, updated: 1, unchanged: 0, leadsUpdated: 1, skipped: [] });
  auth.requireCurrentUser.mockReset().mockResolvedValue({ id: "u1", tenantId: "t1" });
});

describe("card and single change", () => {
  it("GET /api/opportunities/{id}/contact-flags reads through the opportunity (the linked lead's flags)", async () => {
    const { GET } = await import("@/app/api/opportunities/[id]/contact-flags/route");
    const response = await GET(new Request("https://x/api/opportunities/o1/contact-flags"), params("o1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(service.getContactFlagsCard).toHaveBeenCalledWith({ id: "u1", tenantId: "t1" }, "OPPORTUNITY", "o1");
  });
  it("PUT /api/leads/{id}/contact-flags changes one record (mode single) and returns the fresh card", async () => {
    const { PUT } = await import("@/app/api/leads/[id]/contact-flags/route");
    const response = await PUT(new Request("https://x/api/leads/l1/contact-flags", { ...json({ doNotEmail: false }), method: "PUT" }), params("l1"));
    expect(response.status).toBe(200);
    expect(service.updateContactFlags).toHaveBeenCalledWith({ id: "u1", tenantId: "t1" }, { entityType: "LEAD", ids: ["l1"], changes: { doNotEmail: false }, mode: "single" });
    expect(await response.json()).toMatchObject({ updated: 1, card: { leadId: "l1" } });
  });
  it("service refusals become stable codes: 403 field not editable, 404 not found, 400 invalid; 401 signed out", async () => {
    const { ContactFlagError } = await import("@/lib/server/contact-flags-service");
    const { PUT } = await import("@/app/api/leads/[id]/contact-flags/route");
    for (const [code, status] of [["FIELD_NOT_EDITABLE", 403], ["NOT_FOUND", 404], ["FLAGS_INVALID", 400]] as const) {
      service.updateContactFlags.mockRejectedValueOnce(new ContactFlagError(code));
      const response = await PUT(new Request("https://x", { ...json({ doNotEmail: "x" }), method: "PUT" }), params("l1"));
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ errorCode: code });
    }
    auth.requireCurrentUser.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    const { GET } = await import("@/app/api/leads/[id]/contact-flags/route");
    expect((await GET(new Request("https://x"), params("l1"))).status).toBe(401);
  });
});

describe("bulk update", () => {
  it("POST /api/leads/bulk/contact-flags passes ids + changes in bulk mode and returns the skipped list", async () => {
    service.updateContactFlags.mockResolvedValueOnce({ requested: 2, updated: 1, unchanged: 0, leadsUpdated: 1, skipped: [{ id: "l9", reason: "NOT_FOUND" }] });
    const { POST } = await import("@/app/api/leads/bulk/contact-flags/route");
    const response = await POST(new Request("https://x", json({ ids: ["l1", "l9"], changes: { doNotSms: true } })));
    expect(response.status).toBe(200);
    expect(service.updateContactFlags).toHaveBeenCalledWith({ id: "u1", tenantId: "t1" }, { entityType: "LEAD", ids: ["l1", "l9"], changes: { doNotSms: true }, mode: "bulk" });
    expect(await response.json()).toMatchObject({ skipped: [{ id: "l9", reason: "NOT_FOUND" }] });
  });
  it("POST /api/opportunities/bulk/contact-flags updates the linked leads (entity OPPORTUNITY)", async () => {
    const { POST } = await import("@/app/api/opportunities/bulk/contact-flags/route");
    await POST(new Request("https://x", json({ ids: ["o1"], changes: { doNotCall: false } })));
    expect(service.updateContactFlags.mock.calls[0][1]).toMatchObject({ entityType: "OPPORTUNITY", mode: "bulk" });
  });
  it("an unparseable body is a 400 from the service's validation, never a 500", async () => {
    const { ContactFlagError } = await import("@/lib/server/contact-flags-service");
    service.updateContactFlags.mockRejectedValueOnce(new ContactFlagError("IDS_REQUIRED"));
    const { POST } = await import("@/app/api/leads/bulk/contact-flags/route");
    const response = await POST(new Request("https://x", { method: "POST", body: "{not json" }));
    expect(response.status).toBe(400);
    expect(service.updateContactFlags.mock.calls[0][1]).toMatchObject({ ids: undefined, changes: undefined });
  });
});
