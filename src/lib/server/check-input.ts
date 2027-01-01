import type { z } from "zod";
import { plainLabel } from "@/lib/report-format";
import { UserError } from "@/lib/user-error";

// What somebody sent, against a zod schema: the cleaned value, or a UserError with a plain sentence for each field.
// A sentence written in the schema itself wins. Used by route(); also fine in an import, an AI tool or the v1 API.

export type FieldLabels = Record<string, string>;
type Issue = z.core.$ZodRawIssue & { path?: PropertyKey[] };

const A: Record<string, string> = { string: "text", number: "a number", int: "a whole number", bigint: "a number", boolean: "yes or no", array: "a list", object: "a group of fields", record: "a group of fields", date: "a date" };
const FORMATS: Record<string, string> = { email: "a valid email address", url: "a full web address", date: "a date, like 2027-01-31", datetime: "a date and time", time: "a time", uuid: "a valid id", guid: "a valid id", json_string: "valid JSON" };

function labelOf(path: readonly PropertyKey[], labels: FieldLabels): string {
  const names = path.filter((part): part is string => typeof part === "string"), last = names.at(-1);
  return labels[path.map(String).join(".")] ?? labels[names.join(".")] ?? (last === undefined ? "This" : labels[last] ?? plainLabel(last));
}
const many = (count: unknown, one: string, more: string) => `${count} ${Number(count) === 1 ? one : more}`;

function sentenceOf(issue: Issue, labels: FieldLabels): string {
  const label = labelOf(issue.path ?? [], labels), at = issue as any;
  const missing = issue.input === undefined || issue.input === null || (typeof issue.input === "string" && !issue.input.trim());
  if (issue.code === "unrecognized_keys") return at.keys.slice(0, 3).map((key: string) => `"${key.slice(0, 60)}" isn't a field here.`).join(" ");
  if (issue.code === "custom") return `Check ${label}.`;
  if (missing) return `${label} is missing.`;
  switch (issue.code) {
    case "invalid_type": return `${label} must be ${A[at.expected] ?? "something else"}.`;
    case "invalid_value": return at.values.length <= 8 ? `${label} must be one of: ${at.values.join(", ")}.` : `${label} isn't one of the choices.`;
    case "invalid_format": return FORMATS[at.format] ? `${label} isn't ${FORMATS[at.format]}.` : `${label} isn't written the right way.`;
    case "too_big":
      if (at.origin === "string") return `${label} can have at most ${many(at.maximum, "character", "characters")}.`;
      if (at.origin === "array" || at.origin === "set") return `${label} can have at most ${many(at.maximum, "entry", "entries")}.`;
      if (at.origin === "date") return `${label} is too late.`;
      return at.inclusive === false ? `${label} must be less than ${at.maximum}.` : `${label} can be at most ${at.maximum}.`;
    case "too_small":
      if (at.origin === "string") return `${label} needs at least ${many(at.minimum, "character", "characters")}.`;
      if (at.origin === "array" || at.origin === "set") return `${label} needs at least ${many(at.minimum, "entry", "entries")}.`;
      if (at.origin === "date") return `${label} is too early.`;
      return at.inclusive === false ? `${label} must be more than ${at.minimum}.` : `${label} must be at least ${at.minimum}.`;
    case "not_multiple_of": return `${label} must be a multiple of ${at.divisor}.`;
    default: return `Check ${label}.`;
  }
}

/** `labels`: the names on the screen, by field ("email") or by path ("lead.email"); without one, "firstName" is "First name". */
export function checkInput<S extends z.ZodType>(schema: S, value: unknown, labels: FieldLabels = {}): z.output<S> {
  const found = schema.safeParse(value, { error: (issue) => sentenceOf(issue as Issue, labels) });
  if (found.success) return found.data;
  const fields: Record<string, string> = {};
  for (const issue of found.error.issues) {
    const path = issue.code === "unrecognized_keys" ? [...issue.path, issue.keys[0] ?? ""] : issue.path;
    fields[path.map(String).join(".")] ??= issue.message;
  }
  if (value === undefined || value === null) throw new UserError("INVALID_INPUT", "Nothing was sent. Try again.");
  const sentences = [...new Set(Object.values(fields))];
  throw new UserError("INVALID_INPUT", sentences.slice(0, 3).join(" ") + (sentences.length > 3 ? " And more." : ""), 400, fields);
}
