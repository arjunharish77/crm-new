import { queryOne } from "@/lib/db/query";
import { assertRecordVisibleForUser, type TenantUser } from "@/lib/server/crm";
import { TaskLinkNotAllowedError } from "@/lib/server/task-link-error";
import type { TaskInput } from "@/lib/server/tasks";

const RECORD_LINKS = [
  ["leadId", "LEAD", "lead"],
  ["opportunityId", "OPPORTUNITY", "opportunity"],
  ["activityId", "ACTIVITY", "activity"],
  ["parentTaskId", "TASK", "parent task"],
] as const;

const PEOPLE = [
  ["ownerId", "The person this task is for"],
  ["escalateToUserId", "The person to escalate to"],
] as const;

type Links = Partial<Pick<TaskInput, "leadId" | "opportunityId" | "activityId" | "parentTaskId" | "ownerId" | "escalateToUserId" | "queueId">>;

/**
 * For a task a person (or an agent acting for one) creates or changes: every record it is linked to must be
 * one they can open, and its owner, escalation person and queue must belong to their workspace. Without it, a
 * task could be linked to any lead and would then show that lead's name and email (26 Dec 2026).
 *
 * A link the task already has is not checked again: someone may be given a task on a lead they can't open.
 * The CRM's own tasks (automations, call-backs) don't come through here.
 */
export async function assertTaskLinksAllowed(user: TenantUser, input: Links | null | undefined, existing?: Links | null) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const changed = (field: keyof Links) => (input?.[field] && input[field] !== existing?.[field] ? String(input[field]) : null);

  for (const [field, type, label] of RECORD_LINKS) {
    const id = changed(field);
    if (!id) continue;
    try {
      await assertRecordVisibleForUser(user, type, id);
    } catch (error) {
      if (error instanceof Error && error.message === "RECORD_NOT_FOUND") throw new TaskLinkNotAllowedError(field, `The ${label} was not found, or you can't open it.`);
      throw error;
    }
  }
  for (const [field, label] of PEOPLE) {
    const id = changed(field);
    if (!id || id === user.id) continue;
    const person = await queryOne('select id from "User" where "tenantId" = $1 and id = $2 and "deletedAt" is null limit 1', [user.tenantId, id]);
    if (!person) throw new TaskLinkNotAllowedError(field, `${label} was not found in this workspace.`);
  }
  const queueId = changed("queueId");
  if (queueId) {
    const queue = await queryOne('select id from "Team" where "tenantId"::text = $1 and id::text = $2 limit 1', [user.tenantId, queueId]);
    if (!queue) throw new TaskLinkNotAllowedError("queueId", "The queue was not found in this workspace.");
  }
}
