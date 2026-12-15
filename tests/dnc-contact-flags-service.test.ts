import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision 14 Dec 2026 (Q5): single and bulk updates of the do-not-contact flags. Field-level
// permissions (leads module) decide what can change; records the user can't see are skipped; opportunities
// update their linked leads, deduped; batches of 200, one transaction each; history rows per lead + flag and
// AuditLog per batch (bulk) or per lead (single); clearing Do not Email resets the person's unsubscribe.
type Lead = { id: string; email: string | null; doNotEmail: boolean; doNotCall: boolean; doNotSms: boolean; doNotWhatsapp: boolean };
const db = vi.hoisted(() => ({
  leads: new Map<string, Lead>(),
  visibleLeads: new Set<string>(),
  opportunities: new Map<string, string | null>(),
  visibleOpportunities: new Set<string>(),
  transactions: 0,
  history: [] as Array<{ leadId: string; flag: string; newValue: boolean; source: string; actorKind: string; actorUserId: string | null; viaType: string | null; viaId: string | null; batchId: string | null }>,
  resolveSql: [] as string[],
}));
const audit = vi.hoisted(() => ({ writeAuditRow: vi.fn(async (..._args: unknown[]) => "audit-1") }));
const prefs = vi.hoisted(() => ({ resetRecipientOptOutsForAddress: vi.fn(async (..._args: unknown[]) => 1) }));
const flags = vi.hoisted(() => ({ opportunitiesEnabled: true }));
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/server/comm-preferences", () => prefs);
vi.mock("@/lib/server/entitlements", () => ({ isFeatureEnabledForTenant: vi.fn(async () => flags.opportunitiesEnabled) }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, values: unknown[]) => {
    db.resolveSql.push(sql);
    const ids = values[1] as string[];
    if (sql.includes(`from "Lead" r`)) return ids.filter(id => db.visibleLeads.has(id) && db.leads.has(id)).map(id => ({ id, leadId: id }));
    return ids.filter(id => db.visibleOpportunities.has(id) && db.opportunities.has(id)).map(id => ({ id, leadId: db.opportunities.get(id) }));
  }),
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (_ctx: unknown, work: (tx: unknown) => unknown) => {
    db.transactions += 1;
    return work({
      query: async (sql: string, values: unknown[] = []) => {
        if (sql.includes(`from "Lead"`) && sql.includes("for update")) return { rows: (values[1] as string[]).map(id => db.leads.get(id)).filter(Boolean) };
        if (sql.startsWith(`update "Lead" set`)) {
          const columns = [...sql.matchAll(/"(doNotEmail|doNotCall|doNotSms|doNotWhatsapp)" = \$(\d+)/g)];
          for (const id of values[1] as string[]) for (const [, column, index] of columns) (db.leads.get(id) as any)[column] = values[Number(index) - 1];
          return { rows: [], rowCount: (values[1] as string[]).length };
        }
        if (sql.includes(`insert into "LeadContactFlagChange"`)) {
          (values[9] as string[]).forEach((leadId, index) => db.history.push({
            leadId, flag: (values[10] as string[])[index], newValue: (values[12] as boolean[])[index], source: String(values[1]), actorKind: String(values[2]),
            actorUserId: values[3] as string | null, viaType: values[4] as string | null, viaId: values[5] as string | null, batchId: values[7] as string | null,
          }));
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    });
  },
}));

const lead = (id: string, over: Partial<Lead> = {}): Lead => ({ id, email: `${id}@example.com`, doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false, ...over });
const user = (fieldPermissions: Record<string, string> = {}) => ({ id: "u1", tenantId: "t1", role: { permissions: { fieldPermissions: { leads: fieldPermissions } } } });

beforeEach(() => {
  db.leads = new Map(["l1", "l2", "l3", "l4"].map(id => [id, lead(id)]));
  db.visibleLeads = new Set(["l1", "l2", "l3"]);
  db.opportunities = new Map([["o1", "l1"], ["o2", "l1"], ["o3", "l2"], ["o4", null], ["o5", "l4"]]);
  db.visibleOpportunities = new Set(["o1", "o2", "o3", "o4"]);
  db.transactions = 0;
  db.history = [];
  db.resolveSql = [];
  flags.opportunitiesEnabled = true;
  audit.writeAuditRow.mockClear();
  prefs.resetRecipientOptOutsForAddress.mockClear();
});

