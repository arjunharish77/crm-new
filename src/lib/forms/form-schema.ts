// The rules of a published form, in one place. The public renderer, the in-CRM contextual panel
// and the server (public submit and signed-in fills, in lib/repositories/forms-postgres.ts) all
// call these functions, so what the browser shows, hides, requires and accepts is what the server
// enforces. No server imports: this file runs in the browser too. Phone answers are judged by an
// injected check (the browser's lenient one by default, the server passes the strict one), so the
// phone metadata stays out of the client bundle.
import { matchesLogicRule, type LogicRule } from "@/lib/forms/visibility";
import { cleanLine, visibleLength } from "@/lib/clean-text";
import { emailAddress } from "@/lib/email-address";
import { MOST_NAME } from "@/lib/lead-limits";
import { lenientPhoneCheck, PHONE_ERROR, type CountryCode, type PhoneAnswerCheck } from "@/lib/phone-formats";

const DEFAULT_PHONE_COUNTRY: CountryCode = "IN";

export type FormFieldKind =
  | "text" | "textarea" | "number" | "email" | "phone" | "date" | "url"
  | "select" | "radio" | "multi" | "boolean" | "hidden" | "readonly" | "file";

export type FormOption = string | { value?: unknown; label?: unknown };

export type FormFieldLike = {
  id: string;
  label?: string;
  type?: string;
  mapping?: string;
  key?: string;
  mappingKey?: string;
  required?: boolean;
  options?: FormOption[];
  tabId?: string;
  sectionId?: string;
  sourceModule?: string;
  opportunityTypeId?: string;
  logic?: LogicRule | null;
  validation?: { min?: number | null; max?: number | null; pattern?: string | null; patternMessage?: string | null } | null;
  [key: string]: unknown;
};

export type FormLayout = {
  fields: FormFieldLike[];
  tabs?: Array<{ id: string; logic?: LogicRule | null; [key: string]: unknown }> | null;
  sections?: Array<{ id: string; tabId?: string; logic?: LogicRule | null; [key: string]: unknown }> | null;
};

export type FormCheck = {
  ok: boolean;
  // Field id -> what to fix, written for the visitor.
  fieldErrors: Record<string, string>;
  // The cleaned answers, keyed the way the browser sends them (mapping, else label, else id).
  answers: Record<string, unknown>;
  // The same answers keyed by field id.
  values: Record<string, unknown>;
};

export type FormCheckOptions = {
  phoneCountry?: CountryCode;
  // How a phone answer is judged and stored. Default: the browser's lenient check.
  phone?: PhoneAnswerCheck;
  // Questions that are skipped for these answers (a dependent dropdown with nothing to choose for
  // its parent's answer, lib/forms/dependent-choices.ts formQuestionsNotNeeded): never required.
  notNeeded?: { has(id: string): boolean } | null;
};

export const OPPORTUNITY_TYPE_MAPPING = "opportunity.opportunityTypeId";

// The longest answer accepted, by kind (characters). A field's own "Max" in the builder can only
// lower it (for a number, Min/Max are the allowed range instead).
export const FORM_ANSWER_MAX_LENGTH: Record<FormFieldKind, number> = {
  text: 500, textarea: 5000, email: 254, url: 2048, phone: 80, hidden: 1000, readonly: 1000,
  number: 50, date: 40, select: 500, radio: 500, multi: 500, boolean: 10, file: 0,
};

// A question's Pattern is enforced, safely. JavaScript's regex engine backtracks and no linear-time
// engine is installed, so a pattern is accepted only in a shape that can't blow up: short, no
// back-references or look-arounds, no repeated group that holds a repeat, a choice or an optional
// part, small repeat counts and a small budget of variable parts; and the answer it runs on is
// capped. A stored pattern that fails these checks is ignored, never compiled -- the same in the
// browser and on the server.
export const FORM_PATTERN_MAX_LENGTH = 200;
export const FORM_PATTERN_ANSWER_MAX_LENGTH = 256;
export const FORM_PATTERN_MESSAGE_MAX_LENGTH = 150;
const MAX_OPEN_ENDED_REPEATS = 2;
const MAX_VARIABLE_PARTS = 8;
const MAX_REPEAT_COUNT = 50;
const TOO_MANY_VARIABLE = `Use at most ${MAX_VARIABLE_PARTS} optional or variable parts (?, {n,m}, *, + and |) in one pattern.`;
const NESTED_REPEAT = "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it.";

