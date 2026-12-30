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

  it("names the application field the person can't change themselves", async () => {
    const error = new Error("AUTOMATION_FIELD_CLOSED:ABC ID"), response = automationRouteError(error, "Failed");
    expect([response.status, await response.json()]).toEqual([403, { code: "USER_MESSAGE", message: 'A step changes the application field "ABC ID", which you can\'t change yourself. Choose another field, or ask an admin who can change it to publish this.' }]);
    expect(isAutomationValidationError(error)).toBe(true);
  });

  it("says what to fix in a webhook step", async () => {
    const response = automationRouteError(new Error("AUTOMATION_WEBHOOK_STEP_INVALID:URL_INVALID"), "Failed");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "A webhook step needs fixing: Enter a full web address starting with https:// (or http://)." });
    expect(isAutomationValidationError(new Error("AUTOMATION_WEBHOOK_STEP_INVALID:UNSAFE_URL"))).toBe(true);
  });
});
