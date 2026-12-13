import { describe, expect, it } from "vitest";
import { toStoredValue } from "@/lib/repositories/custom-field-values-postgres";
import { PhoneValidationError } from "@/lib/phone";

// Phase A, A9-5: a custom field of type Phone stores E.164, like the lead's own phone.
describe("custom Phone field values", () => {
  it("stores E.164, using the workspace country for local numbers", () => {
    expect(toStoredValue("PHONE", "098765 43210", { phoneCountry: "IN" })?.valueString).toBe("+919876543210");
    expect(toStoredValue("PHONE", "2025550123", { phoneCountry: "US" })?.valueString).toBe("+12025550123");
  });
  it("refuses a value that isn't a phone number", () => {
    expect(() => toStoredValue("PHONE", "call me", { phoneCountry: "IN" })).toThrow(PhoneValidationError);
  });
  it("blank still removes the value; other types are unchanged", () => {
    expect(toStoredValue("PHONE", "", { phoneCountry: "IN" })).toBeNull();
    expect(toStoredValue("TEXT", "098765 43210")?.valueString).toBe("098765 43210");
  });
});