type Repeat = { length: number; openEnded: boolean; variable: boolean; min: number; max: number };

// The repeat (quantifier) starting at `index`, if any: *, +, ?, {n}, {n,}, {n,m}, each optionally
// followed by ? (lazy). {n} repeats a fixed number of times, so it can't be ambiguous.
function repeatAt(pattern: string, index: number): Repeat | null {
  const char = pattern[index];
  const lazy = (end: number) => (pattern[end] === "?" ? 1 : 0);
  if (char === "*") return { length: 1 + lazy(index + 1), openEnded: true, variable: true, min: 0, max: Number.POSITIVE_INFINITY };
  if (char === "+") return { length: 1 + lazy(index + 1), openEnded: true, variable: true, min: 1, max: Number.POSITIVE_INFINITY };
  if (char === "?") return { length: 1 + lazy(index + 1), openEnded: false, variable: true, min: 0, max: 1 };
  if (char !== "{") return null;
  const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(index));
  if (!match) return null;
  const min = Number(match[1]);
  const hasComma = match[2] !== undefined;
  const max = !hasComma ? min : match[3] === "" ? Number.POSITIVE_INFINITY : Number(match[3]);
  return { length: match[0].length + lazy(index + match[0].length), openEnded: max === Number.POSITIVE_INFINITY, variable: hasComma, min, max };
}

export function formPatternProblem(pattern: unknown): string | null {
  if (pattern === undefined || pattern === null || pattern === "") return null;
  if (typeof pattern !== "string") return "This isn't a valid pattern.";
  if (pattern.length > FORM_PATTERN_MAX_LENGTH) return `Use a pattern of ${FORM_PATTERN_MAX_LENGTH} characters or fewer.`;
  try {
    new RegExp(`^(?:${pattern})$`);
  } catch {
    return "This isn't a valid pattern.";
  }
  // "complex" = the group holds a repeat or a choice somewhere inside it.
  type Group = { complex: boolean };
  const groups: Group[] = [{ complex: false }];
  let openEnded = 0;
  let variableParts = 0;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    const top = groups[groups.length - 1];
    if (char === "\\") {
      const next = pattern[index + 1] ?? "";
      if (!inClass && (/[1-9]/.test(next) || next === "k")) return "Back-references (\\1, \\k<name>) aren't allowed.";
      index++;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      if (pattern[index + 1] === "?") {
        const kind = pattern.slice(index + 2, index + 4);
        if (kind.startsWith("=") || kind.startsWith("!") || kind === "<=" || kind === "<!") return "Look-aheads and look-behinds aren't allowed.";
        // (?:...) or a named group (?<name>...): skip the marker so its "?" isn't read as a repeat.
        index = kind.startsWith(":") ? index + 2 : pattern.indexOf(">", index);
      }
      groups.push({ complex: false });
      continue;
    }
    if (char === "|") {
      top.complex = true;
      if (++variableParts > MAX_VARIABLE_PARTS) return TOO_MANY_VARIABLE;
      continue;
    }
    if (char === ")") {
      const group = groups.pop()!;
      const parent = groups[groups.length - 1];
      // (a+)+, (a|aa){30}, ((a?){10}){10}: a repeated group may only hold plain characters.
      if (group.complex && repeatAt(pattern, index + 1)) return NESTED_REPEAT;
      parent.complex ||= group.complex;
      continue;
    }
    const repeat = repeatAt(pattern, index);
    if (repeat) {
      if (repeat.min > MAX_REPEAT_COUNT || (repeat.max !== Number.POSITIVE_INFINITY && repeat.max > MAX_REPEAT_COUNT)) return `A repeat count can be at most ${MAX_REPEAT_COUNT}.`;
      if (repeat.openEnded) openEnded++;
      if (repeat.variable && ++variableParts > MAX_VARIABLE_PARTS) return TOO_MANY_VARIABLE;
      top.complex = true;
      index += repeat.length - 1;
    }
  }
  if (openEnded > MAX_OPEN_ENDED_REPEATS) return `Use at most ${MAX_OPEN_ENDED_REPEATS} open-ended repeats (*, + or {n,}).`;
  return null;
}

