// Dependent dropdowns and validation rules for custom fields (MH-18, 25 Dec 2026).
//
// One set of pure functions, used by the server (saveCustomFieldValues, which every write of a custom
// value goes through, and the public-form check) and by the record forms in the browser, so what a
// form filters and flags is what the server refuses. No server imports.
//
// A workspace that sets nothing up has no rules and no dependencies: every function then answers
// "fine" without looking at the value.
//
// Rules of one field (stored in "FieldValidationRule", one row per field):
//   text    -- shortest and longest length, and a format: letters, digits, email or a pattern;
//   number  -- smallest and largest value;
//   date    -- not in the past, or not in the future (the workspace's calendar day; five minutes of
//              slack for a date with a time).
// A dependency (stored in "FieldDependencyRule", one row per child field): for each option of the
// child dropdown, the values of the parent dropdown it belongs to. An option with none is offered always.
import { FORM_PATTERN_ANSWER_MAX_LENGTH, formPatternProblem } from "@/lib/forms/form-schema";
import { optionValueOf, type FieldOption } from "@/lib/option-match";

export type FieldRuleFormat = "LETTERS" | "DIGITS" | "EMAIL" | "PATTERN";
export type FieldDateRule = "NOT_PAST" | "NOT_FUTURE";

export type FieldRules = {
  minLength?: number;
  maxLength?: number;
  format?: FieldRuleFormat;
  pattern?: string;
  min?: number;
  max?: number;
  date?: FieldDateRule;
  /** The admin's own words for a value that breaks a rule; a plain default when empty. */
  message?: string;
};

export type FieldDependency = {
  parentId: string;
  parentKey: string;
  parentLabel: string;
  /** Child option -> the parent values it belongs to. An option that is missing here is offered always. */
  optionParents: Record<string, string[]>;
};

/** A field as the checks need it. */
export type RuleField = {
  id?: string;
  key: string;
  label: string;
  type: string;
  options?: unknown;
  rules?: FieldRules | null;
  dependsOn?: FieldDependency | null;
};

/** How a writer is held to the rules (see fieldRuleModeFor in lib/server/field-rules.ts). */
export type FieldRuleMode = {
  /** False for the CRM's own writes (automations, call outcomes, voice bot): nothing is checked. */
  enforce?: boolean;
  /** Fields this writer may not see: a dependency on one of them is not checked, so it can't be probed. */
  hiddenKeys?: Iterable<string>;
  /** Only a parent value sent in the same write counts; the stored one is never looked at (forms). */
  parentsFromWriteOnly?: boolean;
  /**
   * Imports, the public and integration API, and a bulk change of one field (owner's answer 32): a write
   * that changes a parent dropdown without its dependent dropdown is refused when the record's
   * stored choice wouldn't belong to the new value (leftBehindChoices). Nothing is cleared for them.
   * Not set for a person's own edits: the CRM's screens clear the child or send the pair.
   */
  refuseLeftBehindChoices?: boolean;
  /**
   * Only for values that come from outside (other systems, files): where a save writes down what a dropdown that takes
   * new values by itself doesn't have yet (lib/server/new-options.ts). Absent: nothing is added, and nothing is let
   * through that the dropdown wouldn't offer.
   */
  newOptions?: NewOptions;
};

/** A value that came in and isn't an option, or not one under this value of the dropdown it depends on. */
export type NewOption = { fieldId: string; value: string; parentValue: string | null };
export type NewOptions = NewOption[];

export const FIELD_RULE_MESSAGE_MAX_LENGTH = 150;
export const FIELD_RULE_TEXT_MAX_LENGTH = 10000;
const MAX_TIED_OPTIONS = 2000;
const MAX_PARENTS_PER_OPTION = 500;
const DATETIME_SLACK_MS = 5 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LETTERS_PATTERN = /^[\p{L}\p{M}\s]+$/u;
const DIGITS_PATTERN = /^[0-9]+$/;

export type FieldRuleKind = "text" | "number" | "date";

