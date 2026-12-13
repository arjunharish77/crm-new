import { describe, expect, it } from "vitest";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";

describe("phone filter values (A9-6)", () => {
  it("turns exact-match phone values into E.164", () => {
    const groups = [{ logic: "AND", conditions: [
      { field: "phone", operator: "equals", value: "+91-9876543210" },
      { field: "lead.phone", operator: "in", value: ["98765 43210", "+1 202 555 0123", "junk"] },
      { field: "phone", operator: "contains", value: "98765" },
      { field: "email", operator: "equals", value: "+91-9876543210" },
    ] }];
    expect(normalizePhoneFilterValues(groups, "IN")[0].conditions.map((c: any) => c.value)).toEqual([
      "+919876543210", ["+919876543210", "+12025550123", "junk"], "98765", "+91-9876543210",
    ]);
  });
  it("walks nested groups and leaves non-arrays alone", () => {
    expect(normalizePhoneFilterValues(null, "IN")).toBeNull();
    const nested = { logic: "OR", groups: [{ logic: "AND", conditions: [{ field: "phone", operator: "eq", value: "9876543210" }] }] };
    expect((normalizePhoneFilterValues(nested, "IN") as any).groups[0].conditions[0].value).toBe("+919876543210");
  });
  it("does not mutate its input and keeps empty values", () => {
    const groups = [{ logic: "AND", conditions: [{ field: "phone", operator: "not_equals", value: "" }, { field: "phone", operator: "neq", value: "9876543210" }] }];
    const out = normalizePhoneFilterValues(groups, "IN");
    expect(out[0].conditions.map((c: any) => c.value)).toEqual(["", "+919876543210"]);
    expect(groups[0].conditions[1].value).toBe("9876543210");
  });
});