// The first question whose pattern (or its message) can't be saved; for the save and publish checks.
export function formFieldsPatternProblem(fields: FormFieldLike[]): { fieldId: string; label: string; problem: string } | null {
  for (const field of Array.isArray(fields) ? fields : []) {
    const problem = formPatternProblem(field?.validation?.pattern);
    const label = field?.label || "A question";
    if (problem) return { fieldId: field.id, label, problem };
    const message = field?.validation?.patternMessage;
    if (typeof message === "string" && message.trim().length > FORM_PATTERN_MESSAGE_MAX_LENGTH) {
      return { fieldId: field.id, label, problem: `Keep the pattern's message to ${FORM_PATTERN_MESSAGE_MAX_LENGTH} characters or fewer.` };
    }
  }
  return null;
}

const compiledPatterns = new Map<string, RegExp>();

// The question's pattern, compiled once, or null when it has none or it isn't safe to run.
function safePattern(field: FormFieldLike): RegExp | null {
  const pattern = field.validation?.pattern;
  if (typeof pattern !== "string" || pattern === "" || formPatternProblem(pattern)) return null;
  let compiled = compiledPatterns.get(pattern);
  if (!compiled) {
    compiled = new RegExp(`^(?:${pattern})$`);
    if (compiledPatterns.size > 500) compiledPatterns.clear();
    compiledPatterns.set(pattern, compiled);
  }
  return compiled;
}

const PATTERN_KINDS: FormFieldKind[] = ["text", "textarea", "email", "url", "hidden"];

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// The lead's phone is always checked and stored the CRM's way (the shared phone validator),
// whatever input type the builder gave the field.
export function isPhoneAnswer(field: FormFieldLike) {
  return String(field.type ?? "").toUpperCase() === "PHONE" || field.mapping === "lead.phone" || field.key === "phone" || field.mappingKey === "lead.phone";
}

// Same for the lead's email: it is how a returning person is recognised.
export function isEmailAnswer(field: FormFieldLike) {
  return String(field.type ?? "").toUpperCase() === "EMAIL" || field.mapping === "lead.email";
}

export function formFieldOptions(field: FormFieldLike): Array<{ value: string; label: string }> {
  if (!Array.isArray(field.options)) return [];
  return field.options
    .map((option) =>
      typeof option === "string"
        ? { value: option, label: option }
        : { value: String(option?.value ?? ""), label: String(option?.label ?? option?.value ?? "") },
    )
    .filter((option) => option.value !== "");
}

// What input a field is. The renderer draws by this, and the server checks by it.
export function formFieldKind(field: FormFieldLike): FormFieldKind {
  const type = String(field.type ?? "").toUpperCase();
  if (type === "HIDDEN") return "hidden";
  if (type === "FORMULA") return "readonly";
  if (type === "FILE") return "file";
  if (isPhoneAnswer(field)) return "phone";
  switch (type) {
    case "TEXTAREA": case "LONG_TEXT": return "textarea";
    case "NUMBER": case "CURRENCY": case "PERCENT": case "DECIMAL": return "number";
    case "EMAIL": return "email";
    case "DATE": case "DATETIME": return "date";
    case "URL": return "url";
    case "SELECT": case "DROPDOWN": case "PICKLIST": return "select";
    case "RADIO": return "radio";
    case "MULTI_SELECT": case "MULTISELECT": return "multi";
    case "CHECKBOX": return formFieldOptions(field).length ? "multi" : "boolean";
    case "BOOLEAN": return "boolean";
    default: return "text";
  }
}

