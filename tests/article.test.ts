import { expect, it } from "vitest";
import { withArticle } from "@/lib/display/article";
import { stepName } from "@/components/automations/trigger-types";

it("puts the right article before a word", () => {
  expect(["lead", "opportunity", "activity", "SMS provider", "WhatsApp provider", "user", "email field", "unit"].map(withArticle))
    .toEqual(["a lead", "an opportunity", "an activity", "an SMS provider", "a WhatsApp provider", "a user", "an email field", "a unit"]);
});

it("names the first step of an automation by what starts it, never by a code", () => {
  expect(stepName({ type: "trigger", label: "LEAD_CREATED" }, "LEAD_CREATED")).toBe("New lead");
  expect(stepName({ type: "trigger", label: "Trigger" }, "CASE_MERGED")).toBe("Case merged");
  expect(stepName({ type: "trigger", label: "Trigger" })).toBe("Trigger");
  expect(stepName({ type: "trigger", label: "Every new enquiry" }, "LEAD_CREATED")).toBe("Every new enquiry");
  expect(stepName({ type: "send_email", label: "Send email" })).toBe("Send email");
  expect(stepName({ type: "send_email" })).toBe("send email");
});
