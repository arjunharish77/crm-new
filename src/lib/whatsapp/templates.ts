// WhatsApp templates: which blanks one has, how it looks filled in, and what Meta expects. Browser-safe.
// A blank is named by where it is: "header.1", "body.2", "body.first_name", "button.0" (a link's ending).

export type TemplateComponent = { type?: string; format?: string; text?: string; buttons?: Array<{ type?: string; text?: string; url?: string; phone_number?: string }> };
export type TemplateField = { key: string; label: string };
export type TemplatePreview = { header: string | null; body: string; footer: string | null; buttons: string[] };

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
/** Meta refuses a value with line breaks, tabs or long runs of spaces. */
export const MAX_VALUE_LENGTH = 1024;

const upper = (value: unknown) => String(value ?? "").toUpperCase();
const component = (components: TemplateComponent[], type: string) => components.find((item) => upper(item?.type) === type);
const names = (text: string | undefined) => [...new Set([...String(text ?? "").matchAll(PLACEHOLDER)].map((match) => match[1]))];

export function templateFields(components: TemplateComponent[]): TemplateField[] {
  const header = component(components, "HEADER");
  const fields: TemplateField[] = [];
  if (upper(header?.format) === "TEXT") for (const name of names(header?.text)) fields.push({ key: `header.${name}`, label: `Heading: ${name}` });
  for (const name of names(component(components, "BODY")?.text)) fields.push({ key: `body.${name}`, label: /^\d+$/.test(name) ? `Blank ${name}` : name.replace(/_/g, " ") });
  (component(components, "BUTTONS")?.buttons ?? []).forEach((button, index) => {
    if (upper(button.type) === "URL" && names(button.url).length) fields.push({ key: `button.${index}`, label: `Link: ${button.text ?? "button"}` });
  });
  return fields;
}

const SENDABLE_PARTS = new Set(["HEADER", "BODY", "FOOTER", "BUTTONS"]);

/** Why a template can't be used from the chat yet, or null when it can. */
export function templateBlockedReason(template: { status: string; category: string; components: TemplateComponent[] }): string | null {
  if (template.status !== "APPROVED") return "Meta hasn't approved this template, or has paused it.";
  if (template.category === "AUTHENTICATION") return "Login-code templates can't be sent from a chat.";
  // A part the CRM can't fill (cards to swipe, an offer with an end time) would be refused by Meta when sent.
  const parts = (Array.isArray(template.components) ? template.components : []).map((item) => upper(item?.type));
  if (parts.includes("CAROUSEL")) return "Templates with cards to swipe through (a carousel) aren't supported yet.";
  if (parts.includes("LIMITED_TIME_OFFER")) return "Templates with a limited-time offer aren't supported yet.";
  if (parts.some((type) => !SENDABLE_PARTS.has(type))) return "This template has a part the CRM doesn't support yet.";
  const format = upper(component(template.components, "HEADER")?.format);
  if (format && format !== "TEXT") return "Templates with a picture, video or file at the top aren't supported yet.";
  if (!component(template.components, "BODY")?.text) return "This template has no text.";
  const supported = new Set(["URL", "QUICK_REPLY", "PHONE_NUMBER"]);
  if ((component(template.components, "BUTTONS")?.buttons ?? []).some((button) => !supported.has(upper(button.type)))) return "This template has a button the CRM doesn't support yet.";
  return null;
}

export function cleanTemplateValue(value: unknown): string {
  return String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, MAX_VALUE_LENGTH);
}

export function missingTemplateValues(components: TemplateComponent[], values: Record<string, unknown>): TemplateField[] {
  return templateFields(components).filter((field) => !cleanTemplateValue(values[field.key]));
}

export function renderTemplate(components: TemplateComponent[], values: Record<string, unknown>): TemplatePreview {
  const fill = (text: string | undefined, part: string) => String(text ?? "").replace(PLACEHOLDER, (whole, name) => cleanTemplateValue(values[`${part}.${name}`]) || whole);
  const header = component(components, "HEADER");
  return {
    header: upper(header?.format) === "TEXT" ? fill(header?.text, "header") : null,
    body: fill(component(components, "BODY")?.text, "body"),
    footer: component(components, "FOOTER")?.text ?? null,
    buttons: (component(components, "BUTTONS")?.buttons ?? []).map((button) => String(button.text ?? "")).filter(Boolean),
  };
}

