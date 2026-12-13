import { describe, expect, it } from "vitest";
import { formatCredentials, safetyViolations } from "../scripts/demo/build";
import { DEMO_WORKSPACE } from "../scripts/demo/config";

const clean = { providers: 0, pendingOutbox: 0, activeSchedules: 0, runningCampaigns: 0, activeJourneys: 0, webhooks: 0, pendingAutomationJobs: 0, automationWebhookDeliveries: 0, automationEventBacklog: 0, voiceBots: 0, voiceBotModuleOn: false };

describe("demo build", () => {
  it("a clean workspace has no safety violations", () => {
    expect(safetyViolations(clean)).toEqual([]);
  });
  it("names everything the worker could send", () => {
    expect(safetyViolations({ ...clean, providers: 1, pendingOutbox: 3, runningCampaigns: 1, voiceBotModuleOn: true })).toEqual([
      "1 message provider(s) configured",
      "3 queued message(s) in the outbox",
      "1 running campaign(s)",
      "the Voice bots module is on",
    ]);
  });
  it("counts automation webhook deliveries and backlog events that could send", () => {
    expect(safetyViolations({ ...clean, automationWebhookDeliveries: 2, automationEventBacklog: 4 })).toEqual([
      "2 automation webhook deliver(ies) waiting to send",
      "4 automation event(s) waiting in the backlog",
    ]);
  });
  it("prints every sign-in with the one password", () => {
    const text = formatCredentials(DEMO_WORKSPACE, [{ label: "Admin (Admin & Settings Full)", email: "admin@unnati-demo.example", name: "Ananya Iyer" }], "Unnati-Demo#2026", "https://crm.example");
    expect(text).toContain("Unnati Demo University is ready (workspace 7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f)");
    expect(text).toContain("https://crm.example/login");
    expect(text).toContain("password: Unnati-Demo#2026");
    expect(text).toMatch(/Admin \(Admin & Settings Full\)\s+admin@unnati-demo\.example\s+Ananya Iyer/);
  });
});
