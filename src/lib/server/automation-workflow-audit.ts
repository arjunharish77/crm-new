import { AUTOMATION_NODE_TYPES, AUTOMATION_RETIRED_STEP_TYPES, assertWorkflowFieldsWritable } from "@/lib/repositories/automations-postgres";
import type { Queryable } from "@/lib/db/query";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";

// What changes for an existing workflow under the automation engine's stricter rules: a step with a
// field automations can't write, an unknown step, or a webhook to an unsafe address now fails its
// runs (blocking); the other kinds are for the owner to know about.
export type WorkflowProblemKind = "UNKNOWN_STEP" | "RETIRED_STEP" | "FIELD_NOT_WRITABLE" | "UNSAFE_WEBHOOK_URL" | "OUTBOUND_STEP" | "STEP_STARTS_WORKING";
export type WorkflowProblem = { nodeId: string; label: string; kind: WorkflowProblemKind; detail: string };

// Steps the builder offered that never ran before; they do real work from now on.
const STEPS_THAT_START_WORKING = new Set(["distribute_lead", "distribute_opportunity", "calculate_commission", "award_points", "evaluate_badges"]);
const BLOCKING: ReadonlySet<WorkflowProblemKind> = new Set(["UNKNOWN_STEP", "RETIRED_STEP", "FIELD_NOT_WRITABLE", "UNSAFE_WEBHOOK_URL"]);

export function isBlockingProblem(problem: WorkflowProblem) {
  return BLOCKING.has(problem.kind);
}

export async function auditAutomationWorkflow(tenantId: string, workflow: unknown, client?: Queryable): Promise<WorkflowProblem[]> {
  const nodes = workflow && typeof workflow === "object" && Array.isArray((workflow as any).nodes) ? (workflow as any).nodes : [];
  const problems: WorkflowProblem[] = [];
  for (const node of nodes) {
    const data = (node?.data ?? {}) as Record<string, unknown>;
    const type = data.type;
    if (type === undefined || type === null || type === "") continue;
    const nodeId = String(node?.id ?? "");
    const label = String(data.label ?? type);
    const add = (kind: WorkflowProblemKind, detail: string) => problems.push({ nodeId, label, kind, detail });
    if (typeof type === "string" && AUTOMATION_RETIRED_STEP_TYPES.has(type)) {
      add("RETIRED_STEP", type);
      continue;
    }
    if (typeof type !== "string" || !AUTOMATION_NODE_TYPES.has(type)) {
      add("UNKNOWN_STEP", String(type));
      continue;
    }
    try {
      await assertWorkflowFieldsWritable(tenantId, { nodes: [node] }, client);
    } catch (error) {
      add("FIELD_NOT_WRITABLE", error instanceof Error ? error.message : String(error));
    }
    if (type === "webhook") {
      const url = String(data.url ?? "");
      const method = String(data.method ?? "POST").toUpperCase();
      if (url) {
        try {
          await assertSafeOutboundUrl(url);
        } catch (error) {
          add("UNSAFE_WEBHOOK_URL", `${url}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      add("OUTBOUND_STEP", `${method} ${url}`);
    }
    if (type === "call_app_action") add("OUTBOUND_STEP", `app ${String(data.appId ?? "?")} action ${String(data.actionKey ?? "?")}`);
    if (STEPS_THAT_START_WORKING.has(type)) add("STEP_STARTS_WORKING", type);
  }
  return problems;
}
