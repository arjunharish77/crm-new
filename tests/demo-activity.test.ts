import { describe, expect, it } from "vitest";
import { planTasks, planTouches } from "../scripts/demo/activity";
import { generateLeads, makeRng } from "../scripts/demo/data";

const leads = generateLeads(300, makeRng(2026), 3);

describe("demo activity plan", () => {
  it("exactly the requested number of touches, never before the lead existed", () => {
    const touches = planTouches(leads, 600, makeRng(5));
    expect(touches).toHaveLength(600);
    expect(touches.every((touch) => touch.daysAgo <= leads[touch.leadIndex].createdDaysAgo && touch.daysAgo >= 0)).toBe(true);
    expect(new Set(touches.map((touch) => touch.kind))).toEqual(new Set(["call", "counselling", "whatsapp", "campusVisit", "parentMeeting", "note"]));
  });
  it("calls look real: durations only when answered, outcomes match the call", () => {
    const calls = planTouches(leads, 600, makeRng(5)).filter((touch) => touch.kind === "call");
    expect(calls.length).toBeGreaterThan(250);
    for (const call of calls) {
      if (call.callStatus === "completed") expect(call.durationSec).toBeGreaterThanOrEqual(60);
      else expect(call.durationSec ?? 0).toBe(0);
      if (call.callStatus === "no-answer") expect(call.disposition).toBe("noAnswer");
      if (call.callStatus === "missed") expect(call.direction).toBe("INBOUND");
    }
    expect(new Set(calls.map((call) => call.callStatus))).toEqual(new Set(["completed", "no-answer", "busy", "missed"]));
  });
  it("advanced students have more touches than new enquiries", () => {
    const touches = planTouches(leads, 600, makeRng(5));
    const per = (status: string) => { const ids = leads.map((lead, index) => [lead, index] as const).filter(([lead]) => lead.statusKey === status).map(([, index]) => index); return touches.filter((touch) => ids.includes(touch.leadIndex)).length / Math.max(1, ids.length); };
    expect(per("APPLICATION_STARTED")).toBeGreaterThan(per("NEW"));
  });
  it("tasks: some overdue, some upcoming, some done; none for closed students", () => {
    const tasks = planTasks(leads, makeRng(8));
    expect(tasks.some((task) => !task.completed && task.dueDaysFromNow < 0)).toBe(true);
    expect(tasks.some((task) => !task.completed && task.dueDaysFromNow >= 0)).toBe(true);
    expect(tasks.some((task) => task.completed)).toBe(true);
    expect(tasks.every((task) => !["CONVERTED", "LOST"].includes(leads[task.leadIndex].statusKey) || task.completed)).toBe(true);
  });
});
