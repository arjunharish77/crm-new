import { describe, expect, it } from "vitest";
import { calculateTaskSlaPerformanceReport } from "@/lib/server/inbuilt-reports";

const now = new Date("2026-12-23T06:00:00Z");
const task = (fields: Record<string, unknown>) => ({ ownerId: "u1", status: "OPEN", dueAt: null, slaTarget: null, completedAt: null, slaStatus: null, ...fields });
const totals = (...tasks: any[]) => calculateTaskSlaPerformanceReport(tasks, [{ id: "u1", name: "Asha" }], new Map(), now).totals;

describe("Task deadlines report", () => {
  it("goes by the times, not the stored result", () => {
    const early = task({ status: "COMPLETED", dueAt: "2026-12-20T06:00:00Z", completedAt: "2026-12-19T06:00:00Z", slaStatus: "BREACHED" });
    const late = task({ status: "COMPLETED", dueAt: "2026-12-20T06:00:00Z", completedAt: "2026-12-21T06:00:00Z", slaStatus: "MET" });
    expect(totals(early, late)).toMatchObject({ completionMet: 1, completionBreaches: 1 });
  });
  it("an open task is late once its deadline passes, and never on time", () => {
    expect(totals(task({ dueAt: "2026-12-22T06:00:00Z" }), task({ dueAt: "2026-12-24T06:00:00Z" }))).toMatchObject({ completionMet: 0, completionBreaches: 1 });
  });
  it("uses the priority's time limit only without a due date, and leaves cancelled tasks out", () => {
    expect(totals(task({ dueAt: "2026-12-24T06:00:00Z", slaTarget: "2026-12-22T06:00:00Z" }), task({ slaTarget: "2026-12-22T06:00:00Z" }), task({ status: "CANCELLED", dueAt: "2026-12-01T06:00:00Z", slaStatus: "BREACHED" }))).toMatchObject({ totalTasks: 3, completionMet: 0, completionBreaches: 1 });
  });
});
