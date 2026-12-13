import { describe, expect, it } from "vitest";
import { COMMISSION_PERCENT, partnerLedgerPlan, pointsFor } from "../scripts/demo/partners";

describe("demo partner commissions", () => {
  const won = [
    { id: "o1", amountInr: 1_250_000, closedDaysAgo: 5 },
    { id: "o2", amountInr: 600_000, closedDaysAgo: 12 },
    { id: "o3", amountInr: 450_000, closedDaysAgo: 2 },
  ];
  it("8% of the fee, at least one entry in the past cycle", () => {
    const plan = partnerLedgerPlan(won);
    expect(plan[0]).toEqual({ opportunityId: "o1", baseAmount: 1_250_000, commission: 1_250_000 * COMMISSION_PERCENT / 100, daysAgo: expect.any(Number) });
    expect(plan.filter((item) => item.daysAgo >= 31 && item.daysAgo <= 59).length).toBeGreaterThanOrEqual(1);
    expect(plan.filter((item) => item.daysAgo <= 29).length).toBeGreaterThanOrEqual(1);
  });
  it("calls earn 2 points, other activities 5", () => {
    expect(pointsFor("CALL")).toEqual({ points: 2, triggerEvent: "CALL_COMPLETED" });
    expect(pointsFor(null)).toEqual({ points: 5, triggerEvent: "ACTIVITY_CREATED" });
  });
});