type LayoutParts = {
  fields: FormFieldLike[];
  tabs: Array<{ id: string; logic?: LogicRule | null }>;
  sections: Array<{ id: string; tabId?: string; logic?: LogicRule | null }>;
};

function layoutParts(layout: FormLayout): LayoutParts {
  const fields = Array.isArray(layout.fields) ? layout.fields.filter((field) => field && typeof field.id === "string") : [];
  const tabs = layout.tabs?.length ? layout.tabs : [{ id: "tab_1" }];
  const sections = layout.sections?.length ? layout.sections : [{ id: "section_1", tabId: tabs[0].id }];
  return { fields, tabs, sections };
}

function onlyFor(values: Record<string, unknown>, ids: Set<string>) {
  const out: Record<string, unknown> = {};
  for (const id of ids) if (Object.prototype.hasOwnProperty.call(values, id)) out[id] = values[id];
  return out;
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((item) => b.has(item));

type Visibility = { fieldIds: Set<string>; sectionIds: Set<string>; tabIds: Set<string> };

// One pass, exactly the rules the public renderer has always used: a field needs its own
// condition (and, for an opportunity field tagged with a type, that type chosen); a section needs
// its condition and at least one such field; a tab needs its condition and a visible section; a
// field also needs its tab and section visible.
function visibilityOnce(parts: LayoutParts, values: Record<string, unknown>): Visibility {
  const { fields, tabs, sections } = parts;
  const selector = fields.find((field) => field.mapping === OPPORTUNITY_TYPE_MAPPING);
  const selectedType = selector ? values[selector.id] : undefined;
  const selfVisible = (field: FormFieldLike) => {
    if (field.sourceModule === "opportunity" && field.opportunityTypeId && field.opportunityTypeId !== selectedType) return false;
    return matchesLogicRule(values as Record<string, any>, field.logic);
  };
  const tabOf = (field: FormFieldLike) => field.tabId || tabs[0]?.id;
  const sectionOf = (field: FormFieldLike) => field.sectionId || sections.find((section) => section.tabId === tabOf(field))?.id;
  const sectionIds = new Set(
    sections
      .filter((section) => matchesLogicRule(values as Record<string, any>, section.logic) && fields.some((field) => selfVisible(field) && sectionOf(field) === section.id))
      .map((section) => section.id),
  );
  const tabIds = new Set(
    tabs
      .filter((tab) => matchesLogicRule(values as Record<string, any>, tab.logic) && sections.some((section) => section.tabId === tab.id && sectionIds.has(section.id)))
      .map((tab) => tab.id),
  );
  const fieldIds = new Set(
    fields
      .filter((field) => {
        if (!selfVisible(field)) return false;
        const tabId = tabOf(field);
        if (tabId !== undefined && !tabIds.has(tabId)) return false;
        const sectionId = sectionOf(field);
        if (sectionId !== undefined && !sectionIds.has(sectionId)) return false;
        return true;
      })
      .map((field) => field.id),
  );
  return { fieldIds, sectionIds, tabIds };
}

// Which fields, sections and tabs are shown for these answers (keyed by field id).
// A hidden field's answer doesn't count: a condition that depends on it sees it as unanswered.
// So the pass is repeated with only the shown fields' answers until nothing changes. Why browser
// and server agree: the browser ends at a set V with V = shown(answers to V). It sends exactly the
// answers to V; on the server the first pass uses those answers and so returns V again, and stops.
export function formVisibility(layout: FormLayout, valuesById: Record<string, unknown>): Visibility {
  const parts = layoutParts(layout);
  let shown = new Set(parts.fields.map((field) => field.id));
  // Only answers to fields on this form (an old draft can hold answers to deleted fields).
  const values = onlyFor(valuesById ?? {}, shown);
  let result = visibilityOnce(parts, values);
  for (let round = 0; round <= parts.fields.length; round++) {
    if (sameSet(result.fieldIds, shown)) return result;
    shown = result.fieldIds;
    result = visibilityOnce(parts, onlyFor(values, shown));
  }
  // Only a form whose conditions contradict each other gets here; use the last pass.
  return result;
}

// A payload keyed the way the browser sends it (the field's mapping, else its label, else its id)
// turned into answers keyed by field id. Keys that aren't a field are left out.
export function formAnswersByFieldId(fields: FormFieldLike[], payload: Record<string, unknown>) {
  const values: Record<string, unknown> = {};
  for (const field of Array.isArray(fields) ? fields : []) {
    for (const key of [field.mapping, field.label, field.id]) {
      if (key && Object.prototype.hasOwnProperty.call(payload ?? {}, key) && payload[key] !== undefined) {
        values[field.id] = payload[key];
        break;
      }
    }
  }
  return values;
}

const finite = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);

