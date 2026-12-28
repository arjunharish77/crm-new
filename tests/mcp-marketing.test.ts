import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { addUp, mayUseMarketingResults, threeMonthsBefore } from "@/lib/server/mcp/marketing";
import { marketingModule } from "@/mcp/modules/marketing";

const row = (source: string, campaign: string, leads: number, wonOpportunities: number, wonValue = 0) => ({ source, campaign, leads, leadsWithOpportunity: 0, convertedLeads: 0, opportunities: wonOpportunities, wonOpportunities, lostOpportunities: 0, wonValue });
const user = (permissions: Record<string, unknown>, more = {}) => ({ id: "u", tenantId: "t", role: { permissions }, permissionTemplates: [], features: {}, moduleEntitlements: {}, moduleAvailability: {}, ...more }) as never;

describe("marketing results for AI apps", () => {
  it("looks back three months, also from the end of a long month", () => {
    expect([threeMonthsBefore("2026-12-28"), threeMonthsBefore("2026-12-31"), threeMonthsBefore("2026-05-31"), threeMonthsBefore("2027-01-15")]).toEqual(["2026-09-28", "2026-09-30", "2026-02-28", "2026-10-15"]);
  });

  it("adds the report's rows up by source and by campaign, most admissions first", () => {
    const rows = [row("Website", "Spring", 10, 1, 100), row("Website", "Unknown", 5, 1, 50), row("Referral", "Spring", 2, 3, 10)];
    expect(addUp(rows, "source").map((item) => [item.name, item.leads, item.wonOpportunities, item.wonValue])).toEqual([["Referral", 2, 3, 10], ["Website", 15, 2, 150]]);
    expect(addUp(rows, "campaign").map((item) => [item.name, item.wonOpportunities])).toEqual([["Spring", 4], ["Unknown", 1]]);
  });

  it("is for the people who can open the reports behind it", () => {
    expect(mayUseMarketingResults(user({ recordAccess: "ALL" }))).toBe(true);
    expect(mayUseMarketingResults(user({ recordAccess: "OWN" }, { hasReports: true }))).toBe(true);
    expect(mayUseMarketingResults(user({ recordAccess: "OWN" }))).toBe(false);
    expect(mayUseMarketingResults(user({ recordAccess: "ALL", modules: { reports: "none" } }))).toBe(false);
    expect(mayUseMarketingResults(user({ isPartnerRole: true, recordAccess: "ALL" }))).toBe(false);
  });

  it("is one tool that only reads", () => {
    const [tool, ...rest] = marketingModule.tools;
    expect([tool.name, tool.level, rest.length]).toEqual(["marketing_results", "read", 0]);
    for (const wrong of [{}, { by: "journey" }, { by: "source", limit: 500 }, { by: "source", report: "x" }]) expect(tool.input.safeParse(wrong).success).toBe(false);
  });
});
