import { describe, expect, it } from "vitest";
import { ADMISSIONS_STATUSES, APPLICATION_STAGES, CHECKLIST, OPPORTUNITY_STAGES } from "../scripts/demo/setup";
import { LEAD_STATUS_FLOW } from "../scripts/demo/data";

describe("demo admissions configuration", () => {
  it("statuses cover the generator's funnel, keeping the built-in keys", () => {
    expect(ADMISSIONS_STATUSES.map((status) => status.key)).toEqual([...LEAD_STATUS_FLOW]);
    expect(ADMISSIONS_STATUSES.filter((status) => status.existing).map((status) => status.key)).toEqual(["NEW", "CONTACTED", "QUALIFIED", "CONVERTED", "LOST"]);
    expect(ADMISSIONS_STATUSES.find((status) => status.key === "CONVERTED")?.label).toBe("Enrolled");
  });
  it("seven pipeline stages, won and lost last", () => {
    expect(OPPORTUNITY_STAGES.map((stage) => stage.name)).toEqual(["Enquiry", "Counselling done", "Application started", "Documents submitted", "Offer issued", "Fee paid", "Lost"]);
    expect(OPPORTUNITY_STAGES.slice(-2).map((stage) => stage.kind)).toEqual(["WON", "LOST"]);
  });
  it("applications can start (first stage has no requirements) and are gated later", () => {
    const [first] = APPLICATION_STAGES;
    expect(first.isClosed || first.isWon || first.requiresVerifiedDocuments || first.requiresEligibility).toBeFalsy();
    expect(APPLICATION_STAGES.some((stage) => stage.requiresVerifiedDocuments)).toBe(true);
    expect(APPLICATION_STAGES.some((stage) => stage.requiresEligibility)).toBe(true);
    expect(APPLICATION_STAGES.filter((stage) => stage.isWon)).toHaveLength(1);
    expect(CHECKLIST.filter((item) => item.isRequired).length).toBeGreaterThanOrEqual(3);
  });
});
