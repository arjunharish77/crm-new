import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, jsonbParam: (value: unknown) => value, queryAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_user, callback) => callback({})) }));
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn(async () => undefined) }));
const auth = vi.hoisted(() => ({ user: { id: "admin", tenantId: "t1", isTenantAdmin: true } as any }));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: vi.fn(async () => auth.user), requireCurrentUser: vi.fn(async () => auth.user) }));
vi.mock("@/lib/server/crm", () => ({ listOpportunityTypesForTenant: vi.fn(async () => [{ id: "type-1", name: "University 1" }]) }));

const none = { opportunities: 0, mergedOpportunities: 0, customFields: 0, commissionRules: 0, numberRules: 0 };
const usage = (patch = {}) => db.query.mockResolvedValue([{ id: "type-1", ...none, ...patch }]);
const remove = async () => {
  const { DELETE } = await import("@/app/api/opportunity-types/[id]/route");
  return DELETE(new Request("http://localhost/api/opportunity-types/type-1", { method: "DELETE" }), { params: Promise.resolve({ id: "type-1" }) });
};

describe("opportunity type counts and delete", () => {
  beforeEach(() => {
    Object.values(db).forEach((mock) => mock.mockReset());
    db.execute.mockResolvedValue(1);
    auth.user = { id: "admin", tenantId: "t1", isTenantAdmin: true };
  });

  it("refuses to delete a type in use, says by what, and deletes nothing", async () => {
    usage({ opportunities: 16, commissionRules: 1, customFields: 2 });
    const response = await remove();
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.code).toBe("USER_MESSAGE");
    expect(body.message).toContain("16 opportunities and 1 commission rule");
    expect(body.message).toContain("Deactivate it instead");
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("is refused for application number rules alone, and for merged opportunities alone", async () => {
    usage({ numberRules: 2 });
    expect((await (await remove()).json()).message).toContain("2 application number rules");
    usage({ mergedOpportunities: 1 });
    expect((await remove()).status).toBe(409);
  });

  it("deletes an unused type together with its own fields", async () => {
    usage({ customFields: 3 });
    expect((await remove()).status).toBe(200);
    expect(db.execute.mock.calls.map(([sql]) => sql.split(" where ")[0].split(" set ")[0])).toEqual(['delete from "OpportunityType"', 'update "FieldDefinition"']);
  });

  it("gives the same plain answer when something starts using the type mid-delete", async () => {
    const { DatabaseError } = await import("@/lib/db/errors");
    usage();
    const error = Object.assign(Object.create(DatabaseError.prototype), { message: "fk", code: "23503" });
    db.execute.mockRejectedValueOnce(error);
    expect((await remove()).status).toBe(409);
  });

  it("returns real counts to admins and none to others", async () => {
    usage({ opportunities: 4, customFields: 2 });
    const { GET } = await import("@/app/api/opportunity-types/route");
    const [type] = await (await GET(new Request("http://localhost/api/opportunity-types"))).json();
    expect(type._count).toMatchObject({ opportunities: 4, customFields: 2 });
    expect(type.deleteBlocked).toContain("4 opportunities");
    auth.user = { id: "rep", tenantId: "t1" };
    const [plain] = await (await GET(new Request("http://localhost/api/opportunity-types"))).json();
    expect(plain).toEqual({ id: "type-1", name: "University 1" });
    // Closed to this person, for seeing and for adding: not even its name is sent (27 Dec 2026).
    const list = async () => (await GET(new Request("http://localhost/api/opportunity-types"))).json();
    auth.user = { id: "rep", tenantId: "t1", permissionTemplates: [{ permissions: { actions: { "opportunity:type-1": { view: false, create: true } } } }] };
    expect(await list()).toHaveLength(1);
    auth.user.permissionTemplates[0].permissions.actions["opportunity:type-1"].create = false;
    expect(await list()).toEqual([]);
  });
});
