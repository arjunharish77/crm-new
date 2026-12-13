import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NBA_ACTION_LABELS, nbaOutcomeFor } from "@/lib/next-best-action-labels";

describe("recommended actions say what really happens", () => {
  it("labels channel actions as the task they create", () => {
    expect(NBA_ACTION_LABELS.CALL_LEAD).toBe("Create a call task");
    expect(NBA_ACTION_LABELS.SEND_EMAIL).toBe("Create an email task");
    expect(NBA_ACTION_LABELS.SEND_WHATSAPP).toBe("Create a WhatsApp task");
    expect(NBA_ACTION_LABELS.SEND_SMS).toBe("Create an SMS task");
    expect(NBA_ACTION_LABELS.ESCALATE_TO_MANAGER).toBe("Create a task for the manager");
    expect(Object.values(NBA_ACTION_LABELS).join(" ")).not.toMatch(/Call this lead|Send an email|Send a WhatsApp|Send an SMS/);
  });

  it("describes a created task with a link to it", () => {
    expect(nbaOutcomeFor("CALL_LEAD", { id: "task-9", title: "Call Asha" })).toEqual({
      kind: "TASK", id: "task-9", message: 'Task created: "Call Asha".', href: "/dashboard/tasks?taskId=task-9", linkLabel: "Open task",
    });
  });

  it("describes other outcomes without a link", () => {
    expect(nbaOutcomeFor("SCHEDULE_ACTIVITY", { id: "act-1" })).toMatchObject({ kind: "ACTIVITY", href: null, message: "Activity scheduled." });
    expect(nbaOutcomeFor("ASSIGN_OWNER", { id: "lead-1" })).toMatchObject({ kind: "RECORD", href: null, message: "Owner changed." });
    expect(nbaOutcomeFor("DO_NOTHING", null)).toMatchObject({ kind: "NONE", href: null });
  });

  it("the panel uses these labels and shows the link after Accept", () => {
    const panel = readFileSync(join(process.cwd(), "src/components/next-best-action/nba-panel.tsx"), "utf8");
    expect(panel).toContain('from "@/lib/next-best-action-labels"');
    expect(panel).not.toContain("Call this lead");
    expect(panel).toMatch(/lastOutcome\.href/);
    expect(panel).toMatch(/role="status"/);
  });
});
