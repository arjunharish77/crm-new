import type { Queryable } from "@/lib/db/query";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";

// An automation's update step may set a lead's status only to one of the workspace's active
// statuses (by key or label). A run would refuse anything else (LEAD_STATUS_UNKNOWN) and fail
// every time, so it is refused when the workflow goes live instead, next to the field check.
// Values made from template tokens ("{{...}}") are only known at run time and aren't checked here.

type Node = { data?: Record<string, unknown> | null };

const stripLead = (field: string) => field.replace(/^lead\./, "");

export function leadStatusValuesInWorkflow(trigger: unknown, workflow: unknown): string[] {
  const triggerType = String((trigger as any)?.type ?? "");
  const nodes: Node[] = Array.isArray((workflow as any)?.nodes) ? (workflow as any).nodes : [];
  const values: string[] = [];
  for (const node of nodes) {
    const data = node?.data ?? {};
    const type = String(data.type ?? "");
    if (type !== "update_lead" && type !== "update_field") continue;
    const updates = Array.isArray(data.updates) ? (data.updates as Array<Record<string, unknown>>) : data.field ? [{ field: data.field, value: data.value }] : [];
    for (const item of updates) {
      const field = String(item.field ?? "");
      // update_field writes the run's own record: a bare "status" on an opportunity trigger is the
      // opportunity's.
      const isLeadStatus = type === "update_lead" ? stripLead(field) === "status" : field === "lead.status" || (field === "status" && !triggerType.startsWith("OPPORTUNITY"));
      const value = typeof item.value === "string" ? item.value.trim() : "";
      if (isLeadStatus && value && !value.includes("{{")) values.push(value);
    }
  }
  return values;
}

export async function assertWorkflowLeadStatusesKnown(tenantId: string | null, trigger: unknown, workflow: unknown, client?: Queryable) {
  for (const value of leadStatusValuesInWorkflow(trigger, workflow)) {
    try {
      await resolveLeadStatusForWrite(tenantId, value, null, client);
    } catch (error) {
      if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") throw new Error(`AUTOMATION_LEAD_STATUS_UNKNOWN:${value}`);
      throw error;
    }
  }
}
