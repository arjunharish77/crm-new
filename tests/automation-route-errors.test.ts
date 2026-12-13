import { describe, expect, it } from "vitest";
import { automationRouteError, isAutomationValidationError } from "@/lib/server/automation-route-errors";
import { AutomationFieldNotWritableError } from "@/lib/server/automation-writable-fields";

describe("automationRouteError", () => {
  it("explains a not-writable field in plain words", async () => {
    const response = automationRouteError(new AutomationFieldNotWritableError("Lead", "tenantId"), "Failed");
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("USER_MESSAGE");
    expect(body.message).toBe('An update step changes "tenantId", which automations can\'t change. Choose another field, then save again.');
  });

  it("says that only admins publish, and that the changes are kept as a draft", async () => {
    const response = automationRouteError(new Error("AUTOMATION_PUBLISH_FORBIDDEN"), "Failed");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      code: "USER_MESSAGE",
      message: "Only workspace admins can publish automations or switch them on. Your changes are saved as a draft; ask an admin to publish them.",
    });
  });

  it("says what to fix in a webhook step", async () => {
    const response = automationRouteError(new Error("AUTOMATION_WEBHOOK_STEP_INVALID:URL_INVALID"), "Failed");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "A webhook step needs fixing: Enter a full web address starting with https:// (or http://)." });
    expect(isAutomationValidationError(new Error("AUTOMATION_WEBHOOK_STEP_INVALID:UNSAFE_URL"))).toBe(true);
  });
});
