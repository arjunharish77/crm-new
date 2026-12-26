import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const queryOneMock = vi.hoisted(() => vi.fn());
const executeMock = vi.hoisted(() => vi.fn());
const customValues = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: executeMock, jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({ tx: true }) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/report-rollups", () => ({ invalidateReportRollupsForTenant: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: customValues.load,
  saveCustomFieldValues: customValues.save,
}));

const row = {
  id: "act-1", tenantId: "t1", typeId: "type-1", leadId: "lead-1", opportunityId: null, outcome: "FOLLOW_UP_NEEDED",
  notes: "Called, no answer", dueAt: null, completedAt: null, slaStatus: "PENDING", slaTarget: null, isRecurring: false,
  recurrenceRule: null, seriesId: null, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z",
  createdBy: "creator-1", createdSource: null, updatedBy: null, updatedSource: null,
};
const priya = { id: "priya", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } } };
const audits = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));
const customMap = (values: Record<string, unknown>) => Object.assign(new Map([["act-1", values]]), { labels: {} });

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue([]);
  queryOneMock.mockReset();
  executeMock.mockReset().mockResolvedValue(1);
  customValues.load.mockReset();
  customValues.save.mockReset().mockResolvedValue([]);
});

describe("updateActivityForTenant", () => {
  it("locks the row, records who changed it, and audits core and custom fields on the transaction", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, outcome: "SUCCESS", updatedBy: "priya" };
      if (text.includes('from "ActivityType"')) return { id: "type-1", isSystem: false, systemKey: null };
      if (text.includes('from "Activity"')) return row;
      if (text.includes('from "ObjectDefinition"')) return { id: "obj" };
      return null;
    });
    customValues.load.mockResolvedValueOnce(customMap({ course: "BBA" })).mockResolvedValue(customMap({ course: "MBA" }));

    const { updateActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await updateActivityForTenant(priya, "act-1", { outcome: "SUCCESS", customFields: { course: "MBA" } });

    expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes("for update") && call[2]?.tx)).toBe(true);
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedBy" = $');
    expect(String(update[0])).toContain('"updatedSource" = $');
    expect(update[1]).toContain("priya");
    expect(update[2]).toEqual({ tx: true });
    const [audit] = audits();
    expect(audit[2]).toEqual({ tx: true });
    expect(audit[1][8]).toEqual({
      outcome: { before: "FOLLOW_UP_NEEDED", after: "SUCCESS" },
      "customFields.course": { before: "BBA", after: "MBA" },
    });
  });

  it("writes nothing when the save changes nothing", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "ActivityType"')) return { id: "type-1", isSystem: false, systemKey: null };
      if (text.includes('from "Activity"')) return row;
      if (text.includes('"ObjectDefinition"')) return { id: "obj" };
      return null;
    });
    customValues.load.mockResolvedValue(customMap({}));
    const { updateActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await updateActivityForTenant(priya, "act-1", { outcome: "FOLLOW_UP_NEEDED", notes: "Called, no answer" });
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "Activity"'))).toBe(false);
    expect(audits()).toHaveLength(0);
  });
});

describe("createActivityForTenant", () => {
  it("stores what created the activity", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('insert into "Activity"')) return { ...row, createdSource: { kind: "TELEPHONY", label: "Plivo (call)" } };
      if (text.includes('from "ObjectDefinition"')) return { id: "obj" };
      return null;
    });
    customValues.load.mockResolvedValue(customMap({}));
    const { createActivityForTenant } = await import("@/lib/repositories/activities-postgres");
    await createActivityForTenant({ ...priya, changeSource: { kind: "TELEPHONY", label: "Plivo (call)" } }, { typeId: "type-1", leadId: "lead-1" }, { system: true });
    const insert = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('insert into "Activity"'))!;
    expect(String(insert[0])).toContain('"createdSource"');
    expect(insert[1]).toContainEqual({ kind: "TELEPHONY", label: "Plivo (call)" });
  });
});

describe("applyActivitySystemChange", () => {
  it("writes the change with its source and an audit row under the activity's creator", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, outcome: "DELIVERED" };
      if (text.includes("for update")) return { ...row, outcome: "SENT" };
      return null;
    });
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    const changed = await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { outcome: "DELIVERED" }, source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" } });
    expect(changed).toBe(true);
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedBy" = null');
    expect(update[1]).toContainEqual({ kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" });
    const [audit] = audits();
    expect(audit[1][2]).toBe("creator-1");
    expect(audit[1][8]).toEqual({ outcome: { before: "SENT", after: "DELIVERED" } });
    expect(audit[1][9]).toEqual({ source: { kind: "MESSAGE_PROVIDER", channel: "EMAIL", label: "Email provider (delivery update)" } });
  });

  it("does nothing when the value is already there", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes("for update") ? { ...row, outcome: "DELIVERED" } : null));
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    expect(await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { outcome: "DELIVERED" }, source: { kind: "MESSAGE_PROVIDER" } })).toBe(false);
    expect(audits()).toHaveLength(0);
  });

  it("appends a note once", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Activity"')) return { ...row, notes: "Called, no answer\nRecording available in CRM (Plivo ID: R1)" };
      if (text.includes("for update")) return row;
      return null;
    });
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", appendNote: { text: "Recording available in CRM (Plivo ID: R1)", unlessContains: "Plivo ID: R1" }, source: { kind: "TELEPHONY", label: "Plivo (call update)" } });
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(update[1][0]).toBe("Called, no answer\nRecording available in CRM (Plivo ID: R1)");

    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes("for update") ? { ...row, notes: "x\nRecording available in CRM (Plivo ID: R1)" } : null));
    expect(await applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", appendNote: { text: "Recording available in CRM (Plivo ID: R1)", unlessContains: "Plivo ID: R1" }, source: { kind: "TELEPHONY" } })).toBe(false);
  });

  it("refuses columns a system change may not touch", async () => {
    queryOneMock.mockResolvedValue(row);
    const { applyActivitySystemChange } = await import("@/lib/repositories/activities-postgres");
    await expect(applyActivitySystemChange({ tenantId: "t1", activityId: "act-1", patch: { leadId: "other" } as any, source: { kind: "SYSTEM" } })).rejects.toThrow("ACTIVITY_SYSTEM_CHANGE_COLUMN:leadId");
  });
});
