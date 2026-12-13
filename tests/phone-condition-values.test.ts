import { describe, expect, it } from "vitest";
import { normalizePhoneConditionValues } from "@/lib/phone-filters";
import { automationConditionMatches } from "@/lib/repositories/automations-postgres";

describe("normalizePhoneConditionValues", () => {
  it("converts equals to E.164 and contains to digits, only for phone fields", () => {
    const out = normalizePhoneConditionValues([
      { field: "phone", operator: "equals", value: "+91-98765 43210" },
      { field: "phone", operator: "equals", value: "9876543210" },
      { field: "lead.phone", operator: "contains", value: "+91-98765 43" },
      { field: "name", operator: "contains", value: "A-b" },
    ], "IN");
    expect(out.map((c) => c.value)).toEqual(["+919876543210", "+919876543210", "919876543", "A-b"]);
  });
  it("makes typed formats match the stored E.164 in the automation evaluator", () => {
    const lead = { phone: "+919876543210" };
    const raw = { field: "phone", operator: "equals", value: "98765 43210" };
    expect(automationConditionMatches(lead, raw)).toBe(false);
    expect(automationConditionMatches(lead, normalizePhoneConditionValues(raw, "IN"))).toBe(true);
    const part = { field: "phone", operator: "contains", value: "(98765) 4321" };
    expect(automationConditionMatches(lead, normalizePhoneConditionValues(part, "IN"))).toBe(true);
  });
  it("leaves an unparseable equals value as typed", () => {
    expect(normalizePhoneConditionValues({ field: "phone", operator: "equals", value: "abc" }, "IN").value).toBe("abc");
  });
});