/** The `components` Meta expects when sending. Named blanks carry their name; numbered ones go in order. */
export function metaTemplateParameters(components: TemplateComponent[], values: Record<string, unknown>): Array<Record<string, unknown>> {
  const parameters = (text: string | undefined, part: string) => {
    const found = names(text);
    const ordered = found.every((name) => /^\d+$/.test(name)) ? [...found].sort((a, b) => Number(a) - Number(b)) : found;
    return ordered.map((name) => ({ type: "text", ...(/^\d+$/.test(name) ? {} : { parameter_name: name }), text: cleanTemplateValue(values[`${part}.${name}`]) }));
  };
  const out: Array<Record<string, unknown>> = [];
  const header = component(components, "HEADER");
  const headerParameters = upper(header?.format) === "TEXT" ? parameters(header?.text, "header") : [];
  if (headerParameters.length) out.push({ type: "header", parameters: headerParameters });
  const body = parameters(component(components, "BODY")?.text, "body");
  if (body.length) out.push({ type: "body", parameters: body });
  (component(components, "BUTTONS")?.buttons ?? []).forEach((button, index) => {
    if (upper(button.type) === "URL" && names(button.url).length) {
      out.push({ type: "button", sub_type: "url", index: String(index), parameters: [{ type: "text", text: cleanTemplateValue(values[`button.${index}`]) }] });
    }
  });
  return out;
}

// ---- Writing a template in the CRM (owner, 23 Dec 2026: templates can be written here as well as in Meta) ----
// A first version on purpose: a text heading, the message, a footer and up to three buttons. A picture,
// video or file at the top still needs Meta's own tool; such templates sync in as before.

export type TemplateDraftButton = { type: "QUICK_REPLY"; text: string } | { type: "URL"; text: string; url: string } | { type: "PHONE_NUMBER"; text: string; phone: string };
export type TemplateDraft = {
  name: string; language: string; category: "MARKETING" | "UTILITY";
  header?: string; body: string; footer?: string; buttons?: TemplateDraftButton[];
  /** An example for each blank ("header.1", "body.2"): Meta reviews the template with them filled in. */
  examples?: Record<string, string>;
};
export const TEMPLATE_LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: "en", label: "English" }, { code: "en_US", label: "English (US)" }, { code: "en_GB", label: "English (UK)" }, { code: "hi", label: "Hindi" },
  { code: "kn", label: "Kannada" }, { code: "ta", label: "Tamil" }, { code: "te", label: "Telugu" }, { code: "ml", label: "Malayalam" },
  { code: "mr", label: "Marathi" }, { code: "bn", label: "Bengali" }, { code: "gu", label: "Gujarati" }, { code: "pa", label: "Punjabi" }, { code: "ur", label: "Urdu" },
];
export const TEMPLATE_LIMITS = { name: 512, header: 60, body: 1024, footer: 60, buttonText: 25, buttons: 3, example: 200 } as const;

/** "Fee reminder (Aug)" becomes "fee_reminder_aug": Meta allows small letters, numbers and _ only. */
export const templateNameFrom = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, TEMPLATE_LIMITS.name);

const tidy = (value: string | undefined) => String(value ?? "").trim();
const draftButtons = (draft: TemplateDraft) => (draft.buttons ?? []).filter((button) => tidy(button.text));

/** The template as the CRM stores and previews it. */
export function draftComponents(draft: TemplateDraft): TemplateComponent[] {
  const parts: TemplateComponent[] = [];
  if (tidy(draft.header)) parts.push({ type: "HEADER", format: "TEXT", text: tidy(draft.header) });
  parts.push({ type: "BODY", text: tidy(draft.body) });
  if (tidy(draft.footer)) parts.push({ type: "FOOTER", text: tidy(draft.footer) });
  const buttons = draftButtons(draft);
  if (buttons.length) parts.push({ type: "BUTTONS", buttons: buttons.map((button) => button.type === "URL" ? { type: "URL", text: tidy(button.text), url: tidy(button.url) } : button.type === "PHONE_NUMBER" ? { type: "PHONE_NUMBER", text: tidy(button.text), phone_number: tidy(button.phone) } : { type: "QUICK_REPLY", text: tidy(button.text) }) });
  return parts;
}

