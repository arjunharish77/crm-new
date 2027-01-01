import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
const objectDefinition = async (sql: string) => (String(sql).includes('"ObjectDefinition"') ? { id: "obj" } : null);

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
  execute: executeMock,
}));

vi.mock("@/lib/repositories/opportunities-postgres", () => ({
  listOpportunityTypesForTenant: vi.fn(async () => []),
}));

// Activity updates run in a transaction; the stand-in client is ignored by the query mocks.
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({}) }));

describe("direct Postgres activities repository", () => {
  beforeEach(() => {
    queryMock.mockReset();
    // As in the real database, the activity record type always has an id.
    queryOneMock.mockReset().mockImplementation(objectDefinition);
    executeMock.mockReset();
  });

  it("refuses a filter on a field it doesn't know, and asks the database nothing", async () => {
    const { listActivitiesForTenant } = await import("@/lib/repositories/activities-postgres");
    await expect(listActivitiesForTenant({ id: "user-1", tenantId: "tenant-1", role: { permissions: { recordAccess: "ALL" } } } as any, 25, [{ field: "name; drop table Lead", operator: "equals", value: "bad" }])).rejects.toThrow("FILTER_UNSUPPORTED");
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("lists activities with tenant scope and whitelisted filters", async () => {
    queryOneMock.mockResolvedValueOnce({ count: 1 });
    queryMock
      .mockResolvedValueOnce([{ id: "activity-1", typeId: "type-1", createdBy: "user-1" }])
      .mockResolvedValueOnce([{ id: "type-1", name: "Call" }])
      .mockResolvedValueOnce([{ id: "user-1", name: "User One" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const { listActivitiesForTenant } = await import("@/lib/repositories/activities-postgres");
    const result = await listActivitiesForTenant(
      { id: "user-1", tenantId: "tenant-1" },
      50,
      [
        {
          conditions: [
            { field: "notes", operator: "contains", value: "call" },
          ],
        },
      ],
    );

    expect(result.meta.total).toBe(1);
    expect(queryOneMock.mock.calls[0][0]).toContain('"tenantId" = $1');
    expect(queryOneMock.mock.calls[0][0]).toContain('"notes" ilike $2');
    expect(queryOneMock.mock.calls[0][0]).not.toContain("drop table");
    expect(queryOneMock.mock.calls[0][1]).toEqual(["tenant-1", "%call%"]);
  });
});

// F03 fix (WP04, slice 3): same field-permission enforcement as Leads/Opportunities, applied to
// Activities -- including the embedded lead/opportunity summaries hydrateActivities attaches,
// which come from their own direct raw fetch and would otherwise bypass those two repositories'
// masking entirely.
describe("F03 fix: Activity field-permission enforcement (hidden/readonly)", () => {
  beforeEach(() => {
    queryMock.mockReset();
    // As in the real database, the activity record type always has an id.
    queryOneMock.mockReset().mockImplementation(objectDefinition);
    executeMock.mockReset();
  });

  const userWithHiddenNotes = {
    id: "user-1", tenantId: "tenant-1",
    role: { permissions: { fieldPermissions: { activities: { notes: "hidden" } } } },
  };

  it("masks a hidden activity field on list read", async () => {
    queryOneMock.mockResolvedValueOnce({ count: 1 });
    queryMock
      .mockResolvedValueOnce([{ id: "activity-1", typeId: "type-1", createdBy: "user-1", notes: "sensitive call notes" }])
      .mockResolvedValueOnce([{ id: "type-1", name: "Call" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const { listActivitiesForTenant } = await import("@/lib/repositories/activities-postgres");
    const result = await listActivitiesForTenant(userWithHiddenNotes, 50, null);

    expect((result.data[0] as any).notes).toBeNull();
    expect((result.data[0] as any).notesHidden).toBe(true);
  });

  it("masks a hidden field on the embedded lead summary too", async () => {
    const userWithHiddenLeadPhone = {
      id: "user-1", tenantId: "tenant-1",
      role: { permissions: { fieldPermissions: { leads: { phone: "hidden" } } } },
    };
    queryOneMock.mockResolvedValueOnce({ count: 1 });
    queryMock
      .mockResolvedValueOnce([{ id: "activity-1", typeId: "type-1", createdBy: "user-1", leadId: "lead-1" }])
      .mockResolvedValueOnce([{ id: "type-1", name: "Call" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "lead-1", name: "Alpha", phone: "555-1234", email: "a@x.com" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]); // custom field values

    const { listActivitiesForTenant } = await import("@/lib/repositories/activities-postgres");
    const result = await listActivitiesForTenant(userWithHiddenLeadPhone, 50, null);

    expect((result.data[0] as any).lead.phone).toBeNull();
    expect((result.data[0] as any).lead.phoneHidden).toBe(true);
    expect((result.data[0] as any).lead.email).toBe("a@x.com"); // unrelated field unaffected
  });

  it("silently drops a readonly activity field from the update payload", async () => {
    const userWithReadonlyNotes = {
      id: "user-1", tenantId: "tenant-1",
      role: { permissions: { fieldPermissions: { activities: { notes: "readonly" } } } },
    };
    const existingRow = { id: "activity-1", tenantId: "tenant-1", typeId: "type-1", notes: "original notes", outcome: null };
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...existingRow, outcome: "SUCCESS" };
      if (text.includes('from "Activity"')) return existingRow;
      return objectDefinition(text);
    });
    queryMock.mockResolvedValue([]);

    const { updateActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await updateActivityForTenant(userWithReadonlyNotes, "activity-1", { notes: "attacker notes", outcome: "SUCCESS" });

    const updateCall = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'));
    expect(updateCall).toBeDefined();
    const sql = String(updateCall![0]);
    const values = updateCall![1];
    // "notes" must not appear in the SET assignments at all -- the readonly write was dropped
    // entirely rather than applied.
    expect(sql.split(" where ")[0]).not.toContain('"notes" = ');
    expect(values).not.toContain("attacker notes");
  });
});

// B8 (23 Dec 2026): the Outcome column was empty for dispositions; it is read from the disposition itself,
// so rows logged earlier show it too.
describe("disposition outcomes in the activities list", () => {
  const activity = (id: string, notes: string | null) => ({ id, typeId: "type-disp", createdBy: "user-1", outcome: null, notes });
  const answer = (rows: unknown[]) => {
    queryMock.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('from "CallDisposition"')) return rows;
      if (sql.includes('from "ActivityType"')) return [{ id: "type-disp", name: "Call Disposition", systemKey: "CALL_DISPOSITION" }];
      if (sql.includes('from "Activity"')) return [activity("a1", "Outcome: Follow up > Renamed since"), activity("a2", "Outcome: Not interested > Fees\nNotes: x"), activity("a3", null)];
      return [];
    });
    queryOneMock.mockReset().mockResolvedValue({ count: 3, id: "obj" });
  };
  const list = async (user: object = {}) => {
    const { listActivitiesForTenant } = await import("@/lib/repositories/activities-postgres");
    return (await listActivitiesForTenant({ id: "user-1", tenantId: "tenant-1", ...user } as any, 50, null)).data;
  };

  it("shows outcome and sub-outcome, and falls back to the note when the outcome was deleted", async () => {
    answer([{ activityId: "a1", name: "Call back later", parentName: "Follow up" }]);
    const data = await list();
    expect(data.map((row: any) => row.outcomeLabel)).toEqual(["Follow up › Call back later", "Not interested › Fees", undefined]);
    // The activity's own outcome stays as stored: reports and filters use it.
    expect(data.every((row: any) => row.outcome === null)).toBe(true);
    const call = queryMock.mock.calls.find(([sql]) => String(sql).includes('from "CallDisposition"'))!;
    expect(call[0]).toContain('cd."tenantId"');
    expect(call[1]).toEqual([["a1", "a2", "a3"], "tenant-1"]);
  });

  it("hides it with the Outcome field", async () => {
    answer([{ activityId: "a1", name: "Call back later", parentName: null }]);
    const data = await list({ role: { permissions: { recordAccess: "ALL", fieldPermissions: { activities: { outcome: "hidden" } } } } });
    expect(data.some((row: any) => "outcomeLabel" in row)).toBe(false);
  });
});
