// What a form submission may contain: answers to the fields on the form, nothing else.
// Shared by the public submit, the signed-in contextual fill and their tests. No database.

export type FormModule = "lead" | "opportunity" | "activity" | "task";
export type FormModuleData = Record<FormModule, Record<string, unknown>>;

const MODULES: FormModule[] = ["lead", "opportunity", "activity", "task"];

// A hidden field the public renderer adds; people never see or fill it.
export const FORM_HONEYPOT_FIELD = "hp_website_url";

type FieldLike = { id?: string; label?: string; mapping?: string; sourceModule?: string; module?: string; activityTypeId?: string };

function fieldsOf(form: any): FieldLike[] {
  return Array.isArray(form?.config?.fields) ? form.config.fields : [];
}

function own(payload: Record<string, unknown>, key: string | undefined) {
  return key && Object.prototype.hasOwnProperty.call(payload, key) ? payload[key] : undefined;
}

// The renderer sends each answer under the field's mapping (else its label); the in-CRM panel also
// under its id.
function answerFor(field: FieldLike, payload: Record<string, unknown>) {
  const value = own(payload, field.mapping) ?? own(payload, field.label) ?? own(payload, field.id);
  return value === "" ? undefined : value;
}

// The record and field a form question's answer is saved to ("lead.course" -> the lead's "course");
// null when it has none. The one reading of a question's mapping, for saving and for checking.
export function formFieldTarget(field: FieldLike): { module: FormModule; key: string } | null {
  const sourceModule = String(field.sourceModule ?? field.module ?? "").toLowerCase();
  const mapping = String(field.mapping ?? "");
  const [moduleFromMapping, fieldFromMapping] = mapping.includes(".") ? mapping.split(".", 2) : ["", mapping];
  const moduleName = (sourceModule || moduleFromMapping || "lead").toLowerCase() as FormModule;
  const fieldName = fieldFromMapping || mapping || field.label;
  if (!fieldName || !MODULES.includes(moduleName)) return null;
  return { module: moduleName, key: fieldName };
}

// Answers grouped by the record they belong to, keyed by field name. Only fields on the form are
// read: any other key in the payload (status, source, "lead.status", "_context", ...) is ignored.
export function splitFormPayloadByModule(form: any, payload: Record<string, unknown>): FormModuleData {
  const output: FormModuleData = { lead: {}, opportunity: {}, activity: {}, task: {} };
  for (const field of fieldsOf(form)) {
    const rawValue = answerFor(field, payload);
    if (rawValue === undefined) continue;
    const target = formFieldTarget(field);
    if (!target) continue;
    const moduleName = target.module;
    output[moduleName][target.key] = rawValue;
    // Opportunity Type comes only from the real selector field's answer
    // ("opportunity.opportunityTypeId"); authoring-time tags never leak into it.
    if (moduleName === "activity" && field.activityTypeId) output.activity.typeId = field.activityTypeId;
  }
  return output;
}

// The answers as kept on FormSubmission.data: one entry per answered field.
export function formAnswersOnly(form: any, payload: Record<string, unknown>): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const field of fieldsOf(form)) {
    const value = answerFor(field, payload);
    const key = field.mapping || field.label || field.id;
    if (value !== undefined && key) answers[key] = value;
  }
  return answers;
}

export function formModulesAnswered(data: FormModuleData): FormModule[] {
  return MODULES.filter((module) => Object.keys(data[module]).length > 0);
}