/** Which rules a field type can carry; null for a type without rules (dropdown, checkbox, phone, email, web address). */
export function fieldRuleKind(type: unknown): FieldRuleKind | null {
  switch (String(type ?? "").toUpperCase()) {
    case "TEXT":
    case "TEXTAREA":
    case "LONG_TEXT":
      return "text";
    case "NUMBER":
    case "CURRENCY":
    case "PERCENT":
    case "DECIMAL":
      return "number";
    case "DATE":
    case "DATETIME":
      return "date";
    default:
      return null;
  }
}

/** A single-choice dropdown: the only kind that can be a parent or a child. */
export function isDropdownType(type: unknown) {
  return ["DROPDOWN", "SELECT", "PICKLIST"].includes(String(type ?? "").toUpperCase());
}

export class FieldRuleError extends Error {
  /** Field key -> the message to show beside it. */
  readonly fieldErrors: Record<string, string>;
  /** The keys among them refused because a dropdown that depends on that field would be left with a choice that doesn't fit. */
  readonly leftBehind: string[];
  constructor(fieldErrors: Record<string, string>, summary?: string, leftBehind: string[] = []) {
    super(summary || Object.values(fieldErrors).join(" "));
    this.name = "FieldRuleError";
    this.fieldErrors = fieldErrors;
    this.leftBehind = leftBehind;
  }
}

/** An admin's rule or dependency settings that can't be saved; the message says what to change. */
export class FieldRuleSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FieldRuleSettingsError";
  }
}

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const loose = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const same = (a: unknown, b: unknown) => JSON.stringify(blank(a) ? null : a) === JSON.stringify(blank(b) ? null : b);

function wholeNumber(value: unknown, max: number): number | null | "bad" {
  if (blank(value)) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) return "bad";
  return number;
}

/**
 * An admin's rules for a field of this type, cleaned for storing: only what the type can carry, nothing
 * empty. `problem` says what to change when they can't be saved. Also run on stored rules when they are
 * read, so rules left over from another type are ignored.
 */
export function cleanFieldRules(type: unknown, input: unknown): { rules: FieldRules | null; problem: string | null } {
  const kind = fieldRuleKind(type);
  if (!kind || !input || typeof input !== "object" || Array.isArray(input)) return { rules: null, problem: null };
  const raw = input as Record<string, unknown>;
  const rules: FieldRules = {};
  if (kind === "text") {
    const minLength = wholeNumber(raw.minLength, FIELD_RULE_TEXT_MAX_LENGTH);
    const maxLength = wholeNumber(raw.maxLength, FIELD_RULE_TEXT_MAX_LENGTH);
    if (minLength === "bad" || maxLength === "bad") return { rules: null, problem: `Use a whole number from 1 to ${FIELD_RULE_TEXT_MAX_LENGTH} for a length.` };
    if (minLength !== null && maxLength !== null && minLength > maxLength) return { rules: null, problem: "The shortest length can't be more than the longest." };
    if (minLength !== null) rules.minLength = minLength;
    if (maxLength !== null) rules.maxLength = maxLength;
    const format = blank(raw.format) ? null : String(raw.format).toUpperCase();
    if (format !== null) {
      if (!["LETTERS", "DIGITS", "EMAIL", "PATTERN"].includes(format)) return { rules: null, problem: "Choose one of the formats in the list." };
      rules.format = format as FieldRuleFormat;
      if (format === "PATTERN") {
        const pattern = typeof raw.pattern === "string" ? raw.pattern : "";
        if (!pattern) return { rules: null, problem: "Enter the pattern, or choose another format." };
        const problem = formPatternProblem(pattern);
        if (problem) return { rules: null, problem };
        rules.pattern = pattern;
      }
    }
  } else if (kind === "number") {
    for (const key of ["min", "max"] as const) {
      if (blank(raw[key])) continue;
      const number = Number(raw[key]);
      if (!Number.isFinite(number)) return { rules: null, problem: "Use a number for the smallest and largest value." };
      rules[key] = number;
    }
    if (rules.min !== undefined && rules.max !== undefined && rules.min > rules.max) return { rules: null, problem: "The smallest value can't be more than the largest." };
  } else {
    const date = blank(raw.date) ? null : String(raw.date).toUpperCase();
    if (date !== null) {
      if (date !== "NOT_PAST" && date !== "NOT_FUTURE") return { rules: null, problem: "Choose one of the date rules in the list." };
      rules.date = date;
    }
  }
  if (!Object.keys(rules).length) return { rules: null, problem: null };
  const message = typeof raw.message === "string" ? raw.message.trim() : "";
  if (message.length > FIELD_RULE_MESSAGE_MAX_LENGTH) return { rules: null, problem: `Keep the message to ${FIELD_RULE_MESSAGE_MAX_LENGTH} characters or fewer.` };
  if (message) rules.message = message;
  return { rules, problem: null };
}

