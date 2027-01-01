import { beforeEach, describe, expect, it, vi } from "vitest";

// Stage history of an opportunity (audit Jan 2027, AUTHZ-03). It used to be read by workspace and id
// alone. It is now for people who can open the opportunity: the same scoped read as the record's own
// page (record scope, the reporting line, a type with "View" off), with the notes passed through the
// contact masking, and nothing at all where the Stage field is hidden.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  customFieldsByRecord: vi.fn(async () => new Map()), customFieldFilterColumns: vi.fn(async () => new Map()), customFieldInputOf: vi.fn(), saveCustomFieldValues: vi.fn(),
}));

import { getOpportunityHistoryForTenant } from "@/lib/repositories/opportunities-postgres";

const moves = [
  { id: "h-2", tenantId: "t-1", opportunityId: "opp-1", fromStageId: "s-1", toStageId: "s-2", changedById: "u-owner", changedAt: "2027-01-01T10:00:00.000Z", notes: "Father's number is +91 98765 43210, write to parent@example.com", reason: "Asked to call 9876543210" },
  { id: "h-1", tenantId: "t-1", opportunityId: "opp-1", fromStageId: null, toStageId: "s-1", changedById: "u-owner", changedAt: "2027-01-01T09:00:00.000Z", notes: null, reason: null },
];
const historyReads = () => db.query.mock.calls.filter(([sql]) => String(sql).includes('"OpportunityStageHistory"'));
const opportunityReads = () => db.queryOne.mock.calls.filter(([sql]) => /from "Opportunity"/.test(String(sql)));

/** `found`: what the scoped read of the opportunity gives this person. */
function workspace(found: Record<string, unknown> | null) {
  db.queryOne.mockImplementation(async (sql: string) => (/from "Opportunity"/.test(sql) ? found : null));
  db.query.mockImplementation(async (sql: string) => {
    if (sql.includes('"OpportunityStageHistory"')) return moves;
    if (sql.includes('from "User"')) return [{ id: "u-owner", name: "Owner", email: "owner@example.invalid" }];
    return [];
  });
}
const opportunity = { id: "opp-1", tenantId: "t-1", ownerId: "u-owner", opportunityTypeId: "type-1", stageId: "s-2" };
const counsellor = { id: "u-rep", tenantId: "t-1", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { opportunities: "full", leads: "full" } } } };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getOpportunityHistoryForTenant", () => {
  it("gives nothing for an opportunity the person can't open, and never reads its history", async () => {
    workspace(null);
    await expect(getOpportunityHistoryForTenant(counsellor as never, "opp-1")).rejects.toThrow("OPPORTUNITY_NOT_FOUND");
    expect(historyReads()).toEqual([]);
    // The opportunity was asked for with the person's own record scope (their id as the owner), not by id alone.
    const [sql, values] = opportunityReads()[0];
    expect(String(sql)).toMatch(/"ownerId" = \$\d+/);
    expect(values).toEqual(expect.arrayContaining(["t-1", "u-rep", "opp-1"]));
  });

  it("gives nothing to a role without Opportunities", async () => {
    workspace(opportunity);
    const noDeals = { ...counsellor, role: { permissions: { recordAccess: "ALL", modules: { opportunities: "none" } } } };
    await expect(getOpportunityHistoryForTenant(noDeals as never, "opp-1")).rejects.toThrow("OPPORTUNITY_NOT_FOUND");
    expect(historyReads()).toEqual([]);
  });

  it("gives the history of an opportunity the person can open", async () => {
    workspace(opportunity);
    const history = await getOpportunityHistoryForTenant({ id: "u-owner", tenantId: "t-1", isTenantAdmin: true } as never, "opp-1");
    expect(history.map((item: any) => item.id)).toEqual(["h-2", "h-1"]);
    expect(history[0].notes).toContain("+91 98765 43210");
    expect(history[0].changedBy).toMatchObject({ name: "Owner" });
  });

  it("takes phone numbers and email addresses out of the notes for someone they are hidden from", async () => {
    workspace(opportunity);
    const masked = { ...counsellor, id: "u-owner", role: { permissions: { recordAccess: "OWN", modules: { opportunities: "full" }, fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } } } };
    const history = await getOpportunityHistoryForTenant(masked as never, "opp-1");
    const text = JSON.stringify(history);
    expect(text).not.toMatch(/98765|parent@example\.com/);
    expect(history[0].notes).toBe("Father's number is [number hidden], write to [email hidden]");
    expect(history[0].reason).toBe("Asked to call [number hidden]");
  });

  it("gives no stage moves where the Stage field is hidden for the opportunity's type", async () => {
    workspace(opportunity);
    const noStage = { ...counsellor, id: "u-owner", permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type-1": { stageId: "hidden" } } } }] };
    await expect(getOpportunityHistoryForTenant(noStage as never, "opp-1")).resolves.toEqual([]);
    expect(historyReads()).toEqual([]);
  });
});

describe("GET /api/opportunities/[id]/history", () => {
  it("answers 404, like a record that does not exist, when the opportunity is not the caller's", async () => {
    vi.resetModules();
    vi.doMock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => counsellor) }));
    vi.doMock("@/lib/server/crm", () => ({ getOpportunityHistoryForTenant: vi.fn(async () => { throw new Error("OPPORTUNITY_NOT_FOUND"); }) }));
    const { GET } = await import("@/app/api/opportunities/[id]/history/route");
    const response = await GET(new Request("http://localhost/api/opportunities/opp-9/history"), { params: Promise.resolve({ id: "opp-9" }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toBeNull();
    vi.doUnmock("@/lib/server/auth");
    vi.doUnmock("@/lib/server/crm");
  });
});
