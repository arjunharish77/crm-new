import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, queryOneMock, executeMock } = vi.hoisted(() => ({ queryMock: vi.fn(), queryOneMock: vi.fn(), executeMock: vi.fn() }));

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: executeMock }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (_user: unknown, fn: (client: unknown) => unknown) => fn({}),
}));
vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: vi.fn(async () => ({ assignedUserId: null })) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/report-rollups", () => ({ invalidateReportRollupsForTenant: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({
  resolveLeadStatusForWrite: vi.fn(async (_tenantId: string, requested?: string, current?: string) => requested ?? current ?? "NEW"),
}));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  customFieldInputOf: () => null,
  customFieldsByRecord: vi.fn(async () => new Map()),
  saveCustomFieldValues: vi.fn(async () => []),
  customFieldFilterColumns: vi.fn(async () => new Map()),
}));

import { createLeadForTenant, stripPhoneParts, updateLeadForTenant } from "@/lib/repositories/leads-postgres";

const user = { id: "u-1", tenantId: "t-1", role: { permissions: { recordAccess: "ALL" } } } as any;
const existingRow = { id: "lead-1", tenantId: "t-1", name: "Asha", email: null, phone: null, company: null, source: null, status: "NEW", ownerId: null };
const writes = () => queryOneMock.mock.calls.filter(([sql]) => /^\s*(insert into "Lead"|update "Lead")/.test(String(sql)));

describe("lead phone parts", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    executeMock.mockReset().mockResolvedValue(1);
    queryOneMock.mockReset().mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (/^\s*(insert into "Lead"|update "Lead")/.test(text)) return { ...existingRow };
      if (text.includes('from "Lead"')) return { ...existingRow };
      if (text.includes('from "TenantConfig"')) return null;
      if (text.includes('"ObjectDefinition"') || text.includes("Object")) return { id: "obj-1" };
      return null;
    });
  });

  it("create stores E.164 and both parts", async () => {
    await createLeadForTenant(user, { name: "Asha", phone: "098765 43210" });
    const [sql, values] = writes()[0];
    expect(String(sql)).toMatch(/"phoneCountryCode", "phoneNational"/);
    expect(values).toEqual(expect.arrayContaining(["+919876543210", "91", "9876543210"]));
  });

  // Old parked minor (final-review messaging M-4): create scored the typed text, every later save the
  // stored E.164, so a phone rule gave a new lead a different score until it was next saved.
  it("create scores the lead on the stored phone, as update and Recompute all do", async () => {
    queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "LeadScoringRule"')
      ? [{ fieldKey: "phone", operator: "CONTAINS", value: "+91", scoreChange: 40 }, { fieldKey: "phone", operator: "EQUALS", value: "+919876543210", scoreChange: 15 }]
      : []));
    await createLeadForTenant(user, { name: "Asha", phone: "098765 43210" });
    const [sql, values] = writes()[0];
    const scoreAt = String(sql).slice(String(sql).indexOf("(") + 1, String(sql).indexOf(")")).split(",").map((column) => column.trim().replace(/"/g, "")).indexOf("score");
    expect(scoreAt).toBeGreaterThan(-1);
    expect(values[scoreAt]).toBe(55);
  });

  it("create without a phone writes all three as null", async () => {
    await createLeadForTenant(user, { name: "Asha" });
    const [, values] = writes()[0];
    expect(values.slice(3, 6)).toEqual([null, null, null]);
  });

  it("update that changes the phone writes all three; clearing it nulls all three", async () => {
    await updateLeadForTenant(user, "lead-1", { phone: "+44 20 7946 0958" });
    expect(writes().at(-1)![1]).toEqual(expect.arrayContaining(["+442079460958", "44", "2079460958"]));
    await updateLeadForTenant(user, "lead-1", { phone: "" });
    const [sql, values] = writes().at(-1)!;
    expect(String(sql)).toMatch(/"phoneCountryCode" = \$\d+/);
    expect(String(sql)).toMatch(/"phoneReviewReason" = \$\d+/);
    expect(values.filter((value: unknown) => value === null).length).toBeGreaterThanOrEqual(3);
  });

  it("an update without a phone leaves the parts alone", async () => {
    await updateLeadForTenant(user, "lead-1", { company: "Acme" });
    expect(String(writes().at(-1)![0])).not.toMatch(/"phoneCountryCode" =/);
  });

  it("an invalid phone is refused before any write", async () => {
    await expect(updateLeadForTenant(user, "lead-1", { phone: "not a phone" })).rejects.toThrow();
    expect(writes()).toHaveLength(0);
  });

  it("responses never carry the parts and keep the stored E.164", async () => {
    expect(stripPhoneParts({ id: "l", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }))
      .toEqual({ id: "l", phone: "+919876543210" });
    queryOneMock.mockImplementation(async (sql: string) => /^\s*update "Lead"/.test(String(sql))
      ? { ...existingRow, phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }
      : String(sql).includes('from "Lead"') ? { ...existingRow } : null);
    const result: any = await updateLeadForTenant(user, "lead-1", { phone: "9876543210" });
    expect(result.phone).toBe("+919876543210");
    expect(result).not.toHaveProperty("phoneCountryCode");
    expect(result).not.toHaveProperty("phoneNational");
  });
});
