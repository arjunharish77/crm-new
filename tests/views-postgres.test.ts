import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: queryOneMock,
}));

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_user, callback) => callback(undefined)),
}));

describe("direct Postgres views repository", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
  });

  it("lists only tenant-visible saved views and supports multi-tab module matching", async () => {
    queryMock
      .mockResolvedValueOnce([
        {
          id: "view-owned",
          name: "Owned",
          module: "LEADS",
          isPublic: false,
          createdBy: "user-1",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          config: {
            scope: "PRIVATE",
            tabs: [{ id: "leads", name: "Leads", module: "LEADS", filters: { conditions: [], logic: "AND" } }],
          },
        },
        {
          id: "view-team",
          name: "Team Activity Desk",
          module: "LEADS",
          isPublic: true,
          createdBy: "admin-1",
          createdAt: "2026-01-02T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          config: {
            scope: "SHARED",
            sharedTeamIds: ["team-1"],
            tabs: [{ id: "activities", name: "Activities", module: "ACTIVITIES", filters: { conditions: [], logic: "AND" } }],
          },
        },
        {
          id: "view-hidden",
          name: "Hidden",
          module: "TASKS",
          isPublic: false,
          createdBy: "admin-1",
          createdAt: "2026-01-03T00:00:00.000Z",
          updatedAt: "2026-01-03T00:00:00.000Z",
          config: { scope: "PRIVATE" },
        },
      ])
      .mockResolvedValueOnce([{ roleId: "role-1", teamId: null }])
      .mockResolvedValueOnce([{ teamId: "team-1" }])
      .mockResolvedValueOnce([]);

    const { listSavedViewsForTenant } = await import("@/lib/repositories/views-postgres");
    const result = await listSavedViewsForTenant({ id: "user-1", tenantId: "tenant-1", roleId: null }, "ACTIVITIES");

    expect(result.map((view: any) => view.id)).toEqual(["view-team"]);
    expect(result[0].tabs[0].module).toBe("ACTIVITIES");
    expect(queryMock.mock.calls[0][0]).toContain('"tenantId" = $1');
    expect(queryMock.mock.calls[0][1]).toEqual(["tenant-1"]);
  });

  it("creates a default view and clears other defaults in the same tenant", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "old-default",
        createdBy: "admin-2",
        config: { isDefault: true, scope: "TENANT_DEFAULT", tabs: [{ id: "default", name: "Default", module: "LEADS", filters: { conditions: [], logic: "AND" } }] },
      },
    ]);
    queryMock.mockResolvedValueOnce([]);
    queryOneMock.mockResolvedValueOnce({
      id: "new-view",
      name: "Admissions Desk",
      module: "LEADS",
      isPublic: true,
      createdBy: "admin-1",
      createdAt: "2026-01-04T00:00:00.000Z",
      updatedAt: "2026-01-04T00:00:00.000Z",
      config: {
        isDefault: true,
        scope: "TENANT_DEFAULT",
        tabs: [{ id: "leads", name: "Leads", module: "LEADS", filters: { conditions: [], logic: "AND" } }],
      },
    });

    const { createSavedViewForTenant } = await import("@/lib/repositories/views-postgres");
    const result = await createSavedViewForTenant(
      { id: "admin-1", tenantId: "tenant-1" },
      {
        name: "Admissions Desk",
        module: "LEADS",
        filters: { conditions: [], logic: "AND" },
        isDefault: true,
        scope: "TENANT_DEFAULT",
      },
    );

    expect(result.id).toBe("new-view");
    expect(result.isDefault).toBe(true);
    expect(queryMock.mock.calls[0][1]).toEqual(["LEADS", "tenant-1"]);
    expect(queryMock.mock.calls[1][0]).toContain('update "CustomReport" set config = $1');
    expect(queryOneMock.mock.calls[0][0]).toContain('insert into "CustomReport"');
  });

  // A default is what opens first: a person's own view for that person, a view for everyone for everyone.
  describe("which other defaults a new default replaces", () => {
    const row = (id: string, createdBy: string, config: object) => ({ id, createdBy, config: { isDefault: true, tabs: [], ...config } });
    const others = [
      row("mine", "admin-1", { scope: "PRIVATE" }),
      row("mine-for-reps", "admin-1", { scope: "PRIVATE", defaultPersona: "REP" }),
      row("theirs", "rep-1", { scope: "PRIVATE" }),
      row("their-team", "rep-1", { scope: "SHARED", sharedTeamIds: ["team-1"] }),
      row("for-everyone", "admin-2", { scope: "TENANT_DEFAULT" }),
      row("reps-everyone", "admin-2", { scope: "TENANT_DEFAULT", defaultPersona: "REP" }),
      row("not-default", "admin-1", { scope: "PRIVATE", isDefault: false }),
    ];
    const replaced = async (input: object) => {
      queryMock.mockResolvedValueOnce(others);
      queryOneMock.mockResolvedValueOnce({ id: "new-view", name: "New", module: "LEADS", createdBy: "admin-1", config: { isDefault: true, tabs: [] } });
      const { createSavedViewForTenant } = await import("@/lib/repositories/views-postgres");
      await createSavedViewForTenant({ id: "admin-1", tenantId: "tenant-1" }, { name: "New", module: "LEADS", filters: { conditions: [], logic: "AND" }, isDefault: true, ...input } as any);
      return queryMock.mock.calls.filter(([sql]) => String(sql).includes('update "CustomReport" set config')).map(([, values]) => others.find((other) => values.includes(other.id))?.id);
    };

    it("a private one replaces only the person's own", async () => {
      expect(await replaced({ scope: "PRIVATE" })).toEqual(["mine"]);
    });
    it("one for everyone replaces the person's own and the last one for everyone, for the same role", async () => {
      expect(await replaced({ scope: "TENANT_DEFAULT" })).toEqual(["mine", "for-everyone"]);
      queryMock.mockClear();
      expect(await replaced({ scope: "TENANT_DEFAULT", defaultPersona: "REP" })).toEqual(["mine-for-reps", "reps-everyone"]);
    });
  });

  // A private view belongs to its owner: an admin can't open it, so an admin can't change or delete it.
  describe("changing and deleting someone else's view", () => {
    const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true } as any;
    const rep = { id: "rep-1", tenantId: "tenant-1" } as any;
    const view = (config: object, isPublic = true) => ({ id: "v1", name: "Mine", module: "LEADS", isPublic, createdBy: "owner-1", config: { tabs: [{ id: "t", name: "Leads", module: "LEADS", filters: { conditions: [], logic: "AND" } }], ...config } });
    const load = async (row: object) => {
      queryOneMock.mockResolvedValueOnce(row).mockResolvedValue({ ...row, name: "New name" });
      queryMock.mockResolvedValue([]);
      return import("@/lib/repositories/views-postgres");
    };

    it.each([
      ["private", view({ scope: "PRIVATE" }, false)],
      ["made private after it was shared with them", view({ scope: "PRIVATE", sharedUserIds: ["admin-1"] }, false)],
      ["shared, but not with them", view({ scope: "SHARED", sharedUserIds: ["rep-9"] })],
    ])("an admin is told it isn't there when it is %s", async (_kind, row) => {
      const { updateSavedViewForTenant, deleteSavedViewForTenant } = await load(row);
      await expect(updateSavedViewForTenant(admin, "v1", { name: "New name" })).rejects.toThrow("SAVED_VIEW_NOT_FOUND");
      queryOneMock.mockReset().mockResolvedValueOnce(row);
      await expect(deleteSavedViewForTenant(admin, "v1")).rejects.toThrow("SAVED_VIEW_NOT_FOUND");
    });

    it("an admin may change a view shared with everyone, and nobody else may", async () => {
      const row = view({ scope: "TENANT_DEFAULT" });
      const { updateSavedViewForTenant, deleteSavedViewForTenant } = await load(row);
      await expect(updateSavedViewForTenant(admin, "v1", { name: "New name" })).resolves.toMatchObject({ name: "New name" });
      queryOneMock.mockReset().mockResolvedValue(row);
      await expect(updateSavedViewForTenant(rep, "v1", { name: "New name" })).rejects.toThrow("FORBIDDEN");
      await expect(deleteSavedViewForTenant(rep, "v1")).rejects.toThrow("FORBIDDEN");
    });
  });

  describe("filters sent without tabs", () => {
    const filters = { logic: "AND", conditions: [{ id: "c1", field: "status", operator: "equals", value: "QUALIFIED" }] };
    const user = { id: "admin-1", tenantId: "tenant-1" };
    const existing = {
      id: "v1", name: "Desk", module: "LEADS", createdBy: "admin-1",
      config: { scope: "PRIVATE", tabs: [{ id: "one", name: "Leads", module: "LEADS", filters: { logic: "AND", conditions: [] } }, { id: "two", name: "Tasks", module: "TASKS", filters: { logic: "AND", conditions: [] } }] },
    };
    // The config written, which the insert and update both pass as one parameter.
    const savedConfig = () => (queryOneMock.mock.calls.at(-1)![1] as any[]).find((value) => value && typeof value === "object" && Array.isArray(value.tabs));

    it("become the first tab's filters on create, so the view opens filtered", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue({ id: "v1", name: "Ready to apply", module: "LEADS", config: {} });
      const { createSavedViewForTenant } = await import("@/lib/repositories/views-postgres");
      await createSavedViewForTenant(user, { name: "Ready to apply", module: "leads", filters, scope: "SHARED" });
      expect(savedConfig().tabs).toHaveLength(1);
      expect(savedConfig().tabs[0]).toMatchObject({ module: "LEADS", filters });
      expect(savedConfig().filters).toEqual(filters);
    });

    it("change only the first tab on update, and leave the tabs alone when no filters are sent", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue(existing);
      const { updateSavedViewForTenant } = await import("@/lib/repositories/views-postgres");
      await updateSavedViewForTenant(user, "v1", { filters });
      expect(savedConfig().tabs.map((tab: any) => [tab.id, tab.module, tab.filters.conditions.length])).toEqual([["one", "LEADS", 1], ["two", "TASKS", 0]]);
      await updateSavedViewForTenant(user, "v1", { name: "Renamed" });
      expect(savedConfig().tabs.map((tab: any) => tab.filters.conditions.length)).toEqual([0, 0]);
    });

    it("never replace tabs given explicitly", async () => {
      queryMock.mockResolvedValue([]);
      queryOneMock.mockResolvedValue({ id: "v1", name: "Two", module: "LEADS", config: {} });
      const { createSavedViewForTenant } = await import("@/lib/repositories/views-postgres");
      const own = { logic: "OR", conditions: [] };
      await createSavedViewForTenant(user, { name: "Two", module: "LEADS", filters, tabs: [{ id: "a", name: "A", module: "LEADS", filters: own }, { id: "b", name: "B", module: "TASKS", filters: own }] as any });
      expect(savedConfig().tabs.map((tab: any) => [tab.id, tab.filters.logic])).toEqual([["a", "OR"], ["b", "OR"]]);
    });
  });
});
