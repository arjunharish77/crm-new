import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formWithDraft, isSubmitEnter, newTaskForm, taskFormChanges, taskFormOf, taskUpdatePayload, type EditableTask } from "@/components/tasks/task-form";

// Review 24 Dec 2026: a task draft left open (browser Back with the window open) kept the whole
// form. Opened again after the task had changed elsewhere, saving sent every box that now differed
// and put the old priority, due date or status back. The draft now keeps only the changed boxes.
const toInput = (value: string | null | undefined) => (value ? value.slice(0, 16) : "");
const toIso = (value: string | null | undefined) => (value ? `${value}:00.000Z` : null);
const task: EditableTask = { id: "t1", title: "Call back", status: "OPEN", priority: "MEDIUM", ownerId: "u1", leadId: "l1", dueAt: "2026-12-24T11:30:00.000Z" };

describe("a kept task draft", () => {
  it("holds only the boxes the person changed", () => {
    const initial = taskFormOf(task, toInput);
    expect(taskFormChanges(initial, initial)).toEqual({});
    expect(taskFormChanges(initial, { ...initial, title: "Call back today", blockedBy: ["t9"] })).toEqual({ title: "Call back today", blockedBy: ["t9"] });
    // Changed and changed back: nothing is kept.
    expect(taskFormChanges(initial, { ...initial, priority: "MEDIUM" })).toEqual({});
  });

  it("doesn't put back what changed on the task while the draft was waiting", () => {
    const opened = taskFormOf(task, toInput);
    const draft = taskFormChanges(opened, { ...opened, title: "Call back today" });
    // Meanwhile someone completed the task, made it urgent and moved its due date.
    const later: EditableTask = { ...task, status: "COMPLETED", priority: "URGENT", dueAt: "2026-12-29T07:30:00.000Z" };
    const fresh = taskFormOf(later, toInput);
    const form = formWithDraft(fresh, draft);
    expect(form).toMatchObject({ title: "Call back today", status: "COMPLETED", priority: "URGENT", dueAt: "2026-12-29T07:30" });
    expect(taskUpdatePayload(fresh, form, later, toIso, "2026-12-24T05:00:00.000Z")).toEqual({ title: "Call back today" });
  });

  it("still sends a box the person did change, even when the task changed there too", () => {
    const opened = taskFormOf(task, toInput);
    const draft = taskFormChanges(opened, { ...opened, priority: "HIGH" });
    const later: EditableTask = { ...task, priority: "URGENT" };
    const fresh = taskFormOf(later, toInput);
    expect(taskUpdatePayload(fresh, formWithDraft(fresh, draft), later, toIso, "2026-12-24T05:00:00.000Z")).toEqual({ priority: "HIGH" });
  });

  it("leaves a new task's default due date to the day the window is opened again", () => {
    const monday = newTaskForm("2026-12-21T10:00");
    const draft = taskFormChanges(monday, { ...monday, title: "Send fee letter" });
    const tuesday = newTaskForm("2026-12-22T10:00");
    expect(formWithDraft(tuesday, draft)).toMatchObject({ title: "Send fee letter", dueAt: "2026-12-23T17:00" });
    expect(formWithDraft(tuesday, null)).toBe(tuesday);
  });

  it("is what the window stores and reads", () => {
    const dialog = readFileSync("src/components/tasks/create-task-dialog.tsx", "utf8");
    expect(dialog).toContain("values: changed ? { form: changes } : null");
    expect(dialog).toContain("formWithDraft(initial, draft.values?.form");
    expect(dialog).not.toContain("{ form: next }");
  });
});

describe("Enter in the task box", () => {
  it("saves", () => {
    expect(isSubmitEnter({ key: "Enter", nativeEvent: { isComposing: false }, keyCode: 13 })).toBe(true);
    expect(isSubmitEnter({ key: "a" })).toBe(false);
  });

  it("doesn't save while a word is being composed (Hindi and other input methods)", () => {
    expect(isSubmitEnter({ key: "Enter", nativeEvent: { isComposing: true }, keyCode: 13 })).toBe(false);
    expect(isSubmitEnter({ key: "Enter", nativeEvent: { isComposing: false }, keyCode: 229 })).toBe(false);
    expect(readFileSync("src/components/tasks/create-task-dialog.tsx", "utf8")).toContain("if (isSubmitEnter(event))");
  });
});
