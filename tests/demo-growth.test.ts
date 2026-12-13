import { describe, expect, it } from "vitest";
import { automationWorkflow, campaignHistoryPlan, DEMO_AUTOMATIONS, SAFE_LIVE_STEP_TYPES } from "../scripts/demo/growth";
import { makeRng } from "../scripts/demo/data";

describe("demo growth content is safe", () => {
  it("a live automation can only create tasks, notify or update fields", () => {
    const live = DEMO_AUTOMATIONS.filter((automation) => automation.live);
    expect(live.length).toBe(1);
    for (const automation of live) expect(automation.steps.every((step) => SAFE_LIVE_STEP_TYPES.has(step.type))).toBe(true);
    expect(DEMO_AUTOMATIONS.some((automation) => !automation.live && automation.steps.some((step) => step.type === "send_email"))).toBe(true);
  });
  it("workflows are a trigger followed by the steps, chained in order", () => {
    const workflow = automationWorkflow(DEMO_AUTOMATIONS[0]) as any;
    expect(workflow.nodes[0].data.type).toBe("trigger");
    expect(workflow.edges).toHaveLength(workflow.nodes.length - 1);
    expect(workflow.edges.every((edge: any, index: number) => edge.source === workflow.nodes[index].id && edge.target === workflow.nodes[index + 1].id)).toBe(true);
  });
  it("campaign history: mostly sent, at most one event per message, events only on sent", () => {
    const plan = campaignHistoryPlan(200, makeRng(3));
    expect(plan.filter((item) => item.status === "SENT").length).toBeGreaterThan(170);
    expect(plan.every((item) => item.status === "SENT" || item.event === null)).toBe(true);
    expect(plan.some((item) => item.event === "OPENED") && plan.some((item) => item.event === "CLICKED")).toBe(true);
  });
});
