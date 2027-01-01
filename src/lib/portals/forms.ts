import { z } from "zod";
import { dayIn } from "@/lib/booking/times";

// The forms of a portal: steps, questions, when a question shows, and where its answer goes in the CRM. Used by the
// builder, the portal itself, the server's own check of what was sent in, and AI apps. Pure, client-safe.

export const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const nodeId = z.string().regex(ID, "Use letters, numbers, - and _ only");
export const FIELD_KEY = /^[a-z][a-zA-Z0-9_]{0,59}$/;

export const FIELD_TYPES = {
  text: "Short text", textarea: "Long text", email: "Email", phone: "Phone number", number: "Number", date: "Date", yesno: "Yes or no",
  select: "Choose one from a list", radio: "Choose one", multiselect: "Choose several", country: "Country", address: "Address", file: "File upload",
  programme: "Programme", intake: "Intake", repeat: "Repeating group", consent: "Agreement tick", heading: "Heading", paragraph: "Text",
} as const;
export type FieldType = keyof typeof FIELD_TYPES;
export const NO_ANSWER_TYPES = new Set<FieldType>(["heading", "paragraph"]);
export const CHOICE_TYPES = new Set<FieldType>(["select", "radio", "multiselect"]);
export const UPLOAD_TYPES = { pdf: "application/pdf", jpg: "image/jpeg", png: "image/png" } as const;

export const ruleSchema = z.strictObject({
  field: z.string().regex(FIELD_KEY),
  is: z.enum(["equals", "not_equals", "contains", "filled", "empty", "greater", "less"]),
  value: z.union([z.string().max(200), z.number(), z.boolean()]).optional(),
});
export type FormRule = z.infer<typeof ruleSchema>;
export const conditionSchema = z.strictObject({ match: z.enum(["all", "any"]).default("all"), rules: z.array(ruleSchema).min(1).max(10) });
export type FormCondition = z.infer<typeof conditionSchema>;

const label = z.string().trim().min(1).max(300);
const baseField = {
  id: nodeId, key: z.string().regex(FIELD_KEY, "Start with a small letter; letters, numbers and _ only"),
  label, help: z.string().max(600).optional(), placeholder: z.string().max(200).optional(), required: z.boolean().default(false),
  width: z.enum(["full", "half", "third"]).default("full"),
  options: z.array(z.strictObject({ value: z.string().trim().min(1).max(120), label: z.string().trim().min(1).max(200) })).max(300).optional(),
  minLength: z.number().int().min(0).max(10000).optional(), maxLength: z.number().int().min(1).max(10000).optional(),
  min: z.number().optional(), max: z.number().optional(),
  /** Dates: how old the person must be, or whether a past or future day is meant. */
  dateRule: z.enum(["any", "past", "future"]).optional(), minAge: z.number().int().min(1).max(120).optional(),
  format: z.enum(["letters", "digits", "pincode_in", "pan_in", "url"]).optional(),
  accept: z.array(z.enum(["pdf", "jpg", "png"])).min(1).max(3).optional(), maxFiles: z.number().int().min(1).max(10).optional(),
  /** The checklist item (document type) a file belongs to; empty: a document of its own name. */
  documentTypeId: z.string().max(64).optional(),
  showIf: conditionSchema.optional(),
  /** Where the answer goes in the CRM ("lead.firstName", "lead.custom.<field>", …; the pack lists what is possible). */
  mapTo: z.string().regex(/^[a-zA-Z]+(?:\.[A-Za-z0-9_-]{1,64}){1,2}$/).optional(),
};
export const simpleFieldSchema = z.strictObject({ ...baseField, type: z.enum(Object.keys(FIELD_TYPES).filter((type) => type !== "repeat") as [Exclude<FieldType, "repeat">]) });
const repeatFieldSchema = z.strictObject({ ...baseField, type: z.literal("repeat"), fields: z.array(simpleFieldSchema).min(1).max(20), minItems: z.number().int().min(0).max(20).default(0), maxItems: z.number().int().min(1).max(20).default(5), itemLabel: z.string().max(80).optional() });
export const fieldSchema = z.union([repeatFieldSchema, simpleFieldSchema]);
export type SimpleField = z.infer<typeof simpleFieldSchema>;
export type PortalField = z.infer<typeof fieldSchema>;

