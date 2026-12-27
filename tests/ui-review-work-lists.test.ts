import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
import { emptyBoxesText } from "@/components/call-center/empty-boxes";
import { taskDueSegment, taskTimingLabel } from "@/components/tasks/task-overdue";
import { getSmartViewFields, getSmartViewQuickActions } from "@/components/views/smart-view-fields";
import { applySmartViewFilters } from "@/components/views/smart-view-filtering";
import { cardPillColumn, filterSummary, viewCellKind } from "@/components/views/view-display";
import { WORKING_ROW_ACTIONS } from "@/components/views/view-row-actions";
import { saveDisplaySettings } from "@/lib/date-format";
import type { FilterCondition } from "@/types/filters";

// UI review 23 Dec 2026, P7 (tasks), P9 (views), P10 (lists), P11 (call center).
const read = (path: string) => readFileSync(path, "utf8");
const now = new Date("2026-12-23T10:00:00Z");
const past = "2026-12-22T10:00:00Z";
const future = "2026-12-24T10:00:00Z";

describe("tasks: one red label", () => {
  it("says Overdue once, even when the service level is missed too", () => {
    expect(taskTimingLabel({ status: "TODO", dueAt: past, slaTarget: past, slaStatus: "BREACHED" }, now)).toBe("Overdue");
    expect(taskTimingLabel({ status: "TODO", dueAt: future, slaStatus: "BREACHED" }, now)).toBe("Past target time");
    expect(taskTimingLabel({ status: "TODO", dueAt: future }, now)).toBeNull();
    expect(taskTimingLabel({ status: "COMPLETED", dueAt: past, slaStatus: "BREACHED" }, now)).toBeNull();
  });
});

