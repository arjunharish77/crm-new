import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  widget: vi.fn(), widgets: vi.fn(), tabs: vi.fn(), query: vi.fn(), payoutAccess: vi.fn(), renderTab: vi.fn(),
  rep: vi.fn(), impact: vi.fn(), commission: vi.fn(), quality: vi.fn(), sla: vi.fn(), stats: vi.fn(),
}));
vi.mock("@/lib/repositories/reports-dashboards-postgres", () => ({ getDashboardWidgetForTenant: mocks.widget, listDashboardWidgetsForTenant: mocks.widgets }));
vi.mock("@/lib/repositories/dashboard-tabs-postgres", () => ({ listDashboardTabsForTenant: mocks.tabs }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), query: mocks.query, queryOne: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/server/entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/entitlements")>()), assertFeatureEnabled: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/payouts", () => ({ canCurrentUserAccessPayoutModule: mocks.payoutAccess }));
vi.mock("@/lib/repositories/opportunities-postgres", async (original) => ({ ...(await original<typeof import("@/lib/repositories/opportunities-postgres")>()), getOpportunityStatsForTenant: mocks.stats }));
const real = vi.hoisted(() => ({ calculate: null as any }));
vi.mock("@/lib/server/inbuilt-reports", () => ({
  calculateCommissionPayoutSummaryReport: (...args: unknown[]) => real.calculate(...args),
  getRepPerformanceReportForTenant: mocks.rep, getReassignmentImpactReportForTenant: mocks.impact, getCommissionPayoutSummaryReportForTenant: mocks.commission,
  getDataQualityReportForTenant: mocks.quality, getSlaResponseBreachReportForTenant: mocks.sla,
}));

import { presentWidget, widgetFigure } from "@/lib/report-widget";
import { exportDashboardTabPdfForTenant, getDashboardWidgetDataForTenant } from "@/lib/server/crm";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import * as reportPdf from "@/lib/server/report-pdf";
import { printedWidget } from "@/lib/server/widget-print";

const staff = { id: "user-1", tenantId: "tenant-1" };
const partner: any = { id: "partner-1", tenantId: "tenant-1", name: "Asha", isPartner: true, role: { permissions: { isPartnerRole: true, recordAccess: "OWN" } } };
const data = (user: any, type: string, config: object) => { mocks.widget.mockResolvedValue({ id: "w", type, config }); return getDashboardWidgetDataForTenant(user, "w") as Promise<any>; };

beforeAll(async () => { real.calculate = (await vi.importActual<typeof import("@/lib/server/inbuilt-reports")>("@/lib/server/inbuilt-reports")).calculateCommissionPayoutSummaryReport; });
beforeEach(() => { Object.values(mocks).forEach((mock) => mock.mockReset()); mocks.query.mockResolvedValue([]); mocks.payoutAccess.mockResolvedValue(true); });

describe("report widgets", () => {
  it("My conversion is one rate, never several people's added together", async () => {
    mocks.rep.mockResolvedValue({ rows: [{ repName: "A", leadsOwned: 10, convertedLeads: 8, conversionRate: 0.8 }, { repName: "B", leadsOwned: 10, convertedLeads: 7, conversionRate: 0.7 }] });
    const config = { reportKey: "rep_performance", metric: "conversionRate" };
    const value = await data(staff, "STAT", config);
    expect(value).toBe(0.75);
    expect(widgetFigure(config, value)).toBe("75%");
  });

  it("the seeded Reassignment Impact charts a share as a share, and a missing one as missing", async () => {
    mocks.impact.mockResolvedValue({ totals: {}, rows: [{ bucket: "Once", leads: 4, convertedLeads: 1, wonConversionRate: 0.25 }, { bucket: "Twice", leads: 2, convertedLeads: 1, wonConversionRate: 0.5 }, { bucket: "More", leads: 0, wonConversionRate: null }] });
    const config = { reportKey: "reassignment_impact", metric: "wonConversionRate" };
    const rows = await data(staff, "BAR", config);
    expect(rows[2].value).toBeNull();
    const content: any = presentWidget({ type: "BAR", title: "Reassignment Impact", config }, rows);
    expect(content.chart.type).toBe("rate");
    expect(content.chart.rows.map((row: any) => row.value)).toEqual([0.25, 0.5, null]);
  });

  it("a number with no honest total is null, not 0 or a list", async () => {
    mocks.quality.mockResolvedValue({ totals: { staleLeads: 3 }, issues: [{ label: "Old", count: 3 }] });
    expect(await data(staff, "STAT", { reportKey: "data_quality", metric: "issues" })).toBeNull();
    expect(await data(staff, "STAT", { reportKey: "data_quality", metric: "totals.staleLeads" })).toBe(3);
    mocks.sla.mockResolvedValue({ totals: { totalLeads: 0 }, rows: [] });
    expect(await data(staff, "STAT", { reportKey: "sla_response_breaches", metric: "breachRate" })).toBeNull();
  });

  it("funnel stages carry their own won and lost settings", async () => {
    mocks.stats.mockResolvedValue([{ stage: "Parked", count: 2, value: 0, isWon: false, isClosed: true, isLost: true }, { stage: "Lost property desk", count: 1, value: 0, isWon: false, isClosed: false, isLost: false }]);
    const rows = await data(staff, "FUNNEL", {});
    expect(rows[0]).toMatchObject({ stage: "Parked", isLost: true });
    expect(presentWidget({ type: "FUNNEL", title: "Funnel" }, rows)).toMatchObject({ kind: "funnel", lost: 2, chart: { rows: [{ label: "Lost property desk", reached: 1 }] } });
  });
});

