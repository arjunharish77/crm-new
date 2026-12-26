import { describe, expect, it } from "vitest";
import { FieldRuleError, FieldRuleSettingsError } from "@/lib/field-rules";
import { serverError } from "@/lib/server/http";

// MH-18: every route that saves a record ends in serverError, so this one mapping is what makes a
// refused custom field value a 400 with the message per field (forms show it beside the field)
// instead of a 500.
describe("a value that breaks a field rule", () => {
  it("is a 400 with the message for each field", async () => {
    const response = serverError("Failed to update lead", new FieldRuleError({ roll: "Enter the roll number in digits." }, "Roll number: Enter the roll number in digits."));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Roll number: Enter the roll number in digits.", fieldErrors: { roll: "Enter the roll number in digits." } });
  });
  it("joins the messages when no summary is given", () => {
    expect(new FieldRuleError({ a: "First.", b: "Second." }).message).toBe("First. Second.");
  });
});

describe("rule settings that can't be saved", () => {
  it("are a 400 that says what to change", async () => {
    const response = serverError("Failed to update custom field", new FieldRuleSettingsError("The shortest length can't be more than the longest."));
    expect(response.status).toBe(400);
    expect((await response.json()).message).toBe("The shortest length can't be more than the longest.");
  });
});