describe("a view's task tab: Overdue, Today, Upcoming, Completed", () => {
  it("counts and lists open work only, so a cancelled or completed task is never overdue", () => {
    const tasks = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "cancelled"].map((status) => ({ status, dueAt: past }));
    const overdue = applySmartViewFilters(tasks.map((task) => ({ ...task, due: taskDueSegment(task, now) })), { logic: "AND", conditions: [{ id: "1", field: "due", operator: "equals", value: "overdue" }] });
    expect(overdue.map((task) => task.status)).toEqual(["OPEN", "IN_PROGRESS"]);
    expect(taskDueSegment({ status: "COMPLETED", dueAt: past }, now)).toBe("completed");
    expect(taskDueSegment({ status: "OPEN", dueAt: "2026-12-26T10:00:00Z" }, now)).toBe("upcoming");
    expect(taskDueSegment({ status: "CANCELLED", dueAt: "2026-12-26T10:00:00Z" }, now)).toBe("");
    expect(taskDueSegment({ status: "OPEN", dueAt: null }, now)).toBe("");
  });

  it("goes by the workspace's day, not the browser's", () => {
    const data = new Map<string, string>();
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      localStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) },
    }));
    vi.useFakeTimers({ now });
    try {
      saveDisplaySettings({ timezone: "Pacific/Auckland" }); // 11 at night there: its day ends at 11:00 UTC
      expect(taskDueSegment({ status: "OPEN", dueAt: "2026-12-23T10:30:00Z" })).toBe("today");
      expect(taskDueSegment({ status: "OPEN", dueAt: "2026-12-23T11:30:00Z" })).toBe("upcoming");
      const createdToday = (rows: Array<{ createdAt: string }>) => applySmartViewFilters(rows, { logic: "AND", conditions: [{ id: "1", field: "createdAt", operator: "equals", value: "__DATE_TODAY__" }] }).map((row) => row.createdAt);
      expect(createdToday([{ createdAt: "2026-12-22T10:30:00Z" }, { createdAt: "2026-12-22T11:30:00Z" }, { createdAt: "2026-12-23T09:00:00Z" }])).toEqual(["2026-12-22T11:30:00Z", "2026-12-23T09:00:00Z"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("call center: empty boxes become one line", () => {
  it("joins the names", () => {
    expect(emptyBoxesText([])).toBeNull();
    expect(emptyBoxesText(["callbacks"])).toBe("No callbacks.");
    expect(emptyBoxesText(["live calls", "callbacks", "voicemails"])).toBe("No live calls, callbacks or voicemails.");
  });
});

describe("views: the filter in words", () => {
  const fields = getSmartViewFields("LEADS", { leadStatuses: [{ label: "Application started", value: "APPLICATION_STARTED" }, { label: "New", value: "NEW" }], users: [{ label: "Asha", value: "u1" }] });
  const condition = (field: string, operator: FilterCondition["operator"], value: unknown): FilterCondition => ({ id: field, field, operator, value });

  it("names fields, values and the logic", () => {
    expect(filterSummary("Leads", { logic: "AND", conditions: [] }, fields)).toBe("All leads");
    expect(filterSummary("Leads", { logic: "AND", conditions: [condition("status", "in", ["APPLICATION_STARTED", "NEW"]), condition("ownerId", "equals", "u1")] }, fields))
      .toBe("Leads where Status is any of Application started or New and Owner is Asha");
    expect(filterSummary("Leads", { logic: "OR", conditions: [condition("email", "is_empty", ""), condition("score", "greater_than", 50)] }, fields))
      .toBe("Leads where Email is empty or Score is more than 50");
  });

  it("never shows a record id", () => {
    const id = "0b6f0c1e-4c1d-4a53-9e0f-2d8b1f3a7c55";
    expect(filterSummary("Leads", { logic: "AND", conditions: [condition("ownerId", "equals", id)] }, fields)).toBe("Leads where Owner is a chosen record");
  });

  it("shows statuses as pills, and one of them on a phone card", () => {
    expect([viewCellKind("LEADS", "status"), viewCellKind("TASKS", "status"), viewCellKind("PAYOUTS", "status"), viewCellKind("OPPORTUNITIES", "priority"), viewCellKind("LEADS", "name")])
      .toEqual(["leadStatus", "taskStatus", "neutralPill", "priority", "plain"]);
    expect(cardPillColumn("LEADS", ["name", "email", "status"])).toBe("status");
    expect(cardPillColumn("LEADS", ["name", "email"])).toBeNull();
  });

  it("the row menu handles every action the editor offers for leads, opportunities and tasks", () => {
    for (const recordType of ["LEADS", "OPPORTUNITIES", "TASKS"] as const) for (const action of getSmartViewQuickActions(recordType)) expect(WORKING_ROW_ACTIONS.has(action.value), action.value).toBe(true);
    expect(WORKING_ROW_ACTIONS.has("mark_paid")).toBe(false);
  });
});

describe("views and lists: words and layout", () => {
  const views = read("src/app/dashboard/views/page.tsx");
  const dialog = read("src/components/views/save-view-dialog.tsx");
  const lists = read("src/app/dashboard/lists/page.tsx");
  const list = read("src/app/dashboard/lists/[id]/page.tsx");

  it("one name, no uppercase labels, one Refresh, phone cards", () => {
    for (const source of [views, dialog]) expect(source).not.toMatch(/Smart View[s"< ]/);
    expect(dialog).not.toContain("uppercase");
    expect(views.match(/onClick=\{refresh\}/g)).toHaveLength(1);
    for (const source of [views, lists, list]) expect(source).toContain("mobileCard=");
    expect(lists).toContain('title="Lists"');
    for (const source of [lists, list]) expect(source).not.toMatch(/text-primary hover:underline|text-destructive/);
  });

  it("asks only for lists the person may read (B10)", () => {
    expect(views).toContain("if (!canListUsers) return;");
    expect(dialog).toContain('needsPartners ? fetchCached("partners"');
    expect(dialog).toContain('canShare ? fetchCached("roles"');
  });
});
