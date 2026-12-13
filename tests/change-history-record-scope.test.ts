import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneSettings: async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" }) }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ listLeadStatusesForTenant: async () => [] }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: async () => [] }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ listActivityTypesForTenant: async () => [] }));

import { CANT_OPEN_LEAD, CANT_OPEN_OPPORTUNITY, loadHistoryContext, toChangeEntry, type AuditRowLike } from "@/lib/server/change-history";

const ownViewer = { id: "rep-1", tenantId: "t1", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } };
const row = (over: Partial<AuditRowLike>): AuditRowLike => ({
  id: "r1", action: "UPDATE", entityType: "ACTIVITY", entityId: "a1", before: null, after: null, diff: null, metadata: null, userId: null, createdAt: "2026-12-03T08:30:00.000Z", ...over,
});

beforeEach(() => {
  db.query.mockReset();
  db.query.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes('from "Lead"')) {
      // The scope clause must be part of the query for an OWN viewer.
      expect(sql).toContain('"ownerId"');
      expect(values).toContain("rep-1");
      return [{ id: "lead-mine", name: "Asha", canOpen: true }, { id: "lead-theirs", name: "Secret Lead", canOpen: false }];
    }
    if (sql.includes('from "Opportunity"')) return [{ id: "opp-theirs", name: "Secret Deal", canOpen: false }];
    return [];
  });
});

describe("history names of linked records", () => {
  it("never loads the name of a record the viewer can't open", async () => {
    const ctx = await loadHistoryContext(ownViewer, [row({ diff: { leadId: { before: "lead-mine", after: "lead-theirs" } } })], { recordIds: ["opp-theirs"] });
    expect(ctx.records.get("lead-mine")).toBe("Asha");
    expect(ctx.records.has("lead-theirs")).toBe(false);
    expect(ctx.hiddenRecords.has("lead-theirs")).toBe(true);
    expect(ctx.hiddenRecords.has("opp-theirs")).toBe(true);
    expect(JSON.stringify([...ctx.records.values()])).not.toContain("Secret");
  });

  it("shows a neutral label for a changed link and for a merge", async () => {
    const ctx = await loadHistoryContext(ownViewer, [], { recordIds: ["lead-theirs", "opp-theirs"] });
    const linked = toChangeEntry(row({ entityType: "ACTIVITY", diff: { leadId: { before: null, after: "lead-theirs" } } }), ctx, { type: "ACTIVITY", typeId: null });
    expect(JSON.stringify(linked)).toContain(CANT_OPEN_LEAD);
    expect(JSON.stringify(linked)).not.toContain("Secret Lead");
    const merged = toChangeEntry(row({ entityType: "LEAD", action: "MERGE", diff: { loserId: "lead-theirs" } }), ctx, { type: "LEAD", typeId: null });
    expect(JSON.stringify(merged)).toContain(CANT_OPEN_LEAD);
    expect(CANT_OPEN_OPPORTUNITY).toBe("an opportunity you can't open");
  });
});
