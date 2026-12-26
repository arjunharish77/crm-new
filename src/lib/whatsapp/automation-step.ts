// The automation step "Send WhatsApp Template": what it holds and what can be wrong with it. Browser-safe.
import { blankRules, blankSettings } from "@/lib/whatsapp/blanks";
import { templateBlockedReason, type TemplateComponent } from "@/lib/whatsapp/templates";

export const WHATSAPP_STEP = "send_whatsapp_template";

/** `fallback`: the words used when the field is empty for the lead (W12). */
export type StepVariable = { source: string; value?: string; fallback?: string };
/**
 * Where a blank's value comes from: a fixed text, or a field of the lead, of the opportunity (W13), of the
 * lead's owner, of the sender (for an automation: the lead's owner) or the workspace's name.
 */
export const VARIABLE_SOURCE = /^(text|workspace\.name|(lead|opportunity|owner|sender)\.[A-Za-z0-9_]{1,100})$/;

export const WHATSAPP_STEP_PROBLEMS = {
  WHATSAPP_OFF: "WhatsApp isn't switched on for this workspace.",
  TEMPLATE_REQUIRED: "choose a template.",
  TEMPLATE_UNAVAILABLE: "its template can't be sent any more. Choose another one.",
  BLANKS_REQUIRED: "choose what fills every blank of the template.",
  NUMBER_UNAVAILABLE: "the number it sends from isn't connected to this template's account any more. Choose another one.",
  TEMPLATE_NOT_ON_NUMBER: "its template may not be sent from the chosen number any more. Choose another number or another template.",
  TEMPLATE_NOT_SET_UP: "its template's picture, video, file, place or offer end isn't set yet. Set it in Settings › WhatsApp › Templates.",
} as const;
export type WhatsAppStepProblem = keyof typeof WHATSAPP_STEP_PROBLEMS;

export function stepVariables(data: Record<string, unknown>): Record<string, StepVariable> {
  const given = data.variables && typeof data.variables === "object" && !Array.isArray(data.variables) ? (data.variables as Record<string, StepVariable | null>) : {};
  return Object.fromEntries(Object.entries(given).flatMap(([key, item]) =>
    item && typeof item.source === "string" && VARIABLE_SOURCE.test(item.source)
      ? [[key, item.source === "text" ? { source: "text", value: String(item.value ?? "") } : { source: item.source, ...(typeof item.fallback === "string" && item.fallback.trim() ? { fallback: item.fallback } : {}) }]] : []));
}

type StepTemplate = { status: string; category: string; isHidden?: boolean; components: TemplateComponent[]; variables?: unknown };
/** The blanks an automation's step doesn't choose: a heading's file or place and an offer's end are the template's own (W15). */
const isTemplatesOwn = (kind: string) => kind === "file" || kind === "location" || kind === "expiry";

/**
 * What fills the blanks of an automation's message: the step's choices for words (a coupon code and a
 * login code are words too), and the template's own defaults for a heading's file or place and an
 * offer's end.
 */
export function stepSettings(data: Record<string, unknown>, template: Pick<StepTemplate, "components" | "category" | "variables">): Record<string, unknown> {
  const own = blankSettings(template.variables);
  const kept = blankRules({ components: template.components, category: template.category, variables: template.variables }).filter((rule) => isTemplatesOwn(rule.kind) && own[rule.key]).map((rule) => [rule.key, own[rule.key]]);
  return { ...stepVariables(data), ...Object.fromEntries(kept) };
}

export function whatsAppStepProblem(data: Record<string, unknown>, template: StepTemplate | null): WhatsAppStepProblem | null {
  if (!data.templateId) return "TEMPLATE_REQUIRED";
  // An automation is the one place a login-code template is sent from (W15).
  if (!template || template.isHidden || templateBlockedReason(template, "automation")) return "TEMPLATE_UNAVAILABLE";
  const variables = stepVariables(data);
  const filled = (key: string) => variables[key] && (variables[key].source !== "text" || variables[key].value?.trim());
  const rules = blankRules({ components: template.components, category: template.category, variables: template.variables });
  if (rules.some((rule) => isTemplatesOwn(rule.kind) && !rule.hasDefault)) return "TEMPLATE_NOT_SET_UP";
  return rules.filter((rule) => !isTemplatesOwn(rule.kind)).every((rule) => filled(rule.key)) ? null : "BLANKS_REQUIRED";
}
