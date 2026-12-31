import { queryOne } from "@/lib/db/query";
import { formAnswersByFieldId, formVisibility, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { answersOnRecords, conditionSources, formAnswersNotAbout, linkedModules, targetOf, type FormAnswersOnRecord, type LinkedRecords, type RecordModule } from "@/lib/forms/record-questions";
import { ruleFieldsFromRows } from "@/lib/field-rules";
import { formModulesAnswered, splitFormPayloadByModule, type FormModule } from "@/lib/forms/form-answers";
import { canUseModule } from "@/lib/module-access";
import { isActivityVisibleForTenant } from "@/lib/repositories/activities-postgres";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { listAvailableFormsForPlacement, submitContextualForm, type FormSubmissionLink } from "@/lib/repositories/forms-postgres";
import { filterVisibleLeadIds, getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";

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

function layoutOf(form: any): FormLayout {
  const config = (form?.config ?? {}) as Record<string, any>;
  return { fields: ((Array.isArray(config.fields) ? config.fields : []) as FormFieldLike[]).filter((field) => field && typeof field.id === "string"), tabs: config.tabs, sections: config.sections };
}

// The answers to the questions the form shows for these answers and the records' own values: a hidden
// question's answer is dropped by the shared rules on save, so it must neither count as an answer nor need
// a permission. `dropped`: the questions left out that way although an answer was sent.
function shownAnswers(layout: FormLayout, answers: Record<string, unknown>, onRecord: FormAnswersOnRecord): { kept: Record<string, unknown>; dropped: FormFieldLike[] } {
  const sent = formAnswersByFieldId(layout.fields, answers);
  const { fieldIds } = formVisibility(layout, { ...formAnswersNotAbout(onRecord, sent), ...onRecord.answers });
  const kept: Record<string, unknown> = {};
  const dropped: FormFieldLike[] = [];
  for (const field of layout.fields) {
    const key = [field.mapping, field.label, field.id].find((name) => name && Object.prototype.hasOwnProperty.call(answers, name) && answers[name] !== undefined);
    if (!key) continue;
    if (fieldIds.has(field.id)) kept[key] = answers[key];
    else if (answers[key] !== "" && answers[key] !== null && answers[key] !== false) dropped.push(field);
  }
  return { kept, dropped };
}

/**
 * What the linked records say about the questions on them. The caller has checked that this person can open
 * each record; they are read as this person sees them, so a field hidden from them counts as empty here as
 * it does in their browser, and what is shown can't tell its value. Read only when a question about a new
 * record is shown or not by an answer about an existing one.
 */
async function answersOnRecord(user: FormFillUser, layout: FormLayout, placement: (typeof FORM_FILL_PLACEMENTS)[number], link: FormSubmissionLink): Promise<FormAnswersOnRecord> {
  const linked = new Set<string>(linkedModules(link));
  const moduleOf = new Map(layout.fields.map((field) => [field.id, targetOf(field, placement).module]));
  const questions = new Set(layout.fields.filter((field) => linked.has(moduleOf.get(field.id)!)).map((field) => field.id));
  const sources = new Map(layout.fields.filter((field) => !questions.has(field.id)).map((field) => [field.id, [...conditionSources(layout, field.id)].filter((id) => questions.has(id))]));
  const needed = new Set([...sources.values()].flat().map((id) => moduleOf.get(id) as RecordModule));
  if (!needed.size) return { questions, answers: {}, undecided: new Set() };

  const records: LinkedRecords = {};
  const read = async (module: "lead" | "opportunity", id: string) => {
    const values = (module === "lead" ? await getLeadForTenant(user as any, id) : await getOpportunityForTenant(user as any, id)) as Record<string, unknown> | null;
    if (!values) throw new Error("FORM_FILL_RECORD_NOT_FOUND");
    const typeId = module === "opportunity" ? ((values.opportunityTypeId as string | null) ?? null) : null;
    const fields = ruleFieldsFromRows(await listCustomFieldDefinitions(user.tenantId!, module === "lead" ? "LEAD" : "OPPORTUNITY", typeId));
    records[module] = { id, values, fields, access: fieldPermissionMap(user as any, module === "lead" ? "leads" : "opportunities", typeId) };
  };
  // An activity isn't read: a question that depends on one is treated as undecided.
  if (needed.has("lead") && link.leadId) await read("lead", link.leadId);
  if (needed.has("opportunity") && link.opportunityId) await read("opportunity", link.opportunityId);
  const timeZone = await getTenantTimeZone(user.tenantId);
  const two = (value: number) => String(value).padStart(2, "0");
  const wall = (value: unknown, time: boolean) => {
    const date = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(date.getTime())) return "";
    const at = zonedWallClockParts(date, timeZone);
    return `${at.year}-${two(at.month)}-${two(at.day)}${time ? `T${two(at.hour)}:${two(at.minute)}` : ""}`;
  };
  const { answers, unknown } = answersOnRecords({ fields: layout.fields, placement, context: link, records, dates: { day: (value) => wall(value, false), minute: (value) => wall(value, true) } });
  return { questions, answers, undecided: new Set([...sources].filter(([, ids]) => ids.some((id) => unknown.has(id))).map(([id]) => id)) };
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

  const layout = layoutOf(form);
  const onRecord = await answersOnRecord(user, layout, placement, link);
  const { kept, dropped } = shownAnswers(layout, input.answers, onRecord);
  const answered = formModulesAnswered(splitFormPayloadByModule(form, kept));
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

  const saved = await submitContextualForm({ id: user.id, tenantId: user.tenantId }, form.id, input.answers, link, async (leadId, client) => (await filterVisibleLeadIds(user as any, [leadId], client)).has(leadId), onRecord);
  // An answer to a question that isn't asked for the record as it is now (a colleague changed it): said, not lost in silence.
  const lost = onRecord.questions.size ? dropped.filter((field) => !onRecord.questions.has(field.id)) : [];
  return lost.length ? { ...saved, warnings: [...(saved.warnings ?? []), ...lost.map((field) => `“${field.label || "An answer"}” wasn't saved: the question isn't asked for the record as it is now.`)] } : saved;
}
