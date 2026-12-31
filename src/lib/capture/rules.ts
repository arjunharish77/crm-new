import { customKeyOf, customStageField } from "@/lib/stage-rules";

// Capture rules (docs/crm/LEAD_SOURCES_PLAN.md): what happens to a lead or opportunity that is there already when it is
// pushed into the CRM again. One rule per field. Nothing here reads or writes: the server, the settings page and the
// tests use the same functions.

export const FIELD_RULES = ["IF_EMPTY", "OVERWRITE", "KEEP"] as const;
export type FieldRule = (typeof FIELD_RULES)[number];
export type FieldRules = Record<string, FieldRule>;
export const FIELD_RULE_LABELS: Record<FieldRule, string> = { IF_EMPTY: "Update if empty", OVERWRITE: "Overwrite", KEEP: "Do not update" };

export const LEAD_CAPTURE_FIELDS = [
  { key: "name", label: "Name" }, { key: "email", label: "Email" }, { key: "phone", label: "Phone" }, { key: "company", label: "Company" },
  { key: "source", label: "Source" }, { key: "status", label: "Status" }, { key: "ownerId", label: "Owner" },
] as const;
export const OPPORTUNITY_CAPTURE_FIELDS = [
  { key: "title", label: "Title" }, { key: "amount", label: "Amount" }, { key: "expectedCloseDate", label: "Expected close date" },
  { key: "priority", label: "Priority" }, { key: "stageId", label: "Stage" },
] as const;

/** Custom fields are named as in stage rules: "custom:<key>". */
export const customCaptureField = customStageField;
export const customCaptureKey = customKeyOf;

// Who works on it and how far it is: decided by people, so a push leaves them alone until an admin says otherwise.
const KEPT_AT_FIRST = new Set(["ownerId", "status", "stageId"]);
export const firstRule = (field: string): FieldRule => (KEPT_AT_FIRST.has(field) ? "KEEP" : "IF_EMPTY");
/** `own`: the rules of one source, which count before the workspace's. */
export const ruleOf = (field: string, rules: FieldRules | undefined, own?: FieldRules): FieldRule => own?.[field] ?? rules?.[field] ?? firstRule(field);

/**
 * NEW: on a record this push made. FILLED: it was empty. CHANGED: overwritten. KEPT: the rule left the old value.
 * SAME: it had this value. INVALID: not a value this field can have, so it was left out. CLEARED: the sender took back
 * their own earlier value; `value` is the one that went.
 */
export type FieldOutcome = "NEW" | "FILLED" | "CHANGED" | "KEPT" | "SAME" | "INVALID" | "CLEARED";
export type CapturedField = { key: string; label: string; value: unknown; outcome: FieldOutcome };
export const FIELD_OUTCOME_LABELS: Record<FieldOutcome, string> = { NEW: "Saved", FILLED: "Filled in", CHANGED: "Changed", KEPT: "Not changed", SAME: "Same as before", INVALID: "Not valid, left out", CLEARED: "Emptied" };

export const isEmptyValue = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && value.length === 0);

const digits = (value: unknown) => String(value ?? "").replace(/\D/g, "");
/** A lead without a name is saved under its number or address. That counts as having none. */
export function isStandInName(name: unknown, record: { phone?: unknown; email?: unknown }): boolean {
  if (isEmptyValue(name)) return true;
  const text = String(name).trim();
  if (!isEmptyValue(record.email) && text.toLowerCase() === String(record.email).trim().toLowerCase()) return true;
  return /^[+\d\s().-]+$/.test(text) && digits(text).length > 5 && !isEmptyValue(record.phone) && digits(record.phone).endsWith(digits(text).slice(-10));
}

function comparable(field: string, value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.map(String).sort());
  if (field === "expectedCloseDate") return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
  if (value instanceof Date) return value.toISOString();
  if (field === "phone") return digits(value);
  if (field === "amount") return String(Number(value));
  const text = String(value).trim();
  return field === "email" ? text.toLowerCase() : text;
}
export const sameValue = (field: string, a: unknown, b: unknown) => (isEmptyValue(a) || isEmptyValue(b) ? isEmptyValue(a) && isEmptyValue(b) : comparable(field, a) === comparable(field, b));

export type IncomingField = { key: string; label: string; value: unknown; invalid?: boolean };
/**
 * What a push changes on a record that is there. `current` and the incoming values are as they are stored. An empty
 * value never clears one, but for the sender's own from before (`said`), when nobody has changed that since. `locked`:
 * fields this sender may neither replace nor fill in, whatever the rule says: a phone number or email that anybody can
 * type into a public form would otherwise open the lead's portal to them. `closed`: fields it may not write at all.
 */
export function planUpdate(input: {
  incoming: IncomingField[]; current: Record<string, unknown>; rules?: FieldRules; own?: FieldRules; locked?: ReadonlySet<string>; closed?: ReadonlySet<string>; said?: ReadonlyMap<string, unknown>;
}): { patch: Record<string, unknown>; fields: CapturedField[] } {
  const patch: Record<string, unknown> = {};
  const fields: CapturedField[] = [];
  for (const { key, label, value, invalid } of input.incoming) {
    const had = input.current[key];
    if (isEmptyValue(value)) {
      if (isEmptyValue(had) || invalid || input.closed?.has(key) || !input.said?.has(key) || !sameValue(key, had, input.said.get(key))) continue;
      patch[key] = null;
      fields.push({ key, label, value: had, outcome: "CLEARED" });
      continue;
    }
    const empty = key === "name" ? isStandInName(had, input.current) : isEmptyValue(had);
    let outcome: FieldOutcome = "KEPT";
    if (invalid) outcome = "INVALID";
    else if (sameValue(key, had, value)) outcome = "SAME";
    else if (!input.closed?.has(key) && !input.locked?.has(key)) {
      const rule = ruleOf(key, input.rules, input.own);
      if (rule !== "KEEP" && empty) outcome = "FILLED";
      else if (rule === "OVERWRITE") outcome = "CHANGED";
    }
    if (outcome === "FILLED" || outcome === "CHANGED") patch[key] = value;
    fields.push({ key, label, value, outcome });
  }
  return { patch, fields };
}

export const newFields = (incoming: IncomingField[]): CapturedField[] =>
  incoming.filter((field) => !isEmptyValue(field.value)).map(({ key, label, value, invalid }) => ({ key, label, value, outcome: invalid ? "INVALID" : "NEW" }));

const wrote = (field: CapturedField) => field.outcome === "FILLED" || field.outcome === "CHANGED" || field.outcome === "CLEARED";
/** Fields a plan meant to change that couldn't be: a duplicate rule or a field's own rule refused it. */
export const leftAsWas = (fields: CapturedField[], keys?: ReadonlySet<string>): CapturedField[] =>
  fields.map((field) => (wrote(field) && (!keys || keys.has(field.key)) ? { ...field, outcome: "KEPT" } : field));

export const changedSomething = (fields: CapturedField[]) => fields.some(wrote);

/**
 * The outcome of a capture's activity. The first one is written together with the record, so it says nothing about
 * whether anybody has worked on it: "last activity" and the reports built on it leave it out. A repeat counts.
 */
export const FIRST_CAPTURE = "CAPTURE_NEW";
export const REPEAT_CAPTURE = "CAPTURE_REPEAT";
export const notFirstCaptureSql = (outcome: string) => `${outcome} is distinct from '${FIRST_CAPTURE}'`;