describe("bulk update in Manage Leads", () => {
  it("sets the flags on visible leads, reports invisible ones, counts unchanged ones; history per lead + flag; one AuditLog per batch", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    db.leads.get("l2")!.doNotSms = true;
    db.leads.get("l2")!.doNotEmail = true;
    const result = await updateContactFlags(user(), { entityType: "LEAD", ids: ["l1", "l2", "l4", "nope", "l1"], changes: { doNotEmail: true, doNotSms: true }, mode: "bulk" });
    expect(result).toEqual({ requested: 4, updated: 1, unchanged: 1, leadsUpdated: 1, skipped: [{ id: "l4", reason: "NOT_FOUND" }, { id: "nope", reason: "NOT_FOUND" }] });
    expect(db.leads.get("l1")).toMatchObject({ doNotEmail: true, doNotSms: true });
    expect(db.leads.get("l4")).toMatchObject({ doNotEmail: false });
    expect(db.history.map(row => [row.leadId, row.flag, row.newValue, row.source, row.actorKind, row.actorUserId, row.viaType])).toEqual([
      ["l1", "doNotEmail", true, "BULK", "USER", "u1", "LEAD"], ["l1", "doNotSms", true, "BULK", "USER", "u1", "LEAD"],
    ]);
    expect(audit.writeAuditRow).toHaveBeenCalledTimes(1);
    expect(audit.writeAuditRow.mock.calls[0][1]).toMatchObject({ action: "BULK_UPDATE", entityType: "LEAD_CONTACT_FLAGS", after: { changes: { doNotEmail: true, doNotSms: true }, via: "LEAD", leadIds: ["l1"] } });
    // Record access is the lists' own: the resolve query is scoped to the workspace and not-merged records.
    expect(db.resolveSql[0]).toContain(`r."mergedIntoId" is null`);
  });

  it("a flag the user can't edit (read-only or hidden) skips every record, reported per record; nothing is written", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    for (const access of ["readonly", "hidden"]) {
      const result = await updateContactFlags(user({ doNotCall: access }), { entityType: "LEAD", ids: ["l1", "l2"], changes: { doNotEmail: true, doNotCall: true }, mode: "bulk" });
      expect(result).toEqual({ requested: 2, updated: 0, unchanged: 0, leadsUpdated: 0, skipped: [{ id: "l1", reason: "FIELD_NOT_EDITABLE" }, { id: "l2", reason: "FIELD_NOT_EDITABLE" }] });
    }
    expect(db.transactions).toBe(0);
    expect(db.history).toHaveLength(0);
    // Other flags stay editable for this user.
    const allowed = await updateContactFlags(user({ doNotCall: "readonly" }), { entityType: "LEAD", ids: ["l1"], changes: { doNotEmail: true }, mode: "bulk" });
    expect(allowed.updated).toBe(1);
  });

  it("writes in batches of 200, one transaction and one AuditLog row each", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    const ids = Array.from({ length: 450 }, (_, index) => `b${index}`);
    for (const id of ids) { db.leads.set(id, lead(id)); db.visibleLeads.add(id); }
    const result = await updateContactFlags(user(), { entityType: "LEAD", ids, changes: { doNotWhatsapp: true }, mode: "bulk" });
    expect(result).toMatchObject({ requested: 450, updated: 450, leadsUpdated: 450, skipped: [] });
    expect(db.transactions).toBe(3);
    expect(audit.writeAuditRow).toHaveBeenCalledTimes(3);
    expect(new Set(db.history.map(row => row.batchId)).size).toBe(3);
  });

  it("clearing Do not Email resets the person's own unsubscribe of each lead's address; setting it doesn't", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    db.leads.get("l1")!.doNotEmail = true;
    await updateContactFlags(user(), { entityType: "LEAD", ids: ["l1", "l2"], changes: { doNotEmail: false }, mode: "bulk" });
    expect(prefs.resetRecipientOptOutsForAddress).toHaveBeenCalledTimes(1);
    expect(prefs.resetRecipientOptOutsForAddress.mock.calls[0]).toEqual([expect.anything(), "t1", "l1@example.com", "u1"]);
    await updateContactFlags(user(), { entityType: "LEAD", ids: ["l2"], changes: { doNotEmail: true }, mode: "bulk" });
    expect(prefs.resetRecipientOptOutsForAddress).toHaveBeenCalledTimes(1);
  });

  it("refuses bad input with stable codes", async () => {
    const { updateContactFlags, ContactFlagError } = await import("@/lib/server/contact-flags-service");
    await expect(updateContactFlags(user(), { entityType: "LEAD", ids: [], changes: { doNotEmail: true }, mode: "bulk" })).rejects.toMatchObject({ code: "IDS_REQUIRED" });
    await expect(updateContactFlags(user(), { entityType: "LEAD", ids: ["l1"], changes: { doNotEmail: "yes" }, mode: "bulk" })).rejects.toMatchObject({ code: "FLAGS_INVALID" });
    await expect(updateContactFlags(user(), { entityType: "LEAD", ids: ["l1"], changes: {}, mode: "bulk" })).rejects.toMatchObject({ code: "FLAGS_EMPTY" });
    await expect(updateContactFlags(user(), { entityType: "LEAD", ids: Array.from({ length: 5001 }, (_, i) => `x${i}`), changes: { doNotEmail: true }, mode: "bulk" })).rejects.toBeInstanceOf(ContactFlagError);
    await expect(updateContactFlags({ id: "u1", tenantId: null }, { entityType: "LEAD", ids: ["l1"], changes: { doNotEmail: true }, mode: "bulk" })).rejects.toMatchObject({ code: "TENANT_CONTEXT_REQUIRED" });
  });
});

