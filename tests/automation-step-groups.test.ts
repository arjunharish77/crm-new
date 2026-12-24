import { describe, expect, it } from "vitest";
import { NODE_TYPES } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { groupSteps } from "@/app/dashboard/automations-v2/[id]/step-groups";

// The "Add automation step" window: steps under short headings with a search (UI review 23 Dec 2026, W4).
describe("add automation step: groups and search", () => {
  const groups = groupSteps(NODE_TYPES);
  const listed = groups.flatMap((group) => group.steps.map((step) => step.type));

  it("lists every step once and never the trigger", () => {
    const addable = NODE_TYPES.filter((node) => node.type !== "trigger").map((node) => node.type);
    expect([...listed].sort()).toEqual([...addable].sort());
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("gives every step a named heading, so nothing lands under More", () => {
    expect(groups.some((group) => group.id === "more")).toBe(false);
    expect(groups.map((group) => group.title)).toEqual(["Messages", "Waiting", "Branching", "Records", "Owners and sharing", "Tasks", "Cases", "Rewards", "Other tools"]);
  });

  it("still shows a step type nobody has sorted yet", () => {
    const result = groupSteps([...NODE_TYPES, { type: "brand_new_step", label: "Brand new step" }]);
    expect(result.at(-1)).toMatchObject({ id: "more", title: "More", steps: [{ type: "brand_new_step" }] });
  });

  it("drops headings a trigger has no steps for", () => {
    const leadOnly = groupSteps(NODE_TYPES.filter((node) => ["wait", "send_email"].includes(node.type)));
    expect(leadOnly.map((group) => group.id)).toEqual(["messages", "waiting"]);
  });

  it("searches step names, ignoring case and spaces around the text", () => {
    const result = groupSteps(NODE_TYPES, "  WAIT ");
    expect(result.flatMap((group) => group.steps.map((step) => step.type)).sort()).toEqual(["wait", "wait_for_engagement", "wait_until_activity"]);
  });

  it("a search that names a heading lists that whole group", () => {
    const result = groupSteps(NODE_TYPES, "tasks");
    const tasks = result.find((group) => group.id === "tasks");
    expect(tasks?.steps.map((step) => step.type)).toEqual(["create_task", "apply_task_playbook", "update_task", "assign_task", "reschedule_task", "complete_task"]);
  });

  it("returns nothing for a search with no match", () => {
    expect(groupSteps(NODE_TYPES, "zzzz")).toEqual([]);
  });
});
