import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  create: vi.fn(async (_t: string, input: any) => ({ id: "r1", ...input })),
  update: vi.fn(async (_t: string, id: string, input: any) => ({ id, ...input })),
}));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({
  createTenantRole: m.create, updateTenantRole: m.update, getTenantRoleById: vi.fn(async () => null),
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/auth", () => ({ signAuthToken: vi.fn(), requireTenantAdmin: vi.fn(async () => ({ id: "a", tenantId: "t1" })) }));
vi.mock("@/lib/server/sessions", () => ({ createUserSession: vi.fn(), revokeAllSessionsForUser: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/server/tenant-suspension", () => ({}));

import { POST } from "@/app/api/roles/route";
import { PATCH } from "@/app/api/roles/[id]/route";

const body = (admin: string, partner: boolean) => ({
  name: "Partner", permissions: { recordAccess: "OWN", isPartnerRole: partner, modules: { admin } },
});
const req = (b: unknown) => new Request("http://x/api/roles", { method: "POST", body: JSON.stringify(b) });

describe("partner roles cannot be admin roles", () => {
  it("refuses create with Admin & Settings = Full", async () => {
    const res = await POST(req(body("full", true)));
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/partner/i);
    expect(m.create).not.toHaveBeenCalled();
  });
  it("refuses update with Admin & Settings = Full", async () => {
    const res = await PATCH(req(body("full", true)), { params: Promise.resolve({ id: "r1" }) });
    expect(res.status).toBe(400);
    expect(m.update).not.toHaveBeenCalled();
  });
  it("still allows a non-partner admin role and a partner role without admin", async () => {
    expect((await POST(req(body("full", false)))).status).toBe(200);
    expect((await POST(req(body("none", true)))).status).toBe(200);
  });
});
