import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));

const DEFINITIONS = [
  { key: "NEW", label: "New", category: "OPEN", isActive: true },
  { key: "COUNSELLED", label: "Counselled", category: "OPEN", isActive: true },
  { key: "QUALIFIED", label: "Qualified", category: "OPEN", isActive: false },
];
const update = (type: string, field: string, value: unknown) => ({ id: `n-${field}`, data: { type, updates: [{ field, value }] } });
const workflow = (...nodes: unknown[]) => ({ nodes: [{ id: "t", data: { type: "trigger" } }, ...nodes], edges: [] });

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('"LeadStatusDefinition"') ? DEFINITIONS : []));
});

describe("automation update steps set only the workspace's lead statuses", () => {
  it("finds the lead-status values an automation would write", async () => {
    const { leadStatusValuesInWorkflow } = await import("@/lib/server/automation-status-check");
    expect(leadStatusValuesInWorkflow({ type: "LEAD_CREATED" }, workflow(
      update("update_lead", "status", "COUNSELLED"),
      update("update_field", "lead.status", "New"),
      update("update_field", "status", "NEW"),
      update("update_lead", "name", "X"),
      update("update_lead", "status", "{{trigger.status}}"),
      { id: "legacy", data: { type: "update_lead", field: "status", value: "LOST" } },
    ))).toEqual(["COUNSELLED", "New", "NEW", "LOST"]);
    // On an opportunity trigger a bare "status" belongs to the opportunity.
    expect(leadStatusValuesInWorkflow({ type: "OPPORTUNITY_CREATED" }, workflow(update("update_field", "status", "WON")))).toEqual([]);
  });

  it("accepts active statuses by key or label", async () => {
    const { assertWorkflowLeadStatusesKnown } = await import("@/lib/server/automation-status-check");
    await expect(assertWorkflowLeadStatusesKnown("tenant-1", { type: "LEAD_CREATED" }, workflow(update("update_lead", "status", "Counselled")))).resolves.toBeUndefined();
  });

  it.each(["CONTACTED", "QUALIFIED"])("refuses %s (unknown, or archived)", async (value) => {
    const { assertWorkflowLeadStatusesKnown } = await import("@/lib/server/automation-status-check");
    await expect(assertWorkflowLeadStatusesKnown("tenant-1", { type: "LEAD_CREATED" }, workflow(update("update_lead", "status", value)))).rejects.toThrow(`AUTOMATION_LEAD_STATUS_UNKNOWN:${value}`);
  });

  it("the routes explain it, and saving, updating and publishing all check it", async () => {
    const { automationRouteError, isAutomationValidationError } = await import("@/lib/server/automation-route-errors");
    const error = new Error("AUTOMATION_LEAD_STATUS_UNKNOWN:QUALIFIED");
    expect(isAutomationValidationError(error)).toBe(true);
    const response = automationRouteError(error, "x");
    expect(response.status).toBe(400);
    expect((await response.json()).message).toBe('An update step sets the lead status to "QUALIFIED", which isn\'t an active status in this workspace. Choose one of your statuses, then save again.');
    const repo = readFileSync(join(process.cwd(), "src/lib/repositories/automations-postgres.ts"), "utf8");
    expect((repo.match(/assertWorkflowLeadStatusesKnown\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("the builder offers the workspace's statuses", () => {
    const shared = readFileSync(join(process.cwd(), "src/app/dashboard/automations-v2/[id]/builder-shared.tsx"), "utf8");
    expect(shared).not.toMatch(/"QUALIFIED"|"CONTACTED"/);
    const builder = readFileSync(join(process.cwd(), "src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx"), "utf8");
    expect(builder).toContain("useLeadStatusOptions(");
  });
});
