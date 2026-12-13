import { describe, expect, it, vi } from "vitest";

const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: vi.fn(async () => 1),
  queryAsSystem: vi.fn(async () => []),
  queryOneAsSystem: vi.fn(async () => null),
  executeAsSystem: vi.fn(async () => 1),
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));

const node = (id: string, data: Record<string, unknown>) => ({ id, data });

describe("auditAutomationWorkflow", () => {
  it("lists every kind of problem, one entry per step", async () => {
    const { auditAutomationWorkflow, isBlockingProblem } = await import("@/lib/server/automation-workflow-audit");
    const problems = await auditAutomationWorkflow("tenant-1", {
      nodes: [
        node("t", { type: "trigger" }),
        node("a", { type: "update_lead", label: "Move workspace", updates: [{ field: "tenantId", value: "x" }] }),
        node("b", { type: "mystery_step" }),
        node("c", { type: "webhook", url: "http://169.254.169.254/latest", method: "POST" }),
        node("d", { type: "webhook", url: "https://hooks.example.com/in", method: "POST" }),
        node("e", { type: "calculate_commission", label: "Commission" }),
        node("f", { type: "notify_user" }),
      ],
      edges: [],
    });
    expect(problems.map((p) => [p.nodeId, p.kind])).toEqual([
      ["a", "FIELD_NOT_WRITABLE"],
      ["b", "UNKNOWN_STEP"],
      ["c", "UNSAFE_WEBHOOK_URL"],
      ["c", "OUTBOUND_STEP"],
      ["d", "OUTBOUND_STEP"],
      ["e", "STEP_STARTS_WORKING"],
    ]);
    expect(problems.filter(isBlockingProblem).map((p) => p.nodeId)).toEqual(["a", "b", "c"]);
    expect(problems[0].detail).toBe("AUTOMATION_FIELD_NOT_WRITABLE:Lead.tenantId");
    expect(problems[4].detail).toBe("POST https://hooks.example.com/in");
  });

  it("lists a retired lead-score step as a blocking problem", async () => {
    const { auditAutomationWorkflow, isBlockingProblem } = await import("@/lib/server/automation-workflow-audit");
    const problems = await auditAutomationWorkflow("tenant-1", { nodes: [node("s", { type: "increment_score", label: "Bump", value: 5 })], edges: [] });
    expect(problems.map((p) => [p.nodeId, p.kind, p.detail])).toEqual([["s", "RETIRED_STEP", "increment_score"]]);
    expect(isBlockingProblem(problems[0])).toBe(true);
  });

  it("returns nothing for a clean workflow or a missing one", async () => {
    const { auditAutomationWorkflow } = await import("@/lib/server/automation-workflow-audit");
    expect(await auditAutomationWorkflow("tenant-1", { nodes: [node("n", { type: "notify_user" })] })).toEqual([]);
    expect(await auditAutomationWorkflow("tenant-1", null)).toEqual([]);
  });
});