describe("a dashboard's filters and limits", () => {
  const chosen = { from: "2026-12-01", to: "2026-12-07", ownerIds: ["user-2"], teamId: null } as any;

  it("gives a report only the filters it follows", async () => {
    mocks.rep.mockResolvedValue({ rows: [] });
    mocks.widget.mockResolvedValue({ id: "w", type: "STAT", config: { reportKey: "rep_performance", metric: "leadsOwned" } });
    await getDashboardWidgetDataForTenant(staff, "w", null, chosen);
    expect(mocks.rep.mock.calls[0][1]).toMatchObject(chosen);
    mocks.commission.mockResolvedValue({ rows: [], totals: {} });
    mocks.widget.mockResolvedValue({ id: "w", type: "BAR", config: { reportKey: "commission_payout_summary", metric: "netCommission" } });
    await getDashboardWidgetDataForTenant(staff, "w", null, chosen);
    expect(JSON.stringify(mocks.commission.mock.calls[0])).not.toMatch(/2026-12-01|user-2/);
  });

  it("doesn't read the records of a switched-off module", async () => {
    await expect(data({ ...staff, moduleEntitlements: { OPPORTUNITIES: "DISABLED" } }, "FUNNEL", {})).rejects.toMatchObject({ userMessage: "Opportunities are switched off in this workspace." });
    expect(mocks.stats).not.toHaveBeenCalled();
  });

  it("gives up on a widget after 15 seconds", async () => {
    vi.useFakeTimers();
    try {
      mocks.rep.mockReturnValue(new Promise(() => undefined));
      const expectation = expect(data(staff, "STAT", { reportKey: "rep_performance", metric: "leadsOwned" })).rejects.toThrow("WIDGET_TIMEOUT");
      await vi.advanceTimersByTimeAsync(15_000);
      await expectation;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a partner's own commission widget", () => {
  const rowsFor = (sql: string) => {
    if (sql.includes('"CommissionLedger"')) return [{ id: "l1", partnerId: "partner-1", entryType: "EARNED", commissionAmount: "500" }];
    if (sql.includes('"Payout"')) return [{ id: "p1", partnerId: "partner-1", totalCommissionAmount: "500", status: "PAID" }];
    if (sql.includes('"PartnerProfile"')) return [{ id: "pp1", userId: "partner-1", legalBusinessName: "Asha Consulting" }];
    return [];
  };

  it("reads only the signed-in partner's rows and never the workspace report", async () => {
    mocks.query.mockImplementation(async (sql: string) => rowsFor(sql));
    expect(await data(partner, "STAT", { reportKey: "commission_payout_summary", metric: "totals.netCommission" })).toBe(500);
    expect(mocks.commission).not.toHaveBeenCalled();
    const personal = mocks.query.mock.calls.filter(([sql]) => /"(CommissionLedger|Payout|PartnerInvoice|PartnerProfile)"/.test(sql));
    expect(personal).toHaveLength(4);
    for (const [sql, values] of personal) {
      expect(sql).toMatch(/"tenantId" = \$1 and "(partnerId|userId)" = \$2/);
      expect(values).toEqual(["tenant-1", "partner-1"]);
    }
  });

  it("is refused when the workspace doesn't show payouts to this partner", async () => {
    mocks.payoutAccess.mockResolvedValue(false);
    await expect(data(partner, "STAT", { reportKey: "commission_payout_summary", metric: "totals.netCommission" })).rejects.toBeInstanceOf(AccessDeniedError);
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('"CommissionLedger"'))).toBe(false);
  });

  it("staff still go through the report and its access rule", async () => {
    mocks.commission.mockRejectedValue(new AccessDeniedError("no"));
    await expect(data(staff, "STAT", { reportKey: "commission_payout_summary", metric: "totals.netCommission" })).rejects.toBeInstanceOf(AccessDeniedError);
  });
});

describe("dashboard PDF", () => {
  const setUp = () => {
    mocks.tabs.mockResolvedValue([{ id: "t", name: "Main", isDefault: true }]);
    const widgets = [{ id: "ok", title: "Conversion", type: "STAT", config: { reportKey: "rep_performance", metric: "conversionRate" }, tabId: "t" }, { id: "no", title: "Commission", type: "STAT", config: { reportKey: "commission_payout_summary", metric: "totals.netCommission" }, tabId: "t" }];
    mocks.widgets.mockResolvedValue(widgets);
    mocks.widget.mockImplementation(async (_: unknown, id: string) => widgets.find((item) => item.id === id));
    mocks.rep.mockResolvedValue({ rows: [{ leadsOwned: 4, convertedLeads: 1 }] });
  };

  it("keeps the other widgets when one isn't available to the person", async () => {
    setUp();
    mocks.commission.mockRejectedValue(new AccessDeniedError("no"));
    const render = vi.spyOn(reportPdf, "renderDashboardTabPdf");
    const result = await exportDashboardTabPdfForTenant(staff, "t");
    expect(result.buffer.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(render.mock.calls[0][0].widgets).toMatchObject([{ title: "Conversion", data: 0.25 }, { title: "Commission", data: null, unavailable: true }]);
    render.mockRestore();
  });

  it("still fails on a real error", async () => {
    setUp();
    // One widget: vitest gives the real module to the second of two imports made at the same moment.
    mocks.widgets.mockResolvedValue([{ id: "no", title: "Commission", type: "STAT", config: {}, tabId: "t" }]);
    mocks.commission.mockRejectedValue(new Error("connection lost"));
    await expect(exportDashboardTabPdfForTenant(staff, "t")).rejects.toThrow("connection lost");
  });

  it("prints what the screen shows: shares, names and days in words, no keys or ids", () => {
    const print = (type: string, config: object | null, value: unknown) => printedWidget({ title: "W", type, config, data: value }, "Asia/Dubai");
    expect(print("STAT", { reportKey: "rep_performance", metric: "conversionRate" }, 0.25)).toEqual({ text: "25%" });
    expect(print("STAT", { reportKey: "rep_performance", metric: "conversionRate" }, null)).toEqual({ text: "—" });
    expect(print("BAR", { module: "LEADS", groupBy: "status" }, [{ group: "NOT_INTERESTED", value: 2 }, { group: "NEW", value: 1 }])).toEqual({ columns: ["Group", "Leads"], rows: [["Not interested", "2"], ["New", "1"]] });
    expect(print("SANKEY", null, { nodes: [{ name: "Website" }, { name: "Enrolled" }], links: [{ source: 0, target: 1, value: 3 }] })).toEqual({ columns: ["Source", "Stage", "Opportunities"], rows: [["Website", "Enrolled", "3"]] });
    // 21:00 UTC on 9 Dec is 10 Dec in Dubai.
    expect(print("TABLE", null, [{ id: "x", name: "Asha", createdAt: "2026-12-09T21:00:00Z" }])).toMatchObject({ rows: [["Asha", "10/12/2026"]] });
    expect(print("PIVOT", null, { rowLabels: ["Website"], columnLabels: ["NEW"], cells: { Website: { NEW: 2 } } })).toEqual({ columns: ["Group", "New"], rows: [["Website", "2"]] });
  });
});
