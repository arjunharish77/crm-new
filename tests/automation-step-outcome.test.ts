import { describe, expect, it } from "vitest";
import { describeAutomationStep } from "@/lib/automation-run-errors";

const step = (values: Record<string, unknown>) => describeAutomationStep({ type: "send_email", status: "COMPLETED", ...values } as never);

describe("what a step of an automation run did, in words", () => {
  it("says why a step did nothing", () => {
    expect(step({ type: "apply_task_playbook", status: "SKIPPED", result: "the task playbook was deleted or is turned off" })).toBe("Did nothing: the task playbook was deleted or is turned off.");
    expect(step({ status: "SKIPPED" })).toBe("Did nothing: there was nothing to do.");
  });
  it("shows results that were kept but never shown, without ids or codes", () => {
    expect(step({ result: "Assigned to 7d3f6a2e-5b1c-4e8a-9f20-00000000be1b" })).toBe("Assigned to a person.");
    expect(step({ result: "Not called (OPTED_OUT)" })).toBe("Not called (opted out).");
    expect(step({ result: "Not sent: This record has no lead." })).toBe("Not sent: This record has no lead.");
    expect(step({ result: "HTTP 200" })).toBe("The address answered (HTTP 200).");
    expect(step({ result: "Queued for background delivery (7d3f6a2e)" })).toBe("Sent in the background.");
  });
  it("puts an error in words", () => {
    expect(step({ status: "FAILED", error: "AUTOMATION_WEBHOOK_TIMEOUT" })).toBe("The webhook didn't answer within 10 seconds.");
    expect(step({ status: "FAILED" })).toBe("This step failed.");
  });
  it("names the branch a run took, also when the answer was no", () => {
    expect(step({ type: "condition", result: "yes" })).toBe("Went on with branch “yes”.");
    expect(step({ type: "condition", result: "no" })).toBe("Went on with branch “no”.");
    expect(step({ type: "condition", result: false })).toBe("Went on with branch “no”.");
    expect(step({ type: "split_test", result: "__index:1" })).toBe("Went on with branch “2”.");
  });
  it("says why a run was stopped", () => {
    expect(step({ type: "stop", status: "STOPPED", reason: "Already enrolled" })).toBe("Stopped here: Already enrolled");
    expect(step({ type: "stop", status: "STOPPED", reason: null })).toBe("Stopped here.");
  });
  it("adds nothing to a plain finished step", () => {
    expect(step({})).toBeNull();
    expect(step({ result: { id: "x" } })).toBeNull();
  });
});