/** What a step waits for: these fees paid, and these other steps complete. */
export const opensSchema = z.strictObject({ feeIds: z.array(z.string().min(1).max(64)).max(20).optional(), steps: z.array(nodeId).max(20).optional() });
export type StepOpens = z.infer<typeof opensSchema>;
export const stepSchema = z.strictObject({
  id: nodeId, title: label, description: z.string().max(1000).optional(), fields: z.array(fieldSchema).max(80), showIf: conditionSchema.optional(),
  /** Closed until those fees are paid and those steps are complete. Empty: open from the start. */
  opens: opensSchema.optional(),
});
export type PortalStep = z.infer<typeof stepSchema>;

export const formSchema = z.strictObject({
  id: nodeId, name: z.string().trim().min(1).max(120),
  /** ENQUIRY: anyone, without signing in; makes a lead. SUBMISSION: the signed-in application or request. */
  purpose: z.enum(["ENQUIRY", "SUBMISSION"]),
  steps: z.array(stepSchema).min(1).max(20),
  submitLabel: z.string().max(60).default("Submit"),
  successTitle: z.string().max(200).default("Thank you"), successText: z.string().max(2000).default("We have received it and will be in touch."),
  /** The person confirms this before sending in. */
  declaration: z.string().max(3000).optional(),
}).superRefine((form, context) => {
  const seen = new Set<string>(), ids = new Set<string>();
  form.steps.forEach((step, stepAt) => {
    if (ids.has(step.id)) context.addIssue({ code: "custom", path: ["steps", stepAt, "id"], message: "Two steps have the same id" });
    ids.add(step.id);
    step.fields.forEach((field, fieldAt) => {
      const path = ["steps", stepAt, "fields", fieldAt];
      if (seen.has(field.key)) context.addIssue({ code: "custom", path: [...path, "key"], message: `Two questions use the key "${field.key}"` });
      seen.add(field.key);
      if (ids.has(field.id)) context.addIssue({ code: "custom", path: [...path, "id"], message: "Two questions have the same id" });
      ids.add(field.id);
      if (CHOICE_TYPES.has(field.type) && !field.options?.length) context.addIssue({ code: "custom", path: [...path, "options"], message: `"${field.label}" needs at least one choice` });
      if (field.options && new Set(field.options.map((option) => option.value)).size !== field.options.length) context.addIssue({ code: "custom", path: [...path, "options"], message: `"${field.label}" has the same choice twice` });
      if (field.type === "file" && form.purpose === "ENQUIRY") context.addIssue({ code: "custom", path: [...path, "type"], message: "Files can only be asked for after signing in" });
      if (field.type === "repeat") {
        const inner = new Set<string>();
        for (const part of field.fields) {
          if (inner.has(part.key)) context.addIssue({ code: "custom", path: [...path, "fields"], message: `Two questions of "${field.label}" use the key "${part.key}"` });
          inner.add(part.key);
          if (part.type === "file") context.addIssue({ code: "custom", path: [...path, "fields"], message: "A repeating group can't ask for files" });
          if (CHOICE_TYPES.has(part.type) && !part.options?.length) context.addIssue({ code: "custom", path: [...path, "fields"], message: `"${part.label}" needs at least one choice` });
        }
      }
    });
  });
});
export type PortalForm = z.infer<typeof formSchema>;

export type Answers = Record<string, unknown>;
export type AddressAnswer = { line1?: string; line2?: string; city?: string; state?: string; postcode?: string; country?: string };