const compiled = new Map<string, RegExp | null>();

// The admin's pattern, compiled once; null when it isn't safe to run (then it is ignored, as on forms).
function safePattern(pattern: string | undefined): RegExp | null {
  if (!pattern) return null;
  if (!compiled.has(pattern)) {
    if (compiled.size > 500) compiled.clear();
    compiled.set(pattern, formPatternProblem(pattern) ? null : new RegExp(`^(?:${pattern})$`));
  }
  return compiled.get(pattern) ?? null;
}

function dayInZone(date: Date, timeZone: string | undefined) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  }
}

export type FieldRuleContext = { now?: Date; timeZone?: string };

/**
 * The message for a value that breaks the field's own rules, or null. An empty value never breaks a
 * rule ("required" is a separate setting). `value` may be what was typed or sent (a date as
 * "2027-01-31" is read as that calendar day) or the stored form.
 */
export function fieldValueProblem(field: RuleField, value: unknown, context: FieldRuleContext = {}): string | null {
  const rules = field.rules;
  const kind = fieldRuleKind(field.type);
  if (!rules || !kind || blank(value)) return null;
  const label = field.label || "This field";
  const say = (fallback: string) => rules.message || fallback;
  if (kind === "text") {
    const text = String(value);
    const length = Array.from(text).length;
    const pattern = rules.format === "PATTERN" ? safePattern(rules.pattern) : null;
    if (rules.minLength !== undefined && length < rules.minLength) return say(`${label} must be at least ${rules.minLength} characters.`);
    if (rules.maxLength !== undefined && length > rules.maxLength) return say(`${label} can be at most ${rules.maxLength} characters.`);
    if (rules.format === "LETTERS" && !LETTERS_PATTERN.test(text)) return say(`${label} can only have letters.`);
    if (rules.format === "DIGITS" && !DIGITS_PATTERN.test(text)) return say(`${label} can only have digits.`);
    if (rules.format === "EMAIL" && !EMAIL_PATTERN.test(text.trim())) return say(`${label} must be an email address, like name@example.com.`);
    if (pattern && (text.length > FORM_PATTERN_ANSWER_MAX_LENGTH || !pattern.test(text))) return say(`${label} isn't in the right format.`);
    return null;
  }
  if (kind === "number") {
    const number = Number(value);
    if (!Number.isFinite(number)) return null; // not a number at all: refused elsewhere, as before
    if (rules.min !== undefined && number < rules.min) return say(`${label} must be ${rules.min} or more.`);
    if (rules.max !== undefined && number > rules.max) return say(`${label} must be ${rules.max} or less.`);
    return null;
  }
  if (!rules.date) return null;
  const now = context.now ?? new Date();
  const dayOnly = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? value.trim() : null;
  const date = dayOnly ? null : value instanceof Date ? value : new Date(String(value));
  if (!dayOnly && (!date || Number.isNaN(date.getTime()))) return null; // not a date: refused elsewhere
  if (String(field.type).toUpperCase() === "DATETIME" && date) {
    if (rules.date === "NOT_PAST" && date.getTime() < now.getTime() - DATETIME_SLACK_MS) return say(`${label} can't be in the past.`);
    if (rules.date === "NOT_FUTURE" && date.getTime() > now.getTime() + DATETIME_SLACK_MS) return say(`${label} can't be in the future.`);
    return null;
  }
  const day = dayOnly ?? dayInZone(date!, context.timeZone);
  const today = dayInZone(now, context.timeZone);
  if (rules.date === "NOT_PAST" && day < today) return say(`${label} can't be in the past.`);
  if (rules.date === "NOT_FUTURE" && day > today) return say(`${label} can't be in the future.`);
  return null;
}

