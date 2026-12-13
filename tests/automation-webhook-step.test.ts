import { describe, expect, it } from "vitest";
import { WEBHOOK_DELIVERY_MODE_OPTIONS, WEBHOOK_STEP_PROBLEM_TEXT, webhookStepProblem } from "@/lib/automation-webhook-step";

describe("webhookStepProblem", () => {
  it("needs a full http(s) address", () => {
    expect(webhookStepProblem({})).toBe("URL_REQUIRED");
    expect(webhookStepProblem({ url: "   " })).toBe("URL_REQUIRED");
    expect(webhookStepProblem({ url: "hooks.example.com/in" })).toBe("URL_INVALID");
    expect(webhookStepProblem({ url: "ftp://hooks.example.com/in" })).toBe("URL_INVALID");
    expect(webhookStepProblem({ url: "https://hooks.example.com/in" })).toBeNull();
    expect(webhookStepProblem({ url: "http://erp.example.in:8080/leads" })).toBeNull();
  });

  it("accepts a step saved before the settings existed, and refuses unknown methods and modes", () => {
    expect(webhookStepProblem({ url: "https://h.example.com", method: "get", deliveryMode: "wait" })).toBeNull();
    expect(webhookStepProblem({ url: "https://h.example.com", deliveryMode: "background" })).toBeNull();
    expect(webhookStepProblem({ url: "https://h.example.com", method: "DELETE" })).toBe("METHOD_INVALID");
    expect(webhookStepProblem({ url: "https://h.example.com", deliveryMode: "later" })).toBe("DELIVERY_MODE_INVALID");
  });

  it("ignores an old saved body value", () => {
    expect(webhookStepProblem({ url: "https://h.example.com", body: "{\"a\":1}" })).toBeNull();
  });

  it("explains each problem and each mode in plain words", () => {
    expect(WEBHOOK_STEP_PROBLEM_TEXT.URL_INVALID).toBe("Enter a full web address starting with https:// (or http://).");
    expect(WEBHOOK_STEP_PROBLEM_TEXT.UNSAFE_URL).toBe("This address points to an internal or private network, which automations can't call.");
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS.map((option) => [option.value, option.label])).toEqual([["wait", "Wait for the response"], ["background", "Send in the background"]]);
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS[0].help).toContain("Changes made by earlier steps are kept.");
    expect(WEBHOOK_DELIVERY_MODE_OPTIONS[1].help).toContain("tries up to 5 times over about an hour");
  });
});
