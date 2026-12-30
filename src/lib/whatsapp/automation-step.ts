// The automation step "Send WhatsApp Template": what it holds and what can be wrong with it. Browser-safe.
import { PORTAL_FIELDS, portalFieldsOf } from "@/lib/automation-portal-triggers";
import { blankRules, blankSettings, type MergeField } from "@/lib/whatsapp/blanks";
import { templateBlockedReason, type TemplateComponent } from "@/lib/whatsapp/templates";

export const WHATSAPP_STEP = "send_whatsapp_template";

/** `fallback`: the words used when the field is empty for the lead (W12). */
export type StepVariable = { source: string; value?: string; fallback?: string };
/**
 * Where a blank's value comes from: a fixed text, or a field of the lead, of the opportunity (W13), of the
 * lead's owner, of the sender (for an automation: the lead's owner) or the workspace's name.
 */
const VARIABLE_SOURCE = /^(text|workspace\.name|(lead|opportunity|owner|sender)\.[A-Za-z0-9_]{1,100})$/;

// A detail of what happened on a portal ("portal.feeName"). Only an automation that a portal starts has these, so
// they are sources of a step and never a template's own default (owner, 30 Dec 2026).
/** A template's button holds the address itself and takes only what comes after it. */
const LINK_END = { source: "portal.linkEnd", label: "End of the link (for a button)" } as const;
const PORTAL_BLANKS = [...PORTAL_FIELDS.filter((field) => field.token).map(({ key, label }) => ({ source: key as string, label: label as string })), LINK_END];
export const PORTAL_BLANK_SOURCES: readonly string[] = PORTAL_BLANKS.map((field) => field.source);
/** The portal's details a blank can take when this starts the automation; none for any other trigger. */
export function portalBlanksOf(triggerType: unknown): MergeField[] {
  const has = new Set<string>(portalFieldsOf(triggerType).map((field) => field.key));
  return has.size ? PORTAL_BLANKS.filter((field) => field === LINK_END || has.has(field.source)).map((field) => ({ ...field, group: "Portal" })) : [];
}
const isSource = (source: string) => VARIABLE_SOURCE.test(source) || PORTAL_BLANK_SOURCES.includes(source);
/** The step with each portal detail as the words it stands for now; an empty one takes the blank's fallback. */
export function withPortalWords(data: Record<string, unknown>, words: Readonly<Record<string, string>>): Record<string, unknown> {
  return { ...data, variables: Object.fromEntries(Object.entries(stepVariables(data)).map(([key, item]) => [key, PORTAL_BLANK_SOURCES.includes(item.source) ? { source: "text", value: words[item.source]?.trim() || item.fallback || "" } : item])) };
}

export const WHATSAPP_STEP_PROBLEMS = {
  WHATSAPP_OFF: "WhatsApp isn't switched on for this workspace.",
  TEMPLATE_REQUIRED: "choose a template.",
  TEMPLATE_UNAVAILABLE: "its template can't be sent any more. Choose another one.",
  BLANKS_REQUIRED: "choose what fills every blank of the template.",
  NUMBER_UNAVAILABLE: "the number it sends from isn't connected to this template's account any more. Choose another one.",
  TEMPLATE_NOT_ON_NUMBER: "its template may not be sent from the chosen number any more. Choose another number or another template.",
  PORTAL_DETAIL: "a blank takes a portal detail that this automation's trigger doesn't have. Choose something else for it.",
  TEMPLATE_NOT_SET_UP: "its template's picture, video, file, place or offer end isn't set yet. Set it in Settings › WhatsApp › Templates.",
} as const;
export type WhatsAppStepProblem = keyof typeof WHATSAPP_STEP_PROBLEMS;

export function stepVariables(data: Record<string, unknown>): Record<string, StepVariable> {
  const given = data.variables && typeof data.variables === "object" && !Array.isArray(data.variables) ? (data.variables as Record<string, StepVariable | null>) : {};
  return Object.fromEntries(Object.entries(given).flatMap(([key, item]) =>
    item && typeof item.source === "string" && isSource(item.source)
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

/** `triggerType`: what starts the automation, which decides the portal details its blanks can take. */
export function whatsAppStepProblem(data: Record<string, unknown>, template: StepTemplate | null, triggerType?: unknown): WhatsAppStepProblem | null {
  if (!data.templateId) return "TEMPLATE_REQUIRED";
  // An automation is the one place a login-code template is sent from (W15).
  if (!template || template.isHidden || templateBlockedReason(template, "automation")) return "TEMPLATE_UNAVAILABLE";
  const variables = stepVariables(data);
  const filled = (key: string) => variables[key] && (variables[key].source !== "text" || variables[key].value?.trim());
  const rules = blankRules({ components: template.components, category: template.category, variables: template.variables });
  if (rules.some((rule) => isTemplatesOwn(rule.kind) && !rule.hasDefault)) return "TEMPLATE_NOT_SET_UP";
  const chosen = rules.filter((rule) => !isTemplatesOwn(rule.kind));
  if (!chosen.every((rule) => filled(rule.key))) return "BLANKS_REQUIRED";
  const has = new Set(portalBlanksOf(triggerType).map((field) => field.source));
  return chosen.some((rule) => PORTAL_BLANK_SOURCES.includes(variables[rule.key].source) && !has.has(variables[rule.key].source)) ? "PORTAL_DETAIL" : null;
}