/** The parent values a child option belongs to; empty when it is offered always. */
export function parentsOfOption(dependency: Pick<FieldDependency, "optionParents"> | null | undefined, option: unknown): string[] {
  const map = dependency?.optionParents;
  if (!map || blank(option)) return [];
  const text = String(option);
  if (Array.isArray(map[text])) return map[text];
  const key = loose(text);
  const close = Object.keys(map).filter((name) => loose(name) === key);
  return close.length === 1 && Array.isArray(map[close[0]]) ? map[close[0]] : [];
}

/** Whether a child option may be chosen while the parent holds `parentValue` (capitals and extra spaces don't matter). */
export function optionFitsParent(dependency: Pick<FieldDependency, "optionParents"> | null | undefined, option: unknown, parentValue: unknown): boolean {
  const parents = parentsOfOption(dependency, option);
  if (!parents.length) return true;
  if (blank(parentValue)) return false;
  const key = loose(parentValue);
  return parents.some((parent) => loose(parent) === key);
}

/** The child's options to offer for this parent value. */
export function dependentOptions<T extends FieldOption>(options: T[] | null | undefined, dependency: Pick<FieldDependency, "optionParents"> | null | undefined, parentValue: unknown): T[] {
  const list = Array.isArray(options) ? options : [];
  if (!dependency) return list;
  return list.filter((option) => optionFitsParent(dependency, optionValueOf(option), parentValue));
}

/** The message for a child value that doesn't belong to the parent's value, or null. */
export function dependencyProblem(field: RuleField, value: unknown, parentValue: unknown): string | null {
  const dependency = field.dependsOn;
  if (!dependency || blank(value) || Array.isArray(value)) return null;
  if (optionFitsParent(dependency, value, parentValue)) return null;
  const label = field.label || "This field";
  if (blank(parentValue)) return `Choose ${dependency.parentLabel} first: “${String(value)}” is only offered for some of its values.`;
  return `“${String(value)}” isn't a choice for ${label} when ${dependency.parentLabel} is “${String(parentValue)}”.`;
}

/**
 * Checks the values one write changes on one record. Returns field key -> message for each value
 * that is refused.
 *
 *   - A field is checked only when its value changes in this write (`next` differs from `current`),
 *     so an old value that breaks a newer rule never blocks a save of something else, and stays
 *     until someone edits that field. Clearing a value is always allowed.
 *   - A child dropdown is also checked when its parent's value changes in the same write and the
 *     child is part of that write. A write that changes only the parent leaves the child alone.
 *   - A dependency on a parent the writer may not see is not checked.
 */
export function checkRecordValues(input: {
  fields: RuleField[];
  /** The values being written, by field key. */
  next: Record<string, unknown>;
  /** The record's stored values, by field key ({} for a new record). */
  current?: Record<string, unknown> | null;
  /** The values as they were sent, when `next` holds their stored form (a date sent as a day). */
  raw?: Record<string, unknown> | null;
  hiddenKeys?: Iterable<string> | null;
  parentsFromWriteOnly?: boolean;
  now?: Date;
  timeZone?: string;
}): Record<string, string> {
  const errors: Record<string, string> = {};
  const current = input.current ?? {};
  const hidden = new Set(input.hiddenKeys ?? []);
  const written = (key: string) => Object.prototype.hasOwnProperty.call(input.next, key);
  for (const field of input.fields) {
    if (!written(field.key) || (!field.rules && !field.dependsOn)) continue;
    const value = input.next[field.key];
    if (blank(value)) continue;
    const changed = !same(value, current[field.key]);
    if (changed && field.rules) {
      const sent = input.raw && Object.prototype.hasOwnProperty.call(input.raw, field.key) && String(field.type).toUpperCase() === "DATE" ? input.raw[field.key] : value; // a date-time is judged as it is stored
      const problem = fieldValueProblem(field, sent, { now: input.now, timeZone: input.timeZone });
      if (problem) { errors[field.key] = problem; continue; }
    }
    const dependency = isDropdownType(field.type) ? field.dependsOn : null;
    if (!dependency || hidden.has(dependency.parentKey)) continue;
    const parentWritten = written(dependency.parentKey);
    if (!parentWritten && input.parentsFromWriteOnly) continue;
    const parentValue = parentWritten ? input.next[dependency.parentKey] : current[dependency.parentKey];
    const parentChanged = parentWritten && !same(parentValue, current[dependency.parentKey]);
    if (!changed && !parentChanged) continue;
    const problem = dependencyProblem(field, value, parentValue);
    if (problem) errors[field.key] = problem;
  }
  return errors;
}

