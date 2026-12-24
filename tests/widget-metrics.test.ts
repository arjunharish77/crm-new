import { describe, expect, it } from "vitest";
import { isNotAdditive, reportFigure, topBars, widgetBars, widgetTotal } from "@/lib/server/widget-metrics";

// Item: dashboard widgets never add rates or averages together.
describe("widget totals", () => {
  const people = [
    { repName: "A", leadsOwned: 100, convertedLeads: 10, conversionRate: 0.1, respondedLeads: 90, avgFirstResponseMinutes: 10 },
    { repName: "B", leadsOwned: 10, convertedLeads: 9, conversionRate: 0.9, respondedLeads: 10, avgFirstResponseMinutes: 110 },
    { repName: "C", leadsOwned: 0, convertedLeads: 0, conversionRate: null, respondedLeads: 0, avgFirstResponseMinutes: null },
  ];

  it("works a rate out from the counts behind it", () => {
    expect(widgetTotal("rep_performance", people, "conversionRate")).toBeCloseTo(19 / 110);
    expect(widgetTotal("sla_response_breaches", [{ totalLeads: 4, responseBreaches: 1 }, { totalLeads: 6, responseBreaches: 4 }], "breachRate")).toBe(0.5);
    const buckets = [{ leads: 90, leadsWithOpportunity: 45, convertedLeads: 9, responseBreaches: 9 }, { leads: 10, leadsWithOpportunity: 5, convertedLeads: 1, responseBreaches: 1 }];
    expect(widgetTotal("reassignment_impact", buckets, "wonConversionRate")).toBe(0.1);
    expect(widgetTotal("reassignment_impact", buckets, "opportunityConversionRate")).toBe(0.5);
    expect(widgetTotal("reassignment_impact", buckets, "responseBreachRate")).toBe(0.1);
  });

  it("weights an average by how many it covers", () => {
    expect(widgetTotal("rep_performance", people, "avgFirstResponseMinutes")).toBe(20);
  });

  it("gives no total, not a zero or a sum, when it can't", () => {
    expect(widgetTotal("rep_performance", [], "conversionRate")).toBeNull();
    expect(widgetTotal("reassignment_impact", [{ avgFirstResponseMinutes: 5 }, { avgFirstResponseMinutes: 7 }], "avgFirstResponseMinutes")).toBeNull();
    expect(widgetTotal("sender_reputation", [{ bounceRate: 5 }, { bounceRate: 7 }], "bounceRate")).toBeNull();
    expect(widgetTotal("rep_performance", people, "noSuchThing")).toBeNull();
  });

  it("still adds counts, and reads the totals saved widgets ask for", () => {
    expect(widgetTotal("rep_performance", people, "leadsOwned")).toBe(110);
    expect(widgetTotal("rep_performance", [], "leadsOwned")).toBe(0);
    const report = { totals: { responseBreaches: 7 } };
    for (const metric of ["totals.responseBreaches", "responseBreaches"]) expect(reportFigure("sla_response_breaches", report, [{ responseBreaches: 1 }], metric)).toBe(7);
  });

  it("knows a rate or average by its name or its column type", () => {
    for (const name of ["conversionRate", "win_rate", "avgDays", "conversionProbability", "medianAge", "openPct", "marketShare"]) expect(isNotAdditive(name), name).toBe(true);
    for (const name of ["leads", "rateCardsSent".replace("rate", "price"), "corporateLeads", "sharedLeads", "averted", "separated"]) expect(isNotAdditive(name), name).toBe(false);
    expect(isNotAdditive("score", "percent")).toBe(true);
  });

  it("ranks bars by the measure shown and keeps a missing figure missing", () => {
    const bars = widgetBars(people, "conversionRate", (row) => row.repName);
    expect(bars).toEqual([{ group: "A", value: 0.1 }, { group: "B", value: 0.9 }, { group: "C", value: null }]);
    expect(topBars(bars, 2).map((bar) => bar.group)).toEqual(["B", "A"]);
    expect(widgetBars(people, "totals.leadsOwned", (row) => row.repName)[0].value).toBe(100);
  });
});