const isFilled = (value: unknown) => Array.isArray(value) ? value.length > 0 : value && typeof value === "object" ? Object.values(value).some((part) => typeof part === "string" && part.trim()) : value !== undefined && value !== null && String(value).trim() !== "" && value !== false;

export function ruleHolds(rule: FormRule, answers: Answers): boolean {
  const value = answers[rule.field];
  if (rule.is === "filled") return !!isFilled(value);
  if (rule.is === "empty") return !isFilled(value);
  const wanted = String(rule.value ?? "").toLowerCase();
  const has = Array.isArray(value) ? value.some((part) => String(part).toLowerCase() === wanted) : String(value ?? "").toLowerCase() === wanted;
  if (rule.is === "equals") return has;
  if (rule.is === "not_equals") return !has;
  if (rule.is === "contains") return Array.isArray(value) ? has : String(value ?? "").toLowerCase().includes(wanted);
  if (!isFilled(value) || !Number.isFinite(Number(value)) || !Number.isFinite(Number(rule.value))) return false;
  return rule.is === "greater" ? Number(value) > Number(rule.value) : Number(value) < Number(rule.value);
}
export const conditionHolds = (condition: FormCondition | undefined, answers: Answers) =>
  !condition || (condition.match === "any" ? condition.rules.some((rule) => ruleHolds(rule, answers)) : condition.rules.every((rule) => ruleHolds(rule, answers)));

