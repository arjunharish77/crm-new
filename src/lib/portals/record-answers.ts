import type { EligibilityFacts } from "@/lib/application-eligibility";
import { addressText } from "./answer-words";
import { allFields, type AddressAnswer, type Answers, type PortalForm, type SimpleField } from "./forms";
import { packOf, type MapTarget } from "./packs";

// Answers that go to the fields of the record a submission becomes: `application.custom.<key>`,
// `opportunity.custom.<key>`, and for an application what its eligibility is checked by. Nothing here reads or writes.

/** The questions that fit a field of the CRM, by its kind. */
export const typesForField = (type: string | undefined): string[] => {
  switch (String(type).toUpperCase()) {
    case "NUMBER": case "CURRENCY": case "PERCENT": case "DECIMAL": return ["number"];
    case "BOOLEAN": case "CHECKBOX": return ["yesno"];
    case "DATE": case "DATETIME": return ["date"];
    case "MULTI_SELECT": return ["multiselect", "select", "radio"];
    case "DROPDOWN": case "SELECT": return ["select", "radio", "text", "country"];
    case "PHONE": return ["phone"];
    case "EMAIL": return ["email"];
    default: return ["text", "textarea", "email", "phone", "number", "date", "select", "radio", "multiselect", "country", "address"];
  }
};
/** The workspace's own fields as places an answer can go to. */
export const recordTargets = (packKey: string, fields: ReadonlyArray<{ key: string; label: string; type?: string; program?: string | null }>): MapTarget[] => {
  const { record } = packOf(packKey);
  return fields.map((field) => ({ key: `${record}.custom.${field.key}`, label: field.program ? `${field.label} (${field.program})` : field.label, group: record === "application" ? "Application" : "Opportunity", types: typesForField(field.type) }));
};

const LEVELS: Array<[EligibilityFacts["educationLevel"], RegExp]> = [
  ["DOCTORATE", /^(doctorate|doctoral.*|ph\.?d.*)$/], ["MASTERS", /^(masters?|postgraduate|post graduate|post graduation|pg)( degree)?$/],
  ["BACHELORS", /^(bachelors?|graduate|graduation|undergraduate|ug)( degree)?$/], ["CLASS_12", /^(class |grade |std |standard )?(12|12th|xii)( class| grade)?$|^(higher secondary|intermediate|hsc|puc)$/],
  ["CLASS_10", /^(class |grade |std |standard )?(10|10th|x)( class| grade)?$|^(secondary|ssc|sslc|matric|matriculation)$/],
];
/** The level of education an answer names, or null when it isn't clearly one of them. */
export function educationLevelOf(...words: unknown[]): EligibilityFacts["educationLevel"] {
  for (const word of words) {
    const plain = typeof word === "string" ? word.toLowerCase().replace(/[’']/g, "").replace(/[_-]+/g, " ").trim() : "";
    const found = plain ? LEVELS.find(([, pattern]) => pattern.test(plain)) : undefined;
    if (found) return found[0];
  }
  return null;
}

const FACTS = ["application.educationLevel", "application.percentage", "application.entranceExams"];
export type RecordAnswers = { custom: Record<string, unknown>; facts: Partial<EligibilityFacts> };
/** By target: what the answers say. An answer that can't be used is left out; one that was emptied is null. */
export function answersByTarget(packKey: string, form: PortalForm, answers: Answers): Record<string, unknown> {
  const { record } = packOf(packKey), out: Record<string, unknown> = {};
  for (const field of allFields(form)) {
    const target = field.mapTo;
    if (!target || (!target.startsWith(`${record}.custom.`) && !(record === "application" && FACTS.includes(target)))) continue;
    const value = read(field as SimpleField, target, answers[field.key]);
    // Two questions for one field (each asked of some people): the one that was answered counts.
    if (value !== undefined && (value !== null || !(target in out))) out[target] = value;
  }
  return out;
}
function read(field: SimpleField, target: string, value: unknown): unknown {
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) return null;
  const label = (one: unknown) => field.options?.find((option) => option.value === one)?.label;
  if (target === "application.educationLevel") return educationLevelOf(value, label(value)) ?? undefined;
  if (target === "application.percentage") return typeof value === "number" && value >= 0 && value <= 100 ? value : undefined;
  if (target === "application.entranceExams") {
    const names = (Array.isArray(value) ? value.map((one) => label(one) ?? String(one)) : typeof value === "string" ? (label(value) ? [label(value)!] : value.split(/[,;\n]/)) : []).map((name) => name.trim().slice(0, 100)).filter(Boolean);
    return names.length ? names.slice(0, 20) : undefined;
  }
  return typeof value === "object" && !Array.isArray(value) ? addressText(value as AddressAnswer) : value;
}
/** The targets with a new answer since the last time as the record's own values. `sent` is what went there before. */
export function newAnswers(now: Record<string, unknown>, sent: Record<string, string>, print: (value: unknown) => string): { values: RecordAnswers; sent: Record<string, string>; any: boolean } {
  const values: RecordAnswers = { custom: {}, facts: {} }, after = { ...sent };
  let any = false;
  for (const target of new Set([...Object.keys(now), ...Object.keys(sent)])) {
    const value = now[target] ?? null, mark = value === null ? null : print(value);
    if (mark === (sent[target] ?? null)) continue;
    any = true;
    if (mark) after[target] = mark; else delete after[target];
    const custom = /^[a-z]+\.custom\.(.+)$/.exec(target)?.[1];
    if (custom) values.custom[custom] = value;
    else if (target === "application.educationLevel") values.facts.educationLevel = value as EligibilityFacts["educationLevel"];
    else if (target === "application.percentage") values.facts.percentage = value as number | null;
    else if (target === "application.entranceExams") Object.assign(values.facts, { entranceExams: (value as string[] | null) ?? [], examInformationProvided: value !== null });
  }
  return { values, sent: after, any };
}
