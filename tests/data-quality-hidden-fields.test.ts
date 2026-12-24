import { beforeEach, describe, expect, it, vi } from "vitest";

// Review 24 Dec 2026: Data quality counted masked records, so a manager whose role hides the phone
// saw every lead as "missing phone" and no duplicates by phone. The checks count the stored values;
// what goes back is counts, record ids and the names this person may see, never a hidden value.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: vi.fn(), queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: vi.fn(), jsonbParam: (value: unknown) => value }));
vi.mock("@/lib/server/crm", () => ({ listOpportunityTypesForTenant: vi.fn(async () => [{ id: "type-1", stages: [{ id: "stage-0", order: 0 }, { id: "stage-1", order: 1 }] }]) }));
vi.mock("@/lib/server/entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/entitlements")>()), assertFeatureEnabled: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/repositories/opportunities-postgres", async (original) => ({
  ...(await original<typeof import("@/lib/repositories/opportunities-postgres")>()),
  listOpportunityTypesForTenant: vi.fn(async () => [{ id: "type-1", stages: [{ id: "stage-0", order: 0 }, { id: "stage-1", order: 1 }] }]),
}));

import { calculateDataQualityReport, getDataQualityReportForTenant } from "@/lib/server/inbuilt-reports";
import { listAllLeadsForReport, listAllOpportunitiesForReport } from "@/lib/server/report-scope";

const recent = new Date().toISOString();
const LEADS = [
  { id: "l1", name: "Asha", email: "asha@example.com", phone: "+919800000001", ownerId: "u1", createdAt: recent, updatedAt: recent },
  { id: "l2", name: "Asha R", email: "other@example.com", phone: "+919800000001", ownerId: "u1", createdAt: recent, updatedAt: recent },
  { id: "l3", name: "Bina", email: null, phone: "+919800000003", ownerId: "u1", createdAt: recent, updatedAt: recent },
  { id: "l4", name: "Chitra", email: "chitra@example.com", phone: null, ownerId: "u1", createdAt: recent, updatedAt: recent },
];
const DEALS = [
  { id: "o1", title: "Asha MBA", leadId: "l1", ownerId: "u1", opportunityTypeId: "type-1", stageId: "stage-1", amount: 5000, createdAt: recent },
  { id: "o2", title: "Bina BBA", leadId: "l3", ownerId: "u1", opportunityTypeId: "type-1", stageId: "stage-1", amount: null, createdAt: recent },
];
const SECRETS = ["+919800000001", "+919800000003", "asha@example.com", "other@example.com", "chitra@example.com"];

const manager = (fieldPermissions: Record<string, Record<string, string>>): any => ({ id: "m1", tenantId: "t", role: { permissions: { recordAccess: "ALL", modules: { reports: "read" }, fieldPermissions } } });
const hides = manager({ leads: { phone: "hidden", email: "hidden", name: "hidden" }, opportunities: { amount: "hidden", title: "hidden" } });
const sees = manager({});

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "Lead"') && text.includes("email, phone")) return LEADS.map((lead) => ({ ...lead }));
    if (text.includes('from "Opportunity"') && text.includes("title")) return DEALS.map((deal) => ({ ...deal }));
    return [];
  });
  db.queryOne.mockReset().mockResolvedValue(null);
});

describe("Data quality for someone whose role hides lead fields", () => {
  it("counts missing and shared values as they are stored, the same for everyone", async () => {
    const [masked, open] = [await getDataQualityReportForTenant(hides), await getDataQualityReportForTenant(sees)];
    // 1 of 4 leads has no phone, 1 no email; l1 and l2 share a phone; 1 opportunity past the first stage has no amount.
    const expected = { totalLeads: 4, missingPhone: 1, missingEmail: 1, missingRequiredFieldLeads: 0, duplicatePhoneGroups: 1, duplicateEmailGroups: 0, duplicateLeads: 2, opportunitiesMissingStageRequiredFields: 1 };
    expect(masked.totals).toMatchObject(expected);
    expect(open.totals).toEqual(masked.totals);
    expect(masked.issues.find((issue) => issue.type === "missing_phone")!.sampleLeadIds).toEqual(["l4"]);
    expect(masked.issues.find((issue) => issue.type === "duplicate_phone")!.sampleLeadIds.sort()).toEqual(["l1", "l2"]);
  });

  it("never returns a hidden value: no phone, email, or hidden name or title anywhere in the report", async () => {
    const masked = JSON.stringify(await getDataQualityReportForTenant(hides));
    for (const secret of [...SECRETS, "Asha", "Bina", "Chitra", "MBA"]) expect(masked, secret).not.toContain(secret);
    const open = await getDataQualityReportForTenant(sees);
    for (const secret of SECRETS) expect(JSON.stringify(open), secret).not.toContain(secret);
    // Names stay for someone who may see them.
    expect(open.issues.find((issue) => issue.type === "missing_phone")!.sampleRecords).toEqual([{ id: "l4", recordType: "LEAD", name: "Chitra" }]);
    expect(open.issues.find((issue) => issue.type === "stage_required_fields")!.sampleRecords).toEqual([{ id: "o2", recordType: "OPPORTUNITY", name: "Bina BBA" }]);
  });

  it("the record lists a report shows stay masked unless stored values are asked for", async () => {
    const shown = await listAllLeadsForReport(hides);
    expect(shown.map((lead) => [lead.phone, lead.email, lead.name])).toEqual(LEADS.map(() => [null, null, null]));
    expect((await listAllLeadsForReport(hides, undefined, { stored: true })).map((lead) => lead.phone)).toEqual(LEADS.map((lead) => lead.phone));
    expect((await listAllOpportunitiesForReport(hides)).map((deal) => [deal.amount, deal.title])).toEqual(DEALS.map(() => [null, null]));
    expect((await listAllOpportunitiesForReport(hides, undefined, { stored: true })).map((deal) => deal.amount)).toEqual([5000, null]);
  });

  it("the calculation hides names by the rules it is given", () => {
    const rules = { opportunities: DEALS, opportunityTypes: [{ id: "type-1", stages: [{ id: "stage-0", order: 0 }, { id: "stage-1", order: 1 }] }] };
    const report = calculateDataQualityReport(LEADS, [], [], [], 30, new Date(), { ...rules, leadNameHidden: true, opportunityTitleHidden: (typeId) => typeId === "type-1" });
    expect(report.issues.flatMap((issue) => issue.sampleRecords).every((record) => record.name === null)).toBe(true);
    expect(report.totals.missingRequiredFieldLeads).toBe(0);
  });
});
