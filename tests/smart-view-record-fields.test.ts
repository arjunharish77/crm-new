import { describe, expect, it } from "vitest";
import { getSmartViewFields } from "@/components/views/smart-view-fields";
import { OPERATORS_BY_TYPE } from "@/types/filters";

// The Tasks view's Lead/Opportunity filters search instead of listing the newest 300.
describe("smart view record filters", () => {
  it("Tasks › Lead and Opportunity are searchable record filters", () => {
    const fields = getSmartViewFields("TASKS");
    expect(fields.find((field) => field.key === "leadId")).toEqual({ key: "leadId", label: "Lead", type: "record", entity: "lead" });
    expect(fields.find((field) => field.key === "opportunityId")).toEqual({ key: "opportunityId", label: "Opportunity", type: "record", entity: "opportunity" });
  });
  it("record filters offer the same operators as a select", () => {
    expect(OPERATORS_BY_TYPE.record.map((operator) => operator.value)).toEqual(OPERATORS_BY_TYPE.select.map((operator) => operator.value));
  });
});
