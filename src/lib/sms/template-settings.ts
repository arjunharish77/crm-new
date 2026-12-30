// What an SMS template needs besides its text, kept in the template's metadata under "sms", and finding which
// template an SMS was written from. Pure: used by the template window and by the server.

export type SmsTemplateSettings = {
  /** The template's ID on the DLT portal (India). */
  dltTemplateId?: string;
  /** The template's ID in MSG91, which has its own copy of the text with ##names## in it. */
  msg91TemplateId?: string;
  /** Field of the CRM's text -> the name of that blank in MSG91. A field that isn't listed has the same name. */
  msg91Variables?: Record<string, string>;
};

/** The text of a sign-in code when no template is chosen. */
export const SMS_CODE_DEFAULT_TEXT = "{{code}} is your sign-in code. It is valid for 10 minutes. Do not share it.";

export const DLT_TEMPLATE_ID = /^[A-Za-z0-9_-]{4,40}$/;
const MSG91_VARIABLE = /^[A-Za-z0-9_-]{1,40}$/;
const TOKEN = /\{\{\s*([A-Za-z0-9_.:-]+)\s*(?:\|[^{}]*)?\}\}/g;

/** The fields in a text, each once, in the order they appear. A snippet isn't one. */
export function smsFields(body: string | null | undefined): string[] {
  return [...new Set([...String(body ?? "").matchAll(TOKEN)].map((match) => match[1]))].filter((name) => !name.startsWith("snippet:"));
}

/** The settings out of a template's metadata: anything that can't be right is left out. */
export function smsTemplateSettings(metadata: unknown): SmsTemplateSettings {
  const saved = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).sms : null;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const { dltTemplateId, msg91TemplateId, msg91Variables } = saved as Record<string, unknown>;
  const id = (value: unknown) => (typeof value === "string" && DLT_TEMPLATE_ID.test(value.trim()) ? value.trim() : undefined);
  const names = msg91Variables && typeof msg91Variables === "object" && !Array.isArray(msg91Variables)
    ? Object.fromEntries(Object.entries(msg91Variables as Record<string, unknown>).flatMap(([field, name]) => (typeof name === "string" && MSG91_VARIABLE.test(name.trim()) ? [[field, name.trim()]] : [])))
    : {};
  return {
    ...(id(dltTemplateId) ? { dltTemplateId: id(dltTemplateId) } : {}),
    ...(id(msg91TemplateId) ? { msg91TemplateId: id(msg91TemplateId) } : {}),
    ...(id(msg91TemplateId) && Object.keys(names).length ? { msg91Variables: names } : {}),
  };
}

/** What is wrong with the ids typed for a template, in words, or null. */
export function smsTemplateProblem(metadata: unknown, body: string): string | null {
  const typed = (metadata && typeof metadata === "object" ? (metadata as Record<string, any>).sms : null) ?? {};
  const wrong = (value: unknown) => typeof value === "string" && value.trim() !== "" && !DLT_TEMPLATE_ID.test(value.trim());
  if (wrong(typed.dltTemplateId)) return "The DLT template ID has letters and digits only.";
  if (wrong(typed.msg91TemplateId)) return "The MSG91 template ID has letters and digits only.";
  if (typed.msg91TemplateId) {
    const names = smsFields(body).map((field) => msg91Name(typed, field));
    if (names.some((name) => !MSG91_VARIABLE.test(name) || name === "mobiles")) return "Give each field the name it has in MSG91: letters, digits and _ only.";
    if (new Set(names).size !== names.length) return "Two fields have the same name in MSG91.";
  }
  return null;
}

/** The blank in MSG91 that a field of the CRM's text fills. */
export function msg91Name(settings: SmsTemplateSettings, field: string): string {
  const name = settings.msg91Variables?.[field];
  return typeof name === "string" && name.trim() ? name.trim() : field;
}

/**
 * Whether `text` was made from `template`, and which value each field got. Campaigns, automations and people
 * all end in a finished text; this finds the registered template behind it, however it was sent.
 *
 * The fixed parts are looked for from left to right. Where two fields stand side by side the split between
 * them may differ from the real one, but the text put together again is always the same.
 */
export function matchSmsTemplate(template: string, text: string): { values: Record<string, string>; fixed: number } | null {
  const pattern = template.replaceAll("\r\n", "\n"), message = text.replaceAll("\r\n", "\n");
  const parts: string[] = [], names: string[] = [];
  let from = 0;
  for (const match of pattern.matchAll(TOKEN)) {
    parts.push(pattern.slice(from, match.index));
    names.push(match[1]);
    from = match.index + match[0].length;
  }
  parts.push(pattern.slice(from));
  const fixed = parts.join("").replace(/\s/g, "").length;
  if (!names.length) return pattern === message ? { values: {}, fixed } : null;
  const last = parts[parts.length - 1];
  const end = message.length - last.length;
  if (!message.startsWith(parts[0]) || !message.endsWith(last) || end < parts[0].length) return null;
  const values: Record<string, string> = {};
  let at = parts[0].length;
  for (let i = 0; i < names.length; i++) {
    const next = i === names.length - 1 ? end : message.indexOf(parts[i + 1], at);
    if (next < at || next > end) return null;
    const value = message.slice(at, next);
    if (Object.hasOwn(values, names[i]) && values[names[i]] !== value) return null;
    values[names[i]] = value;
    at = next + parts[i + 1].length;
  }
  return { values, fixed };
}