/** What is wrong with a draft, in the words shown under the form. Empty when it can be sent to Meta. */
export function draftProblems(draft: TemplateDraft): string[] {
  const problems: string[] = [];
  const header = tidy(draft.header), body = tidy(draft.body), footer = tidy(draft.footer);
  if (!/^[a-z0-9_]{1,512}$/.test(draft.name)) problems.push("Give the template a name with small letters, numbers and _ only.");
  if (!TEMPLATE_LANGUAGES.some((language) => language.code === draft.language)) problems.push("Choose a language.");
  if (!body) problems.push("Write the message.");
  if (body.length > TEMPLATE_LIMITS.body) problems.push(`The message can have up to ${TEMPLATE_LIMITS.body.toLocaleString()} characters.`);
  const blanks = names(body);
  if (blanks.some((name) => !/^\d+$/.test(name)) || blanks.map(Number).sort((a, b) => a - b).some((number, index) => number !== index + 1)) problems.push("Number the blanks in the message 1, 2, 3 without gaps.");
  if (/^\{\{[^}]*\}\}/.test(body) || /\{\{[^}]*\}\}$/.test(body)) problems.push("The message can't start or end with a blank. Add a word before or after it.");
  if (/\}\}\s*\{\{/.test(body)) problems.push("Put some words between two blanks.");
  if (header.length > TEMPLATE_LIMITS.header) problems.push(`The heading can have up to ${TEMPLATE_LIMITS.header} characters.`);
  const headerBlanks = names(header);
  if (headerBlanks.length > 1 || (headerBlanks.length === 1 && headerBlanks[0] !== "1")) problems.push("The heading can have one blank, written {{1}}.");
  if (footer.length > TEMPLATE_LIMITS.footer) problems.push(`The footer can have up to ${TEMPLATE_LIMITS.footer} characters.`);
  if (names(footer).length) problems.push("The footer can't have a blank.");
  const buttons = draftButtons(draft);
  if (buttons.length > TEMPLATE_LIMITS.buttons) problems.push(`A template can have up to ${TEMPLATE_LIMITS.buttons} buttons.`);
  for (const button of buttons) {
    if (tidy(button.text).length > TEMPLATE_LIMITS.buttonText) problems.push(`"${tidy(button.text)}": a button can have up to ${TEMPLATE_LIMITS.buttonText} characters.`);
    if (button.type === "URL" && !/^https:\/\/[^\s{}]+$/.test(tidy(button.url))) problems.push(`"${tidy(button.text)}": the link must start with https:// and can't have a blank.`);
    if (button.type === "PHONE_NUMBER" && !/^\+[1-9]\d{6,14}$/.test(tidy(button.phone).replace(/[\s-]/g, ""))) problems.push(`"${tidy(button.text)}": write the phone number with its country code, such as +919876543210.`);
  }
  for (const field of templateFields(draftComponents(draft))) {
    const example = tidy(draft.examples?.[field.key]);
    if (!example) problems.push(`Give an example for ${field.label.toLowerCase()}: Meta reviews the template with it.`);
    else if (example.length > TEMPLATE_LIMITS.example) problems.push(`The example for ${field.label.toLowerCase()} is too long.`);
  }
  return [...new Set(problems)];
}

/** What Meta's "create template" call expects, with the examples in place. */
export function metaTemplateRequest(draft: TemplateDraft): Record<string, unknown> {
  const example = (key: string) => cleanTemplateValue(draft.examples?.[key]);
  const components = draftComponents(draft).map((part): Record<string, unknown> => {
    if (part.type === "HEADER") { const blanks = names(part.text); return blanks.length ? { ...part, example: { header_text: blanks.map((name) => example(`header.${name}`)) } } : { ...part }; }
    if (part.type === "BODY") { const blanks = names(part.text).sort((a, b) => Number(a) - Number(b)); return blanks.length ? { ...part, example: { body_text: [blanks.map((name) => example(`body.${name}`))] } } : { ...part }; }
    if (part.type === "BUTTONS") return { type: "BUTTONS", buttons: (part.buttons ?? []).map((button) => (button.type === "PHONE_NUMBER" ? { ...button, phone_number: String(button.phone_number ?? "").replace(/[\s-]/g, "") } : button)) };
    return { ...part };
  });
  return { name: draft.name, language: draft.language, category: draft.category, components };
}
