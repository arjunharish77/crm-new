import { MAX_TEMPLATE_VARIABLES, SYSTEM_PLACEHOLDERS, VARIABLE_KEY_PATTERN, type SystemPlaceholder, type TemplateVariable } from "@/lib/communication-templates/variables";
import type { FieldOption } from "@/components/communications/templates/builder/types";

// UI audit TB-20: "Insert field" declares the variable on use. A template variable is a key bound to a
// stable field id (variables.ts); picking a CRM field reuses the variable already bound to it, or adds
// one with a readable key made from the field label. Pure, so the same key comes out every time.

/** A key for a field: the label in snake case ("Lead name" -> lead_name), unique among `taken`. */
export function variableKeyFor(field: Pick<FieldOption, "label" | "fieldId">, taken: Iterable<string>): string {
  const used = new Set(taken);
  const slug = (value: string) => value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+/, "").replace(/_+$/, "");
  let base = slug(field.label) || slug(field.fieldId) || "field";
  base = base.slice(0, 40).replace(/_+$/, "");
  if (!VARIABLE_KEY_PATTERN.test(base)) base = "field";
  let key = base;
  for (let n = 2; used.has(key); n += 1) key = `${base}_${n}`;
  return key;
}

export type EnsureResult = { variables: TemplateVariable[]; key: string; added: boolean };

/** The variable for this field: the one already declared, or a new one appended. */
export function ensureVariable(variables: readonly TemplateVariable[], field: FieldOption): EnsureResult {
  const existing = variables.find((variable) => variable.source === field.source && variable.fieldId === field.fieldId);
  if (existing) return { variables: [...variables], key: existing.key, added: false };
  if (variables.length >= MAX_TEMPLATE_VARIABLES) throw new Error("TOO_MANY_VARIABLES");
  const key = variableKeyFor(field, variables.map((variable) => variable.key));
  return { variables: [...variables, { key, source: field.source, fieldId: field.fieldId, label: field.label.slice(0, 80), required: false }], key, added: true };
}

export const SOURCE_LABELS: Record<FieldOption["source"], string> = {
  lead: "Lead",
  opportunity: "Opportunity",
  owner: "Record owner",
  tenant: "Workspace",
};

export const SYSTEM_PLACEHOLDER_LABELS: Record<SystemPlaceholder, string> = {
  "system.unsubscribe_url": "Unsubscribe link address",
  "system.preference_url": "Email preferences link address",
  "system.postal_address": "Your postal address",
};

export type FieldGroup = { heading: string; fields: FieldOption[] };

/** Fields grouped for the menu: standard fields by record, then custom fields by record. */
export function groupFields(fields: readonly FieldOption[]): FieldGroup[] {
  const groups: FieldGroup[] = [];
  for (const custom of [false, true]) {
    for (const source of Object.keys(SOURCE_LABELS) as FieldOption["source"][]) {
      const list = fields.filter((field) => field.source === source && field.custom === custom);
      if (list.length) groups.push({ heading: custom ? `${SOURCE_LABELS[source]} custom fields` : `${SOURCE_LABELS[source]} fields`, fields: list });
    }
  }
  return groups;
}

export { SYSTEM_PLACEHOLDERS };

/** The human label for a variable key (its own label, else its field's label, else the key). */
export function variableLabel(key: string, variables: readonly TemplateVariable[], fields: readonly FieldOption[]): string {
  const variable = variables.find((item) => item.key === key);
  if (!variable) return (SYSTEM_PLACEHOLDER_LABELS as Record<string, string>)[key] ?? key;
  if (variable.label) return variable.label;
  return fields.find((field) => field.source === variable.source && field.fieldId === variable.fieldId)?.label ?? key;
}

/** Insert `token` into `value` at the caret (or at the end); `pad` adds a space before it when needed (not in HTML). */
export function insertAtCaret(value: string, token: string, start?: number | null, end?: number | null, pad = true): { value: string; caret: number } {
  const from = typeof start === "number" && start >= 0 && start <= value.length ? start : value.length;
  const to = typeof end === "number" && end >= from && end <= value.length ? end : from;
  const before = value.slice(0, from);
  const spacer = pad && before && !/\s$/.test(before) ? " " : "";
  const next = `${before}${spacer}${token}${value.slice(to)}`;
  return { value: next, caret: before.length + spacer.length + token.length };
}