function isWebAddress(text: string) {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname;
  } catch {
    return false;
  }
}

function requiredMessage(field: FormFieldLike, kind: FormFieldKind) {
  const label = field.label || "an answer";
  if (kind === "boolean") return `Tick "${label}" to continue.`;
  if (kind === "select" || kind === "radio" || kind === "multi") return `Choose ${label}.`;
  return `Enter ${label}.`;
}

type Cleaned = { value: unknown; error?: undefined } | { error: string; value?: undefined };

function cleanAnswer(field: FormFieldLike, kind: FormFieldKind, raw: unknown, phoneCountry: CountryCode, phoneCheck: PhoneAnswerCheck): Cleaned {
  if (isPhoneAnswer(field)) {
    if (typeof raw !== "string") return { error: PHONE_ERROR };
    const checked = phoneCheck(raw, phoneCountry);
    return "error" in checked ? { error: checked.error } : { value: checked.value };
  }
  if (kind === "select" || kind === "radio") {
    const value = typeof raw === "string" || typeof raw === "number" ? String(raw) : null;
    return value !== null && formFieldOptions(field).some((option) => option.value === value) ? { value } : { error: "Choose one of the options." };
  }
  if (kind === "multi") {
    const allowed = new Set(formFieldOptions(field).map((option) => option.value));
    const list = (Array.isArray(raw) ? raw : [raw]).map((item) => (typeof item === "string" || typeof item === "number" ? String(item) : "\u0000"));
    const values = [...new Set(list)];
    return values.every((value) => allowed.has(value)) ? { value: values } : { error: "Choose from the options shown." };
  }
  if (kind === "boolean") {
    if (raw === true || raw === "true" || raw === "on" || raw === 1 || raw === "1") return { value: true };
    if (raw === false || raw === "false" || raw === 0 || raw === "0") return { value: false };
    return { error: "Tick the box or leave it empty." };
  }
  if (kind === "number") {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    const number = text && text.length <= FORM_ANSWER_MAX_LENGTH.number ? Number(text) : Number.NaN;
    if (!Number.isFinite(number)) return { error: "Enter a number." };
    const min = finite(field.validation?.min);
    const max = finite(field.validation?.max);
    if (min !== null && number < min) return { error: `Enter ${min} or more.` };
    if (max !== null && number > max) return { error: `Enter ${max} or less.` };
    return { value: number };
  }
  if (typeof raw !== "string" && typeof raw !== "number") return { error: "Enter text here." };
  const text = String(raw).trim();
  const ownMax = finite(field.validation?.max);
  const ownMin = finite(field.validation?.min);
  const pattern = PATTERN_KINDS.includes(kind) ? safePattern(field) : null;
  const kindMax = pattern ? Math.min(FORM_ANSWER_MAX_LENGTH[kind], FORM_PATTERN_ANSWER_MAX_LENGTH) : FORM_ANSWER_MAX_LENGTH[kind];
  const max = ownMax !== null && ownMax > 0 ? Math.min(ownMax, kindMax) : kindMax;
  if (text.length > max) return { error: `Use ${max} characters or fewer.` };
  if (ownMin !== null && ownMin > 0 && text.length < ownMin) return { error: `Use at least ${ownMin} characters.` };
  const email = isEmailAnswer(field) ? emailAddress(text) : null;
  if (isEmailAnswer(field) && !email) return { error: "Enter a valid email address, like name@example.com." };
  // What a lead's name may hold (lib/record-input.ts): here the person can still shorten it.
  if (field.mapping === "lead.name" && visibleLength(cleanLine(text)) > MOST_NAME) return { error: `Use ${MOST_NAME} characters or fewer.` };
  if (kind === "date" && !(DATE_PATTERN.test(text) && !Number.isNaN(Date.parse(text)))) return { error: "Enter a date." };
  if (kind === "url" && !isWebAddress(text)) return { error: "Enter a full web address, like https://example.com." };
  if (pattern && !pattern.test(text)) {
    const message = typeof field.validation?.patternMessage === "string" ? field.validation.patternMessage.trim().slice(0, FORM_PATTERN_MESSAGE_MAX_LENGTH) : "";
    return { error: message || `Check the format of ${field.label || "this answer"}.` };
  }
  return { value: text };
}

