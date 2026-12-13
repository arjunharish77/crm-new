// What each recommended action really does when accepted (lib/server/next-best-action.ts
// executeRecommendation). Channel actions create a task for the owner -- the CRM never calls or
// messages a customer because a recommendation was clicked -- so they are labelled as tasks.
export const NBA_ACTION_LABELS: Record<string, string> = {
  CREATE_TASK: "Create a follow-up task",
  CALL_LEAD: "Create a call task",
  SEND_EMAIL: "Create an email task",
  SEND_WHATSAPP: "Create a WhatsApp task",
  SEND_SMS: "Create an SMS task",
  ASSIGN_OWNER: "Reassign the owner",
  ADD_TO_LIST: "Add to a list",
  UPDATE_FIELD: "Update a field",
  SCHEDULE_ACTIVITY: "Schedule an activity",
  ESCALATE_TO_MANAGER: "Create a task for the manager",
  DO_NOTHING: "No action needed",
};

export type NbaOutcome = {
  kind: "TASK" | "ACTIVITY" | "RECORD" | "NONE";
  id: string | null;
  message: string;
  href: string | null;
  linkLabel: string | null;
};

const TASK_ACTIONS = new Set(["CREATE_TASK", "CALL_LEAD", "SEND_EMAIL", "SEND_WHATSAPP", "SEND_SMS", "ESCALATE_TO_MANAGER"]);

// What accepting created or changed, for the panel's confirmation and its link.
export function nbaOutcomeFor(actionType: string, result: unknown): NbaOutcome {
  const row = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  const id = typeof row?.id === "string" ? row.id : null;
  if (TASK_ACTIONS.has(actionType) && id) {
    const title = typeof row?.title === "string" && row.title ? row.title : "Follow up";
    return { kind: "TASK", id, message: `Task created: "${title}".`, href: `/dashboard/tasks?taskId=${encodeURIComponent(id)}`, linkLabel: "Open task" };
  }
  if (actionType === "SCHEDULE_ACTIVITY") return { kind: "ACTIVITY", id, message: "Activity scheduled.", href: null, linkLabel: null };
  if (actionType === "ASSIGN_OWNER") return { kind: "RECORD", id, message: "Owner changed.", href: null, linkLabel: null };
  if (actionType === "UPDATE_FIELD") return { kind: "RECORD", id, message: "Field updated.", href: null, linkLabel: null };
  if (actionType === "ADD_TO_LIST") return { kind: "RECORD", id, message: "Added to the list.", href: null, linkLabel: null };
  return { kind: "NONE", id: null, message: "Marked as done.", href: null, linkLabel: null };
}
