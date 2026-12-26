import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();

vi.mock("@/lib/db/query", () => ({
  query: queryMock,
  queryOne: vi.fn(),
  execute: vi.fn(),
}));

// Cases and applications are found by their own lists' search, with those lists' access rules.
const modules = vi.hoisted(() => ({ on: new Set<string>() }));
const listCases = vi.hoisted(() => vi.fn());
const listApplications = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<object>()), isModuleEnabledForTenant: vi.fn(async (_tenant: string, key: string) => modules.on.has(key)) }));
vi.mock("@/lib/repositories/cases-postgres", async (original) => ({ ...(await original<object>()), listCasesForTenant: listCases }));
vi.mock("@/lib/repositories/applications-postgres", async (original) => ({ ...(await original<object>()), listApplications }));

// Partner results link to an admin-only page, so only admins get them.
const TENANT_USER = { id: "user-1", tenantId: "tenant-1", isTenantAdmin: true };
const OWN_RECORDS_USER = { id: "user-2", tenantId: "tenant-1", role: { permissions: { recordAccess: "OWN" } } };

describe("searchTenantData", () => {
  beforeEach(() => {
    queryMock.mockReset();
    modules.on.clear();
    listCases.mockReset().mockResolvedValue({ data: [{ id: "case-1", caseNumber: 12, subject: "Fee receipt", requesterName: "Asha" }] });
    listApplications.mockReset().mockResolvedValue({ data: [{ id: "app-1", applicationNumber: "APP-7", applicantName: "Asha", programName: "MBA", universityName: "North" }] });
  });

  it("returns empty groups for every module without querying the database on a blank term", async () => {
    const { searchTenantData } = await import("@/lib/server/crm");
    const results = await searchTenantData(TENANT_USER, "   ");

    expect(results).toEqual({ leads: [], opportunities: [], activities: [], tasks: [], partners: [], cases: [], applications: [] });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("searches leads, opportunities, activities, tasks, and partners in parallel and maps friendly fields", async () => {
    queryMock
      .mockResolvedValueOnce([{ id: "lead-1", name: "Ada Lovelace", company: "Acme", email: "ada@acme.com", phone: "+91 98765 43210" }])
      .mockResolvedValueOnce([{ id: "opp-1", title: "Acme Renewal", amount: "5000", leadName: "Ada Lovelace" }])
      .mockResolvedValueOnce([{ id: "act-1", notes: "Called Acme about renewal", leadId: "lead-1", opportunityId: null }])
      .mockResolvedValueOnce([{ id: "task-1", title: "Follow up with Acme" }])
      .mockResolvedValueOnce([{ id: "partner-1", legalBusinessName: "Acme Partners LLC", name: "Grace Hopper", email: "grace@acme.com" }]);

    const { searchTenantData } = await import("@/lib/server/crm");
    const results = await searchTenantData(TENANT_USER, "acme");

    expect(results.leads).toEqual([{ id: "lead-1", type: "lead", name: "Ada Lovelace", company: "Acme", email: "ada@acme.com", phone: "+91 98765 43210", phoneReviewReason: null }]);
    expect(results.opportunities).toEqual([{ id: "opp-1", type: "opportunity", title: "Acme Renewal", amount: 5000, leadName: "Ada Lovelace" }]);
    expect(results.activities).toEqual([{ id: "act-1", type: "activity", notes: "Called Acme about renewal", leadId: "lead-1", opportunityId: null }]);
    expect(results.tasks).toEqual([{ id: "task-1", type: "task", title: "Follow up with Acme" }]);
    expect(results.partners).toEqual([{ id: "partner-1", type: "partner", name: "Grace Hopper", company: "Acme Partners LLC" }]);

    // Every query must stay tenant-scoped -- the tenant id is always the second bound param.
    expect(queryMock).toHaveBeenCalledTimes(5);
    queryMock.mock.calls.forEach((call) => {
      expect(call[1]).toEqual(["%acme%", "tenant-1"]);
    });
  });

  it("falls back to the partner's legal business name when the linked user has no name", async () => {
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "partner-1", legalBusinessName: "Acme Partners LLC", name: null, email: "grace@acme.com" }]);

    const { searchTenantData } = await import("@/lib/server/crm");
    const results = await searchTenantData(TENANT_USER, "acme");

    expect(results.partners).toEqual([{ id: "partner-1", type: "partner", name: "Acme Partners LLC", company: "Acme Partners LLC" }]);
  });

  it("finds cases and applications where the module is on, never for a partner", async () => {
    queryMock.mockResolvedValue([]);
    modules.on = new Set(["SERVICE_DESK", "PRODUCT_CATALOG"]);
    const { searchTenantData } = await import("@/lib/server/crm");
    const found = await searchTenantData(TENANT_USER, "asha");
    expect(found.cases.map((item) => item.id)).toEqual(["case-1"]);
    expect(found.applications.map((item) => item.id)).toEqual(["app-1"]);
    expect(listCases).toHaveBeenCalledWith(TENANT_USER, expect.objectContaining({ q: "asha" }));

    const partner = await searchTenantData({ id: "p", tenantId: "tenant-1", isPartner: true, role: { permissions: { isPartnerRole: true } } } as any, "asha");
    expect([partner.cases, partner.applications]).toEqual([[], []]);
    modules.on.clear();
    const off = await searchTenantData(TENANT_USER, "asha");
    expect([off.cases, off.applications]).toEqual([[], []]);
  });

  it("applies record access for an Own-records user and leaves partners out", async () => {
    queryMock.mockResolvedValue([]);

    const { searchTenantData } = await import("@/lib/server/crm");
    const results = await searchTenantData(OWN_RECORDS_USER, "acme");

    expect(results.partners).toEqual([]);
    expect(queryMock).toHaveBeenCalledTimes(4);
    const [leadCall, opportunityCall, activityCall, taskCall] = queryMock.mock.calls;
    expect(leadCall[0]).toContain('"mergedIntoId" is null');
    expect(leadCall[0]).toContain('"ownerId" = $3');
    expect(leadCall[1]).toEqual(["%acme%", "tenant-1", "user-2"]);
    expect(opportunityCall[0]).toContain('"ownerId" = $3');
    expect(activityCall[0]).toContain('scope_l');
    expect(taskCall[0]).toContain('"ownerId" = $3');
    expect(taskCall[1]).toEqual(["%acme%", "tenant-1", "user-2"]);
  });
});
