import { queryOne } from "@/lib/db/query";
import { formAnswersByFieldId, formVisibility, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";
import { formModulesAnswered, splitFormPayloadByModule, type FormModule } from "@/lib/forms/form-answers";
import { canUseModule } from "@/lib/module-access";
import { isActivityVisibleForTenant } from "@/lib/repositories/activities-postgres";
import { listAvailableFormsForPlacement, submitContextualForm, type FormSubmissionLink } from "@/lib/repositories/forms-postgres";
import { filterVisibleLeadIds } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";

// Filling in a form on a record inside the CRM. The public submit endpoint takes no record ids;
// this signed-in path checks every record the fill attaches to.

export const FORM_FILL_PLACEMENTS = ["LEAD_DETAIL", "OPPORTUNITY_DETAIL", "ACTIVITY_DETAIL", "LEAD_CREATE", "OPPORTUNITY_CREATE"] as const;

// The record module a form's answers create, and the role permission needed to create it.
const MODULE_PERMISSION: Record<FormModule, string> = { lead: "leads", opportunity: "opportunities", activity: "activities", task: "tasks" };

type FormFillUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  [key: string]: unknown;
};

// The answers to the questions the form shows for these answers: a hidden question's answer is
// dropped by the shared rules on save, so it must neither count as an answer nor need a permission.
function shownAnswers(form: any, answers: Record<string, unknown>): Record<string, unknown> {
  const config = (form?.config ?? {}) as Record<string, any>;
  const layout: FormLayout = { fields: (Array.isArray(config.fields) ? config.fields : []) as FormFieldLike[], tabs: config.tabs, sections: config.sections };
  const { fieldIds } = formVisibility(layout, formAnswersByFieldId(layout.fields, answers));
  const kept: Record<string, unknown> = {};
  for (const field of layout.fields) {
    if (!fieldIds.has(field.id)) continue;
    for (const key of [field.mapping, field.label, field.id]) {
      if (key && Object.prototype.hasOwnProperty.call(answers, key) && answers[key] !== undefined) {
        kept[key] = answers[key];
        break;
      }
    }
  }
  return kept;
}

const idOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

export async function submitContextualFormForUser(
  user: FormFillUser,
  input: { formId: string; placement: string; context: Record<string, unknown>; answers: Record<string, unknown> },
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const placement = FORM_FILL_PLACEMENTS.find((item) => item === input.placement);
  if (!placement) throw new Error("FORM_FILL_PLACEMENT_INVALID");
  // Same list the panel shows: active, placed here, and visible to this user.
  const form = (await listAvailableFormsForPlacement(user as any, placement)).find((item: any) => item.id === input.formId);
  if (!form) throw new Error("FORM_NOT_AVAILABLE");

  const link: FormSubmissionLink = { leadId: idOf(input.context.leadId), opportunityId: idOf(input.context.opportunityId), activityId: idOf(input.context.activityId) };

  // Every linked record must be one this user can open, and they must belong together.
  if (link.activityId) {
    if (!(await isActivityVisibleForTenant(user as any, link.activityId))) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    const activity = await queryOne<{ leadId: string | null; opportunityId: string | null }>(
      'select "leadId", "opportunityId" from "Activity" where "tenantId" = $1 and id = $2',
      [user.tenantId, link.activityId],
    );
    if (!activity) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    if ((link.leadId && activity.leadId !== link.leadId) || (link.opportunityId && activity.opportunityId !== link.opportunityId)) throw new Error("FORM_FILL_RECORD_MISMATCH");
    link.leadId = link.leadId ?? activity.leadId;
    link.opportunityId = link.opportunityId ?? activity.opportunityId;
  }
  if (link.opportunityId) {
    const opportunity = await getOpportunityForTenant(user as any, link.opportunityId);
    if (!opportunity) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    const parentLeadId = ((opportunity as any).leadId as string | null | undefined) ?? null;
    if (link.leadId && parentLeadId !== link.leadId) throw new Error("FORM_FILL_RECORD_MISMATCH");
    link.leadId = link.leadId ?? parentLeadId;
  }
  if (link.leadId && !(await filterVisibleLeadIds(user as any, [link.leadId])).has(link.leadId)) throw new Error("FORM_FILL_RECORD_NOT_FOUND");

  const answered = formModulesAnswered(splitFormPayloadByModule(form, shownAnswers(form, input.answers)));
  if (!answered.length) throw new Error("FORM_FILL_EMPTY");
  // Answers about a record that already exists are saved by that record's own edit (the panel does
  // this), which applies its field permissions and history.
  if ((answered.includes("lead") && link.leadId) || (answered.includes("opportunity") && link.opportunityId) || (answered.includes("activity") && link.activityId)) {
    throw new Error("FORM_FILL_EDIT_RECORD");
  }
  const createsLead = !link.leadId && !link.opportunityId && !link.activityId;
  const needed = new Set<FormModule>(answered);
  if (createsLead) needed.add("lead");
  for (const record of needed) {
    if (!canUseModule(user as any, MODULE_PERMISSION[record], "write")) throw new Error(`FORM_FILL_MODULE_WRITE:${MODULE_PERMISSION[record]}`);
  }

  return submitContextualForm({ id: user.id, tenantId: user.tenantId }, form.id, input.answers, link, async (leadId) => (await filterVisibleLeadIds(user as any, [leadId])).has(leadId));
}
