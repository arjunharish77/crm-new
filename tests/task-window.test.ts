import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  moreOptionsHint, newTaskForm, sameIds, taskCreatePayload, taskFormNeedsGuard, taskFormOf, taskUpdatePayload, usesMoreOptions, type EditableTask,
} from "@/components/tasks/task-form";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

// UI review 23 Dec 2026, W6: one task window everywhere, and W8: no dead-end windows on a record.
const read = (path: string) => readFileSync(path, "utf8");
const toInput = (value: string | null | undefined) => (value ? value.slice(0, 16) : "");
const toIso = (value: string | null | undefined) => (value ? `${value}:00.000Z` : null);
const NOW = "2026-12-23T10:00";
const SAVED_AT = "2026-12-23T04:30:00.000Z";
const plain: EditableTask = { id: "t1", title: "Call back", status: "OPEN", priority: "MEDIUM", ownerId: "u1", leadId: "l1", dueAt: "2026-12-24T11:30:00.000Z" };

describe("a new task", () => {
  it("starts due tomorrow at 5 pm, on the record it was opened from", () => {
    const form = newTaskForm(NOW, { leadId: "l1", opportunityId: "o1" });
    expect(form).toMatchObject({ title: "", dueAt: "2026-12-24T17:00", leadId: "l1", opportunityId: "o1", status: "OPEN", priority: "MEDIUM", ownerId: "" });
  });

  it("sends only what was set", () => {
    const form = { ...newTaskForm(NOW, { leadId: "l1" }), title: "  Call back  " };
    expect(taskCreatePayload(form, toIso, SAVED_AT)).toEqual({ title: "Call back", dueAt: "2026-12-24T17:00:00.000Z", leadId: "l1", opportunityId: null });
  });

  it("sends everything the old forms could set", () => {
    const form = {
      ...newTaskForm(NOW), title: "Send fee letter", dueAt: "", ownerId: "u2", description: "By post", status: "IN_PROGRESS" as const, priority: "HIGH" as const,
      activityId: "a1", reminderAt: "2026-12-24T09:00", recurrenceRule: { frequency: "WEEKLY" as const, anchor: "DUE_DATE" as const }, escalateAfterMinutes: 30, escalateToUserId: "u3", comment: "Parent asked twice",
    };
    expect(taskCreatePayload(form, toIso, SAVED_AT)).toEqual({
      title: "Send fee letter", dueAt: null, leadId: null, opportunityId: null, ownerId: "u2", description: "By post", status: "IN_PROGRESS", priority: "HIGH",
      activityId: "a1", reminderAt: "2026-12-24T09:00:00.000Z", recurrenceRule: { frequency: "WEEKLY", anchor: "DUE_DATE" }, escalateAfterMinutes: 30, escalateToUserId: "u3",
      metadata: { comments: [{ body: "Parent asked twice", createdAt: SAVED_AT }] },
    });
  });
});

