// The automation step "Send WhatsApp Template": what it holds and what can be wrong with it. Browser-safe.
import { templateBlockedReason, templateFields, type TemplateComponent } from "@/lib/whatsapp/templates";

export const WHATSAPP_STEP = "send_whatsapp_template";

export type StepVariable = { source: string; value?: string };
/** Where a blank's value comes from: a fixed text, a lead field or the lead's owner. */
export const VARIABLE_SOURCE = /^(text|(lead|owner)\.[A-Za-z0-9_]{1,100})$/;

export const WHATSAPP_STEP_PROBLEMS = {
  WHATSAPP_OFF: "WhatsApp isn't switched on for this workspace.",
  TEMPLATE_REQUIRED: "choose a template.",
  TEMPLATE_UNAVAILABLE: "its template can't be sent any more. Choose another one.",
  BLANKS_REQUIRED: "choose what fills every blank of the template.",
  NUMBER_UNAVAILABLE: "the number it sends from isn't connected to this template's account any more. Choose another one.",
} as const;
export type WhatsAppStepProblem = keyof typeof WHATSAPP_STEP_PROBLEMS;

export function stepVariables(data: Record<string, unknown>): Record<string, StepVariable> {
  const given = data.variables && typeof data.variables === "object" && !Array.isArray(data.variables) ? (data.variables as Record<string, StepVariable | null>) : {};
  return Object.fromEntries(Object.entries(given).flatMap(([key, item]) =>
    item && typeof item.source === "string" && VARIABLE_SOURCE.test(item.source) ? [[key, item.source === "text" ? { source: "text", value: String(item.value ?? "") } : { source: item.source }]] : []));
}

export function whatsAppStepProblem(data: Record<string, unknown>, template: { status: string; category: string; isHidden?: boolean; components: TemplateComponent[] } | null): WhatsAppStepProblem | null {
  if (!data.templateId) return "TEMPLATE_REQUIRED";
  if (!template || template.isHidden || templateBlockedReason(template)) return "TEMPLATE_UNAVAILABLE";
  const variables = stepVariables(data);
  const filled = (key: string) => variables[key] && (variables[key].source !== "text" || variables[key].value?.trim());
  return templateFields(template.components).every((field) => filled(field.key)) ? null : "BLANKS_REQUIRED";
}
