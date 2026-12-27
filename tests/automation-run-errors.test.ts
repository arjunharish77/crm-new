import { describe, expect, it } from "vitest";
import { automationRunStatusLabel, automationStepName, describeAutomationRunError, describeWebhookDelivery } from "@/lib/automation-run-errors";

describe("describeAutomationRunError", () => {
  it("turns engine codes into plain sentences", () => {
    expect(describeAutomationRunError("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId")).toBe('A step tried to change "tenantId", which automations can\'t change.');
    expect(describeAutomationRunError("AUTOMATION_STEP_NOT_IMPLEMENTED:retired_step")).toBe("This automation has a step this version of the CRM can't run (retired_step). Remove it and publish again.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_HTTP_503")).toBe("The webhook answered with an error (HTTP 503).");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_TIMEOUT")).toBe("The webhook didn't answer within 10 seconds.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_UNSAFE_URL")).toBe("The webhook address isn't allowed: it points to an internal or private address.");
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_FAILED")).toBe("The webhook couldn't be reached.");
    expect(describeAutomationRunError("AUTOMATION_RUN_INTERRUPTED")).toMatch(/interrupted/);
    expect(describeAutomationRunError("TENANT_EVENT_RATE_LIMIT")).toBe("Queued: this workspace had more than 1,000 automation events in one minute, so this run waited its turn.");
  });

  it("explains a retired lead-score step", () => {
    expect(describeAutomationRunError("AUTOMATION_STEP_RETIRED:increment_score")).toMatch(/no longer supported.*scoring rules only/);
  });

  it("shows anything else as it is, and nothing for no error", () => {
    expect(describeAutomationRunError("LEAD_STATUS_UNKNOWN")).toBe("LEAD_STATUS_UNKNOWN");
    expect(describeAutomationRunError(null)).toBeNull();
    expect(describeAutomationRunError("")).toBeNull();
  });
});

describe("background webhook deliveries in run history", () => {
  it("describes the final failure and each delivery state", () => {
    expect(describeAutomationRunError("AUTOMATION_WEBHOOK_DELIVERY_FAILED:5:AUTOMATION_WEBHOOK_HTTP_503")).toBe("A background webhook wasn't delivered after 5 tries. The webhook answered with an error (HTTP 503).");
    expect(describeWebhookDelivery({ status: "DELIVERED", attempts: 2, error: null })).toBe("Background webhook delivered (2 tries).");
    expect(describeWebhookDelivery({ status: "PENDING", attempts: 0, error: null })).toBe("Background webhook waiting to be sent.");
    expect(describeWebhookDelivery({ status: "PENDING", attempts: 2, error: "AUTOMATION_WEBHOOK_TIMEOUT" })).toBe("Background webhook: try 2 of 5 failed. The webhook didn't answer within 10 seconds. It will try again.");
    expect(describeWebhookDelivery({ status: "FAILED", attempts: 5, error: "AUTOMATION_WEBHOOK_FAILED" })).toBe("Background webhook not delivered after 5 tries. The webhook couldn't be reached.");
    expect(describeWebhookDelivery({ status: "CANCELLED", attempts: 0, error: null })).toBe("Background webhook cancelled: Automations was switched off.");
  });
});

describe("queued runs", () => {
  it("labels run statuses for run history", () => {
    expect(automationRunStatusLabel("QUEUED")).toBe("Queued (rate limit)");
    expect(automationRunStatusLabel("RUNNING")).toBe("Running");
    expect(automationRunStatusLabel("CANCELLED")).toBe("Not run");
    expect(automationRunStatusLabel("COMPLETED")).toBe("Completed");
  });

  it("explains why a queued run didn't run", () => {
    expect(describeAutomationRunError("AUTOMATION_NOT_ACTIVE")).toBe("Not run: the automation was switched off or archived before its turn came.");
    expect(describeAutomationRunError("MAX_EXECUTIONS_PER_RECORD")).toBe("Skipped: this record has already been through this automation the most times its settings allow.");
    expect(describeAutomationRunError("AUTOMATION_QUEUE_ABANDONED")).toBe("Stopped: the background worker was interrupted while running this too many times.");
  });
});

describe("automationStepName", () => {
  it("shows the step's own name, and words instead of a code", () => {
    expect(automationStepName({ type: "create_task", action: "Call the student" })).toBe("Call the student");
    expect(automationStepName({ type: "trigger", action: "APPLICATION_STAGE_CHANGED" })).toBe("Application stage changed");
    expect(automationStepName({ type: "send_email" })).toBe("Send email");
    expect(automationStepName({ type: "send_email", action: "send_email" })).toBe("Send email");
    expect(automationStepName({ type: "condition", action: "MBA" })).toBe("MBA");
  });
});