export type LeftBehindChoice = { parentKey: string; parentLabel: string; childKey: string; childLabel: string; message: string };

/**
 * The dependent dropdowns a write would leave with a choice that doesn't fit (owner's answer 32):
 * the write changes a parent dropdown, the child is not part of the write, and the record's stored
 * choice doesn't belong to the parent's new value (or the parent is emptied and the choice needs
 * one). A write that sends the child too, with a choice that fits or empty, is judged by
 * checkRecordValues as before and is not listed here. A pair in which one field is hidden from the
 * writer is left alone: the message would give its value away.
 */
export function leftBehindChoices(input: {
  fields: RuleField[];
  /** The values being written, by field key (as stored). */
  next: Record<string, unknown>;
  /** The record's stored values, by field key ({} for a new record). */
  current?: Record<string, unknown> | null;
  hiddenKeys?: Iterable<string> | null;
}): LeftBehindChoice[] {
  const current = input.current ?? {};
  const hidden = new Set(input.hiddenKeys ?? []);
  const written = (key: string) => Object.prototype.hasOwnProperty.call(input.next, key);
  const found: LeftBehindChoice[] = [];
  for (const field of input.fields) {
    const dependency = isDropdownType(field.type) ? field.dependsOn : null;
    if (!dependency || written(field.key) || !written(dependency.parentKey)) continue;
    if (hidden.has(dependency.parentKey) || hidden.has(field.key)) continue;
    const parentValue = input.next[dependency.parentKey];
    if (same(parentValue, current[dependency.parentKey])) continue;
    const own = current[field.key];
    if (blank(own) || Array.isArray(own) || optionFitsParent(dependency, own, parentValue)) continue;
    const label = field.label || "A dependent field";
    const message = blank(parentValue)
      ? `${label} is “${String(own)}”, which is only offered for some values of ${dependency.parentLabel}. Empty ${label} in the same change, or keep ${dependency.parentLabel}.`
      : `${label} is “${String(own)}”, which isn't a choice when ${dependency.parentLabel} is “${String(parentValue)}”. Give a ${label} that fits in the same change, or empty it.`;
    found.push({ parentKey: dependency.parentKey, parentLabel: dependency.parentLabel, childKey: field.key, childLabel: label, message });
  }
  return found;
}

/** One line for places that show a single message (an import row, an API answer): each message with its field's name. */
export function describeFieldRuleErrors(fields: Array<{ key: string; label: string }>, errors: Record<string, string>): string {
  return Object.entries(errors)
    .map(([key, message]) => {
      const label = fields.find((field) => field.key === key)?.label;
      return label && !message.includes(label) ? `${label}: ${message}` : message;
    })
    .join(" ");
}

/** The child fields (by key) whose value no longer fits after the parent `parentKey` becomes `parentValue`, with those that hang on them. */
export function childrenToClear(fields: RuleField[], values: Record<string, unknown>, parentKey: string, parentValue: unknown, skipKeys?: Iterable<string> | null): RuleField[] {
  const skip = new Set(skipKeys ?? []);
  const cleared: RuleField[] = [];
  const walk = (key: string, value: unknown, depth: number) => {
    if (depth > 20) return;
    for (const field of fields) {
      if (field.dependsOn?.parentKey !== key || !isDropdownType(field.type) || skip.has(field.key) || cleared.includes(field)) continue;
      const own = values[field.key];
      if (blank(own) || optionFitsParent(field.dependsOn, own, value)) continue;
      cleared.push(field);
      walk(field.key, null, depth + 1);
    }
  };
  walk(parentKey, parentValue, 0);
  return cleared;
}

/** Option names as plain text. */
export function optionNames(options: unknown): string[] {
  return Array.isArray(options) ? options.map((option) => optionValueOf(option as FieldOption)).filter((name) => name !== "") : [];
}

/**
 * Options renamed in place: the list has the same length, and at a position the old name is gone
 * from the list and the new one wasn't in it. Anything else (a line added, removed or moved) is not
 * a rename. Old name -> new name.
 */