const isEmpty = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);

// Checks answers keyed by field id against the form's rules. Only the fields shown for these
// answers count: a hidden one is never required and its answer is dropped. A FILE question is
// never required and never saved (hosted forms can't take files yet). Unknown keys are dropped.
export function checkFormValues(layout: FormLayout, valuesById: Record<string, unknown>, options: FormCheckOptions = {}): FormCheck {
  const phoneCountry = options.phoneCountry ?? DEFAULT_PHONE_COUNTRY;
  const phoneCheck = options.phone ?? lenientPhoneCheck;
  const { fieldIds } = formVisibility(layout, valuesById);
  const fieldErrors: Record<string, string> = {};
  const answers: Record<string, unknown> = {};
  const values: Record<string, unknown> = {};
  for (const field of layoutParts(layout).fields) {
    if (!fieldIds.has(field.id)) continue;
    const kind = formFieldKind(field);
    if (kind === "file") continue;
    const raw = valuesById?.[field.id];
    // An unticked required box ("I agree") counts as unanswered; an unticked optional one is an answer.
    if (isEmpty(raw) || (raw === false && field.required)) {
      if (field.required && kind !== "readonly" && !options.notNeeded?.has(field.id)) fieldErrors[field.id] = requiredMessage(field, kind);
      continue;
    }
    const cleaned = cleanAnswer(field, kind, raw, phoneCountry, phoneCheck);
    if (cleaned.error !== undefined) {
      fieldErrors[field.id] = cleaned.error;
      continue;
    }
    values[field.id] = cleaned.value;
    answers[field.mapping || field.label || field.id] = cleaned.value;
  }
  return { ok: Object.keys(fieldErrors).length === 0, fieldErrors, answers, values };
}

// The same check for a payload keyed the way the browser sends it.
export function checkFormSubmission(layout: FormLayout, payload: Record<string, unknown>, options: FormCheckOptions = {}): FormCheck {
  return checkFormValues(layout, formAnswersByFieldId(layout.fields, payload ?? {}), options);
}

// Thrown by the server when answers break the published form's rules. Routes turn it into a 400
// carrying `fieldErrors` (lib/server/http.ts serverError), which the renderer shows by each question.
export class FormValidationError extends Error {
  readonly fieldErrors: Record<string, string>;
  constructor(fieldErrors: Record<string, string>) {
    super("FORM_VALIDATION");
    this.name = "FormValidationError";
    this.fieldErrors = fieldErrors;
  }
}

// "Email: Enter Email.; Phone: …" -- for places that can only show one message (a toast).
export function describeFormErrors(fields: FormFieldLike[], fieldErrors: Record<string, string>) {
  return Object.entries(fieldErrors ?? {})
    .map(([id, message]) => `${fields.find((field) => field.id === id)?.label || "A question"}: ${message}`)
    .join("; ");
}