export function visibleSteps(form: Pick<PortalForm, "steps">, answers: Answers): PortalStep[] {
  return form.steps.filter((step) => conditionHolds(step.showIf, answers)).map((step) => ({ ...step, fields: step.fields.filter((field) => conditionHolds(field.showIf, answers)) }));
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const FORMATS: Record<string, [RegExp, string]> = {
  letters: [/^[\p{L}\p{M} .'’-]+$/u, "Use letters only"], digits: [/^\d+$/, "Use numbers only"], pincode_in: [/^[1-9]\d{5}$/, "Enter a 6-digit PIN code"],
  pan_in: [/^[A-Z]{5}\d{4}[A-Z]$/i, "Enter a PAN such as ABCDE1234F"], url: [/^https?:\/\/[^\s]+\.[^\s]+$/i, "Enter an address that starts with https://"],
};

function realDay(value: string) {
  if (!DAY.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}
function ageOn(birth: string, today: string) {
  const [by, bm, bd] = birth.split("-").map(Number), [ty, tm, td] = today.split("-").map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

export type CheckOptions = {
  /** Saving in between: only what is filled in is checked, nothing is asked for. */
  partial?: boolean;
  /** The day it is by the workspace's clock. Whoever knows the workspace passes it; without it, the day in India. */
  today?: string;
  /** Files the person uploaded per question; the answers themselves never say which files there are. */
  files?: Record<string, number>;
};

/** One answer, cleaned, or what is wrong with it. Unknown shapes are refused, never guessed. */
export function checkAnswer(field: PortalField, raw: unknown, options: CheckOptions = {}): { value?: unknown; error?: string } {
  const today = options.today ?? dayIn(Date.now(), "Asia/Kolkata");
  if (field.type === "file") {
    const count = options.files?.[field.key] ?? 0;
    return !options.partial && field.required && count === 0 ? { error: "Upload a file" } : {};
  }
  if (!isFilled(raw) && !(typeof raw === "number")) {
    if (field.type === "yesno" && raw === false) return { value: false };
    return field.required && !options.partial ? { error: field.type === "consent" ? "Please tick this to go on" : "This is needed" } : {};
  }
  switch (field.type) {
    case "consent": return raw === true ? { value: true } : { error: "Please tick this to go on" };
    case "yesno": return typeof raw === "boolean" ? { value: raw } : { error: "Choose yes or no" };
    case "number": {
      const number = typeof raw === "number" ? raw : typeof raw === "string" && /^-?\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN;
      if (!Number.isFinite(number)) return { error: "Enter a number" };
      if (field.min !== undefined && number < field.min) return { error: `Enter ${field.min} or more` };
      if (field.max !== undefined && number > field.max) return { error: `Enter ${field.max} or less` };
      return { value: number };
    }
    case "multiselect": {
      if (!Array.isArray(raw) || raw.length > 300 || raw.some((part) => typeof part !== "string")) return { error: "Choose from the list" };
      const allowed = new Set(field.options?.map((option) => option.value));
      return raw.every((part) => allowed.has(part)) ? { value: [...new Set(raw as string[])] } : { error: "Choose from the list" };
    }
    case "address": {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Enter an address" };
      const value: Record<string, string> = {};
      for (const part of ["line1", "line2", "city", "state", "postcode", "country"] as const) {
        const words = (raw as AddressAnswer)[part];
        if (words !== undefined && words !== null && (typeof words !== "string" || words.length > 200)) return { error: "This address is too long" };
        if (words?.trim()) value[part] = words.trim();
      }
      return field.required && !options.partial && (!value.line1 || !value.city) ? { error: "Enter at least the first line and the city" } : { value };
    }
    case "repeat": {
      if (!Array.isArray(raw) || raw.length > field.maxItems) return { error: `Add ${field.maxItems} at most` };
      if (!options.partial && raw.length < field.minItems) return { error: `Add at least ${field.minItems}` };
      const items: Answers[] = [];
      for (const [at, item] of raw.entries()) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return { error: "Check this list" };
        const cleaned: Answers = {};
        for (const part of field.fields) {
          if (NO_ANSWER_TYPES.has(part.type) || !conditionHolds(part.showIf, item as Answers)) continue;
          const checked = checkAnswer(part, (item as Answers)[part.key], options);
          if (checked.error) return { error: `${field.itemLabel || "Entry"} ${at + 1}, ${part.label}: ${checked.error}` };
          if (checked.value !== undefined) cleaned[part.key] = checked.value;
        }
        items.push(cleaned);
      }
      return { value: items };
    }
    default: break;
  }
  if (typeof raw !== "string") return { error: "Check this answer" };
  // No control characters: answers are shown in the CRM, in files and in messages.
  const value = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (value.length > (field.maxLength ?? (field.type === "textarea" ? 5000 : 500))) return { error: `Use ${field.maxLength ?? (field.type === "textarea" ? 5000 : 500)} characters at most` };
  if (field.type === "select" || field.type === "radio") return field.options?.some((option) => option.value === value) ? { value } : { error: "Choose from the list" };
  if (field.type === "email") return EMAIL.test(value) && value.length <= 254 ? { value: value.toLowerCase() } : { error: "Enter an email address such as name@example.com" };
  if (field.type === "phone") return /^\+?[\d\s()-]{6,24}$/.test(value) && value.replace(/\D/g, "").length >= 6 && value.replace(/\D/g, "").length <= 15 ? { value } : { error: "Enter a phone number with its country code" };
  if (field.type === "date") {
    if (!realDay(value)) return { error: "Enter a date" };
    if (field.dateRule === "past" && value > today) return { error: "Choose a day in the past" };
    if (field.dateRule === "future" && value < today) return { error: "Choose a day from today on" };
    if (field.minAge && ageOn(value, today) < field.minAge) return { error: `You need to be at least ${field.minAge}` };
    return { value };
  }
  if (!options.partial && field.minLength && value.length < field.minLength) return { error: `Use at least ${field.minLength} characters` };
  if (field.format) { const [pattern, message] = FORMATS[field.format]; if (!pattern.test(value)) return { error: message }; }
  return { value: field.format === "pan_in" ? value.toUpperCase() : value };
}

/**
 * Everything sent in, checked against the form. Only questions that are on screen count: an answer to a hidden or
 * unknown question is dropped, so nothing can be slipped in beside the form.
 */
export function checkAnswers(form: Pick<PortalForm, "steps">, raw: unknown, options: CheckOptions & { stepId?: string } = {}): { answers: Answers; errors: Record<string, string>; firstStepWithError: string | null } {
  const given: Answers = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Answers : {};
  const answers: Answers = {}, errors: Record<string, string> = {};
  let firstStepWithError: string | null = null;
  for (const step of visibleSteps(form, given)) {
    for (const field of step.fields) {
      if (NO_ANSWER_TYPES.has(field.type)) continue;
      const checked = checkAnswer(field, Object.prototype.hasOwnProperty.call(given, field.key) ? given[field.key] : undefined, options);
      if (checked.error && (!options.stepId || options.stepId === step.id)) { errors[field.key] = checked.error; firstStepWithError ??= step.id; }
      if (checked.value !== undefined) answers[field.key] = checked.value;
    }
  }
  return { answers, errors, firstStepWithError };
}

/** How far along somebody is: needed questions that are answered. */
export function formProgress(form: Pick<PortalForm, "steps">, answers: Answers, files: Record<string, number> = {}, today?: string): number {
  const needed = visibleSteps(form, answers).flatMap((step) => step.fields).filter((field) => field.required && !NO_ANSWER_TYPES.has(field.type));
  if (!needed.length) return Object.keys(answers).length ? 100 : 0;
  return Math.round((needed.filter((field) => !checkAnswer(field, answers[field.key], { files, today }).error).length / needed.length) * 100);
}
export const allFields = (form: Pick<PortalForm, "steps">): PortalField[] => form.steps.flatMap((step) => step.fields);

// ---- Steps that wait -------------------------------------------------------------------------------------------
/** What a step still waits for: fees by their id, and other steps by theirs. */
export type StepWaits = { feeIds: string[]; steps: string[] };
/**
 * The steps on screen that are closed now, and why. `unpaidFees`: the fees this person was asked for and hasn't settled;
 * a fee they were never asked for holds nothing up, and neither does a step that isn't shown. A step that waits for a
 * closed one is closed too. Two that wait for each other (the check before publishing stops that) hold nobody up.
 */
export function closedSteps(form: Pick<PortalForm, "steps">, answers: Answers, facts: { files?: Record<string, number>; unpaidFees?: ReadonlySet<string>; today?: string } = {}): Map<string, StepWaits> {
  const steps = new Map(visibleSteps(form, answers).map((step) => [step.id, step])), closed = new Map<string, StepWaits>(), done = new Set<string>(), onTheWay = new Set<string>();
  const complete = (step: PortalStep) => step.fields.every((field) => NO_ANSWER_TYPES.has(field.type) || !checkAnswer(field, answers[field.key], { files: facts.files, today: facts.today }).error);
  const look = (step: PortalStep) => {
    if (done.has(step.id) || onTheWay.has(step.id)) return;
    onTheWay.add(step.id);
    const feeIds = (step.opens?.feeIds ?? []).filter((id) => facts.unpaidFees?.has(id));
    const before = (step.opens?.steps ?? []).filter((id) => {
      const other = id === step.id ? undefined : steps.get(id);
      if (!other || onTheWay.has(id)) return false;
      look(other);
      return closed.has(id) || !complete(other);
    });
    onTheWay.delete(step.id); done.add(step.id);
    if (feeIds.length || before.length) closed.set(step.id, { feeIds, steps: before });
  };
  for (const step of steps.values()) look(step);
  return closed;
}
/** Steps that wait for each other in a circle: none of them would ever open. */
export function stepsInCircle(form: Pick<PortalForm, "steps">): Set<string> {
  const byId = new Map(form.steps.map((step) => [step.id, step])), circle = new Set<string>();
  for (const { id } of form.steps) {
    const seen = new Set<string>(), next = [...byId.get(id)?.opens?.steps ?? []];
    while (next.length) { const at = next.pop()!; if (at === id) { circle.add(id); break; } if (seen.has(at)) continue; seen.add(at); next.push(...byId.get(at)?.opens?.steps ?? []); }
  }
  return circle;
}