export function carryOptionRenames(before: string[], after: string[]): Record<string, string> {
  const renames: Record<string, string> = {};
  if (before.length !== after.length) return renames;
  before.forEach((old, index) => {
    const now = after[index];
    if (old !== now && !after.includes(old) && !before.includes(now)) renames[old] = now;
  });
  return renames;
}

/**
 * The option -> parent values map, cleaned for storing: only the child's own options, each parent
 * value once, nothing empty. Parent values that are no longer options of the parent are kept (the
 * option then stays tied to them and the field window marks them), never silently widened.
 */
export function cleanOptionParents(childOptions: string[], input: unknown): Record<string, string[]> {
  const cleaned: Record<string, string[]> = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return cleaned;
  const allowed = new Set(childOptions);
  for (const [option, parents] of Object.entries(input as Record<string, unknown>)) {
    if (!allowed.has(option) || !Array.isArray(parents)) continue;
    const list = [...new Set(parents.filter((parent) => typeof parent === "string" || typeof parent === "number").map((parent) => String(parent).trim().slice(0, 500)).filter(Boolean))].slice(0, MAX_PARENTS_PER_OPTION);
    if (list.length) cleaned[option] = list;
    if (Object.keys(cleaned).length >= MAX_TIED_OPTIONS) break;
  }
  return cleaned;
}

/** The map after options were renamed: `childRenames` move the ties to the new option name, `parentRenames` rewrite the parent values. */
export function renameInOptionParents(map: Record<string, string[]>, childRenames: Record<string, string>, parentRenames: Record<string, string>): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [option, parents] of Object.entries(map ?? {})) {
    next[childRenames[option] ?? option] = [...new Set((Array.isArray(parents) ? parents : []).map((parent) => parentRenames[parent] ?? parent))];
  }
  return next;
}

export type FieldRuleRow = {
  id: string;
  key: string;
  label: string;
  type: string;
  options?: unknown;
  objectId?: string | null;
  entityTypeId?: string | null;
  /** "FieldValidationRule".config of the field's RULES row. */
  ruleConfig?: unknown;
  /** { parentId, optionParents } from the field's "FieldDependencyRule" row. */
  dependency?: unknown;
};

/** Whether `parent` may be the parent of `child`: another dropdown of the same record type, on every record the child is on. */
export function parentProblem(child: Pick<FieldRuleRow, "id" | "type" | "objectId" | "entityTypeId">, parent: Pick<FieldRuleRow, "id" | "type" | "objectId" | "entityTypeId"> | null | undefined): string | null {
  if (!isDropdownType(child.type)) return "Only a dropdown can depend on another field.";
  if (!parent) return "The field it depends on doesn't exist any more. Choose another.";
  if (parent.id === child.id) return "A field can't depend on itself.";
  if (!isDropdownType(parent.type)) return "It can only depend on a dropdown.";
  if ((parent.objectId ?? null) !== (child.objectId ?? null)) return "It can only depend on a field of the same record type.";
  if (parent.entityTypeId && parent.entityTypeId !== child.entityTypeId) return "It can't depend on a field that only one type has.";
  return null;
}

/**
 * Rows of field definitions (one record type, or all of them) with their stored settings, as the
 * checks and the forms need them. Settings that no longer fit are left out: rules of another type,
 * a dependency whose parent is gone, is no dropdown any more, or is of another record type.
 */
export function ruleFieldsFromRows<T extends FieldRuleRow>(rows: T[]): Array<T & { rules: FieldRules | null; dependsOn: FieldDependency | null }> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const rules = row.ruleConfig ? cleanFieldRules(row.type, row.ruleConfig).rules : null;
    let dependsOn: FieldDependency | null = null;
    const stored = row.dependency && typeof row.dependency === "object" ? (row.dependency as { parentId?: unknown; optionParents?: unknown }) : null;
    const parent = stored && typeof stored.parentId === "string" ? byId.get(stored.parentId) : undefined;
    if (stored && parent && !parentProblem(row, parent)) {
      dependsOn = { parentId: parent.id, parentKey: parent.key, parentLabel: parent.label, optionParents: cleanOptionParents(optionNames(row.options), stored.optionParents) };
    }
    return { ...row, rules, dependsOn };
  });
}
