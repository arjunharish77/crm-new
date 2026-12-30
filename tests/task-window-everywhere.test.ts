import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// UI review 23 Dec 2026, W6: the last two small task forms (a view's row menu and the incoming-call
// popup) open the one task window, like the header, the Tasks page and the record pages.
const read = (path: string) => readFileSync(path, "utf8");

describe("a view's row menu", () => {
  const source = read("src/components/views/view-row-actions.tsx");

  it("opens the shared task window for the row's lead or opportunity", () => {
    expect(source).toContain('import { CreateTaskDialog } from "@/components/tasks/create-task-dialog"');
    expect(source).toContain("<CreateTaskDialog");
    expect(source).toContain('leadId={module === "LEADS" ? record.id : record.leadId || null}');
    expect(source).toContain('opportunityId={module === "OPPORTUNITIES" ? record.id : record.opportunityId || null}');
    // An activity has no name of its own: the task window names its opportunity or lead, or lets one be chosen.
    expect(source).toContain('recordName={module === "ACTIVITIES" ? record.opportunity?.title || record.lead?.name || record.leadName : viewRecordLabel(record)}');
    // It saves a task, so it is for people who may add tasks, whatever their access to the rows is.
    expect(source).toContain('useModuleAccess()("tasks", "write")');
    // The list behind reloads after a task is added, as it did with the old form.
    expect(source).toContain("onCreated={onDone}");
  });

  it("no longer has a task form or a task request of its own", () => {
    expect(source).not.toContain('apiFetch("/tasks", {');
    expect(source).not.toContain("taskTitle");
    expect(source).not.toContain('aria-label="Task title"');
    expect(source).not.toContain("<DialogTitle>Create task</DialogTitle>");
  });

  it("makes a follow-up of an activity a task, not another activity (one to-do list)", () => {
    expect(source).toContain('activityId={module === "ACTIVITIES" ? record.id : null}');
    expect(source).not.toContain("Follow-up to:");
  });

  it("is one window per open menu, not one per row", () => {
    expect(source).toMatch(/activeAction === "create_task" \|\| activeAction === "create_follow_up" \? \(\s*<CreateTaskDialog\s+open\s/);
  });

  it("calls the action what the window is called", () => {
    expect(source).toMatch(/<ListTodo className="size-4" \/>\s*Add task/);
  });
});

describe("the incoming-call popup", () => {
  const source = read("src/providers/inbound-call-popup-provider.tsx");

  it("opens the shared task window for the caller's lead", () => {
    expect(source).toContain("<CreateTaskDialog");
    expect(source).toContain("leadId={taskFor.leadId}");
    expect(source).toContain("recordName={taskFor.recordName}");
    // One lead: the window is for that lead. Several: the first is filled in and can be changed.
    expect(source).toContain('setTaskFor({ leadId: leads[0]?.id ?? null, recordName: leads.length === 1 ? leads[0].name || "Lead" : null })');
    expect(source).toContain('onCreated={() => emitRecordsChanged("task")}');
  });

  it("no longer has a task box or a task request of its own", () => {
    expect(source).not.toContain('apiFetch("/tasks"');
    expect(source).not.toContain("taskTitle");
    expect(source).not.toContain('aria-label="New task"');
    expect(source).not.toContain("@/components/ui/input");
  });

  it("gives the window the app's own Discard question", () => {
    // The root layout puts DialogsProvider above the call providers, so the popup's task window (and
    // the Disposition window ActiveCallProvider opens) can ask before closing. See
    // tests/editor-dismiss-guard.test.ts for the guard's own rules.
    expect(source).toContain("<CreateTaskDialog");
    expect(source).not.toContain("DialogsProvider>");
    const gate = read("src/providers/inbound-call-popup-gate.tsx");
    const layout = read("src/providers/app-providers.tsx");
    expect(gate).toContain("<InboundCallPopup>");
    expect(layout.indexOf("<DialogsProvider>")).toBeGreaterThan(-1);
    expect(layout.indexOf("<DialogsProvider>")).toBeLessThan(layout.indexOf("<ActiveCallProvider>"));
    expect(layout.indexOf("<DialogsProvider>")).toBeLessThan(layout.indexOf("<InboundCallPopupGate>"));
  });

  it("keeps the task window open when the popup closes or moves to the next call", () => {
    expect(source).toMatch(/\{taskFor && \(/);
    expect(source).not.toMatch(/\{taskFor && active/);
  });
});