describe("editing a task", () => {
  const task: EditableTask = {
    ...plain, description: "Ask about the hostel", reminderAt: "2026-12-24T09:00:00.000Z", parentTaskId: "t0", requireCompletionNote: true, completionNote: null,
    blockedBy: [{ taskId: "t2", title: "Collect documents", status: "OPEN" }], recurrenceRule: { frequency: "DAILY" }, escalateAfterMinutes: 15, escalateToUserId: "u9",
    metadata: { recommendationId: "r1", comments: [{ body: "First", createdAt: "2026-12-20T00:00:00.000Z" }] },
  };

  it("fills the same boxes in from the task", () => {
    expect(taskFormOf(task, toInput)).toEqual({
      title: "Call back", description: "Ask about the hostel", status: "OPEN", priority: "MEDIUM", ownerId: "u1", leadId: "l1", opportunityId: "", activityId: "",
      dueAt: "2026-12-24T11:30", reminderAt: "2026-12-24T09:00", comment: "", recurrenceRule: { frequency: "DAILY" }, escalateAfterMinutes: 15, escalateToUserId: "u9",
      parentTaskId: "t0", blockedBy: ["t2"], requireCompletionNote: true, completionNote: "",
    });
  });

  it("sends nothing when nothing changed", () => {
    const form = taskFormOf(task, toInput);
    expect(taskUpdatePayload(form, { ...form }, task, toIso, SAVED_AT)).toEqual({});
  });

  it("sends only the boxes that changed, so someone else's change isn't undone", () => {
    const initial = taskFormOf(task, toInput);
    const form = { ...initial, status: "COMPLETED" as const, completionNote: "Spoke to the father", dueAt: "", ownerId: "", parentTaskId: "", recurrenceRule: null };
    expect(taskUpdatePayload(initial, form, task, toIso, SAVED_AT)).toEqual({
      status: "COMPLETED", completionNote: "Spoke to the father", dueAt: null, ownerId: null, parentTaskId: null, recurrenceRule: null,
    });
  });

  it("adds a comment after the ones already there and keeps the rest of the task's details", () => {
    const initial = taskFormOf(task, toInput);
    expect(taskUpdatePayload(initial, { ...initial, comment: " Second " }, task, toIso, SAVED_AT)).toEqual({
      metadata: { recommendationId: "r1", comments: [{ body: "First", createdAt: "2026-12-20T00:00:00.000Z" }, { body: "Second", createdAt: SAVED_AT }] },
    });
  });

  it("knows when the blockers changed, in any order", () => {
    expect(sameIds(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameIds(["a"], ["a", "b"])).toBe(false);
    expect(sameIds([], [])).toBe(true);
  });
});

describe("More options", () => {
  it("stays closed for a plain task", () => {
    expect(usesMoreOptions(plain)).toBe(false);
    expect(usesMoreOptions({ ...plain, description: "  ", checklist: [], blockedBy: [], metadata: {} })).toBe(false);
  });

  it("opens by itself for a task that uses something kept under it", () => {
    const uses: Array<Partial<EditableTask>> = [
      { status: "IN_PROGRESS" }, { priority: "URGENT" }, { reminderAt: "2026-12-24T09:00:00.000Z" }, { recurrenceRule: { frequency: "MONTHLY" } },
      { escalateAfterMinutes: 30 }, { escalateToUserId: "u2" }, { parentTaskId: "t0" }, { checklist: [{ id: "c1", title: "Step", isDone: false }] },
      { blockedBy: [{ taskId: "t2", title: "Other", status: "OPEN" }] }, { description: "Details" }, { activityId: "a1" }, { requireCompletionNote: true },
      { queueId: "q1" }, { metadata: { comments: [{ body: "Note", createdAt: SAVED_AT }] } },
    ];
    for (const part of uses) expect(usesMoreOptions({ ...plain, ...part }), JSON.stringify(part)).toBe(true);
  });

  it("says what it holds while closed", () => {
    for (const word of ["status", "priority", "reminder", "repeat", "escalation", "parent task", "checklist", "blocked by"]) expect(moreOptionsHint(true)).toContain(word);
    expect(moreOptionsHint(false)).not.toContain("checklist");
  });
});

describe("closing the window", () => {
  it("asks about a new task only once something was typed", () => {
    const initial = newTaskForm(NOW);
    expect(taskFormNeedsGuard(initial, { ...initial, dueAt: "2026-12-30T17:00", priority: "HIGH" }, false)).toBe(false);
    expect(taskFormNeedsGuard(initial, { ...initial, title: "Call" }, false)).toBe(true);
  });

  it("asks about any change to a saved task", () => {
    const initial = taskFormOf(plain, toInput);
    expect(taskFormNeedsGuard(initial, { ...initial }, true)).toBe(false);
    expect(taskFormNeedsGuard(initial, { ...initial, priority: "HIGH" }, true)).toBe(true);
    expect(taskFormNeedsGuard(initial, { ...initial, blockedBy: ["t2"] }, true)).toBe(true);
  });
});

describe("one task window everywhere", () => {
  const dialog = read("src/components/tasks/create-task-dialog.tsx");
  const fields = dialog + read("src/components/tasks/task-recurrence-escalation-fields.tsx") + read("src/components/tasks/task-checklist-dependencies-panel.tsx");

  it("is what the Tasks page and a record's Tasks tab open, for a new task and for an edit", () => {
    for (const path of ["src/app/dashboard/tasks/page.tsx", "src/components/tasks/related-tasks-panel.tsx"]) {
      const source = read(path);
      expect(source, path).toContain("<TaskDialog");
      expect(source, path).toContain("task={");
      for (const old of ['"Edit task"', "Save task", "TaskRecurrenceEscalationFields", 'method: editingTask ? "PATCH" : "POST"']) expect(source, path).not.toContain(old);
    }
    expect(read("src/components/detail-shell/record-composer.tsx")).toContain('from "@/components/tasks/create-task-dialog"');
    expect(dialog).toContain("export { TaskDialog as CreateTaskDialog }");
  });

  it("still has every box of the old forms", () => {
    for (const id of [
      "task-title", "task-due", "task-owner", "task-lead", "task-opportunity", "task-description", "task-status", "task-priority", "task-reminder",
      "task-repeat", "task-repeat-anchor", "task-escalate-after", "task-escalate-to", "task-activity", "task-comment", "task-parent", "task-checklist-new",
      "task-blocked-by-label", "task-require-note", "task-queue-heading",
    ]) expect(fields, id).toContain(`"${id}"`);
  });

  it("keeps the long part under More options and asks before throwing typing away", () => {
    expect(dialog).toContain('aria-controls="task-more"');
    expect(dialog.indexOf('id="task-status"')).toBeGreaterThan(dialog.indexOf('id="task-more"'));
    expect(dialog.indexOf('id="task-owner"')).toBeLessThan(dialog.indexOf('id="task-more"'));
    expect(dialog).toContain("useEditorDismissGuard(");
    expect(dialog).toContain("usesMoreOptions(task)");
  });
});

describe("no dead-end windows on a record", () => {
  it("the playbook window says where to add one and links there", () => {
    const source = read("src/components/tasks/apply-playbook-dialog.tsx");
    const href = "/dashboard/settings/automation/task-playbooks";
    expect(source).toContain(`"${href}"`);
    expect(SETTINGS_PAGES.some((page) => page.href === href && page.title === "Task playbooks")).toBe(true);
    expect(source).toContain("Settings › Sales automation › Task playbooks");
    expect(source).toContain("Ask a workspace admin");
  });

  it("the push window says where to set a system up and links there", () => {
    const source = read("src/components/integrations/external-push-dialog.tsx");
    expect(source).toContain('"/dashboard/settings/integrations?section=external-push"');
    expect(read("src/app/dashboard/settings/integrations/page.tsx")).toContain('id: "external-push"');
    expect(source).toContain("Settings › Integrations › External push");
    expect(source).not.toContain("No active external integrations are configured");
  });
});
