import type { AddressAnswer, Answers, PortalField, SimpleField } from "./forms";

// One answer as the CRM shows it: words instead of keys, for staff screens, exports and AI apps.

export type AnswerNames = { programmes: ReadonlyMap<string, string>; intakes: ReadonlyMap<string, string> };
/** An address in the order it is written: the database keeps its parts in an order of its own. */
export const addressText = (value: AddressAnswer) => [value.line1, value.line2, value.city, value.state, value.postcode, value.country].filter(Boolean).join(", ") || null;
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function answerText(field: PortalField | SimpleField, value: unknown, names: AnswerNames): string | null {
  if (value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length)) return null;
  const option = (one: unknown) => ("options" in field ? field.options?.find((entry) => entry.value === one)?.label : undefined) ?? String(one);
  switch (field.type) {
    case "yesno": case "consent": return value ? "Yes" : "No";
    case "date": { const day = new Date(`${String(value).slice(0, 10)}T00:00:00Z`); return Number.isNaN(day.getTime()) ? String(value) : DAY.format(day); }
    case "select": case "radio": return option(value);
    case "multiselect": return Array.isArray(value) ? value.map(option).join(", ") : String(value);
    case "address": return typeof value === "object" ? addressText(value as AddressAnswer) : String(value);
    case "programme": return names.programmes.get(String(value)) ?? "A programme that isn't there any more";
    case "intake": return names.intakes.get(String(value)) ?? "An intake that isn't there any more";
    case "repeat": return Array.isArray(value) ? (value as Answers[]).map((item) => ("fields" in field ? field.fields : []).map((part) => answerText(part, item[part.key], names)).filter(Boolean).join(", ")).filter(Boolean).join("\n") || null : null;
    default: return typeof value === "object" ? null : String(value);
  }
}
/** The programme and intake ids in a set of answers, to look their names up once. */
export const idsIn = (fields: PortalField[], answers: Answers) => ({
  programmes: fields.filter((field) => field.type === "programme").map((field) => answers[field.key]).filter((id): id is string => typeof id === "string"),
  intakes: fields.filter((field) => field.type === "intake").map((field) => answers[field.key]).filter((id): id is string => typeof id === "string"),
});