describe("bulk update in Manage Opportunities: the linked leads change", () => {
  it("dedupes opportunities to their leads, skips invisible ones and ones without a lead", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    const result = await updateContactFlags(user(), { entityType: "OPPORTUNITY", ids: ["o1", "o2", "o3", "o4", "o5"], changes: { doNotCall: true }, mode: "bulk" });
    expect(result).toEqual({ requested: 5, updated: 3, unchanged: 0, leadsUpdated: 2, skipped: [{ id: "o4", reason: "NO_LINKED_LEAD" }, { id: "o5", reason: "NOT_FOUND" }] });
    expect(db.leads.get("l1")!.doNotCall).toBe(true);
    expect(db.leads.get("l2")!.doNotCall).toBe(true);
    expect(db.leads.get("l4")!.doNotCall).toBe(false);
    // One history row per lead (not per opportunity), recorded as changed through the first opportunity.
    expect(db.history.map(row => [row.leadId, row.viaType, row.viaId])).toEqual([["l1", "OPPORTUNITY", "o1"], ["l2", "OPPORTUNITY", "o3"]]);
    expect(db.resolveSql[0]).toContain(`from "Opportunity" r left join "Lead" l`);
  });
  it("is refused when Opportunities is switched off for the workspace", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    flags.opportunitiesEnabled = false;
    await expect(updateContactFlags(user(), { entityType: "OPPORTUNITY", ids: ["o1"], changes: { doNotCall: true }, mode: "bulk" })).rejects.toMatchObject({ code: "OPPORTUNITIES_DISABLED" });
  });
});

describe("single change from the lead / opportunity card", () => {
  it("writes a per-lead AuditLog row (History tab) and a USER history row", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    const result = await updateContactFlags(user(), { entityType: "OPPORTUNITY", ids: ["o3"], changes: { doNotEmail: true }, mode: "single" });
    expect(result).toMatchObject({ updated: 1, leadsUpdated: 1, skipped: [] });
    expect(audit.writeAuditRow.mock.calls[0][1]).toMatchObject({ action: "UPDATE", entityType: "LEAD", entityId: "l2", before: { doNotEmail: false }, after: { doNotEmail: true } });
    expect(db.history[0]).toMatchObject({ leadId: "l2", source: "USER", viaType: "OPPORTUNITY", viaId: "o3" });
  });
  it("a read-only flag or an invisible record is an error (not a skip) for a single change", async () => {
    const { updateContactFlags } = await import("@/lib/server/contact-flags-service");
    await expect(updateContactFlags(user({ doNotEmail: "readonly" }), { entityType: "LEAD", ids: ["l1"], changes: { doNotEmail: true }, mode: "single" })).rejects.toMatchObject({ code: "FIELD_NOT_EDITABLE" });
    await expect(updateContactFlags(user(), { entityType: "LEAD", ids: ["l4"], changes: { doNotEmail: true }, mode: "single" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("flagAccessFor reads the field-level permissions (missing = editable)", async () => {
    const { flagAccessFor } = await import("@/lib/server/contact-flags-service");
    expect(flagAccessFor(user({ doNotSms: "hidden", doNotCall: "readonly" }))).toEqual({ doNotEmail: "editable", doNotCall: "readonly", doNotSms: "hidden", doNotWhatsapp: "editable" });
  });
});
