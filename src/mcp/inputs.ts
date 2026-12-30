import { z } from "zod";

// Inputs and shapes the record tools share.

const ID = "[A-Za-z0-9_-]{1,64}";

/** A record's id, as search gives it ("lead:…") or as a list does. */
export function recordId(type: string, what = `The ${type}'s id`) {
  return z.string().regex(new RegExp(`^(?:${type}:)?${ID}$`)).transform((value) => value.slice(value.indexOf(":") + 1)).describe(what);
}

export const plainId = (what: string) => z.string().regex(new RegExp(`^${ID}$`)).describe(what);

/** Does this input mean the caller themselves: "me" where a person goes, "@me" or "@myteam" in a filter? */
export function meansCaller(input: z.ZodObject, values: Record<string, unknown>) {
  const isPerson = (schema: unknown): boolean => schema === personId || (schema instanceof z.ZodOptional && isPerson(schema.unwrap()));
  if (Object.entries(input.shape).some(([name, schema]) => values[name] === "me" && isPerson(schema))) return true;
  const filters = Array.isArray(values.filters) ? values.filters as Array<{ value?: unknown }> : [];
  return filters.some(({ value }) => (Array.isArray(value) ? value : [value]).some((item) => item === "@me" || item === "@myteam"));
}

/** "me" or a user's id. */
export const personId = z.string().regex(new RegExp(`^${ID}$`)).describe('"me", or a user\'s id from list_users');

export const DATE_HELP = "a date (2026-12-26), or @today, @yesterday, @this_week, @last_7_days, @last_30_days, @this_month, @last_month, @this_year";

const OPERATORS = [
  "equals", "not_equals", "in", "not_in", "contains", "not_contains", "starts_with", "ends_with", "is_empty", "is_not_empty",
  "before", "after", "between", "in_last_days", "not_in_last_days", "greater_than", "less_than", "greater_than_or_equal", "less_than_or_equal", "includes_any", "includes_all",
] as const;

const scalar = z.union([z.string().max(200), z.number(), z.boolean()]);
export const filtersInput = {
  filters: z.array(z.strictObject({
    field: z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/),
    operator: z.enum(OPERATORS).default("equals"),
    value: z.union([scalar, z.array(scalar).max(100)]).optional().describe(`Leave out for is_empty and is_not_empty. Dates: ${DATE_HELP}. in_last_days and not_in_last_days take a number of days; not_in_last_days also finds records with no date. People: "@me", "@myteam" or a user's id.`),
  })).max(20).optional().describe("Conditions on the record's fields; describe_fields lists them"),
  match: z.enum(["all", "any"]).default("all").describe("Whether every condition must be true, or any of them"),
};

export const customFieldsInput = z.record(z.string().max(120), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null(), z.array(z.string().max(500)).max(100)]))
  .refine((value) => Object.keys(value).length <= 50).optional().describe("Custom fields by their key from describe_fields. null empties one.");

export const pageInput = {
  page: z.int().min(1).max(10_000).default(1),
  limit: z.int().min(1).max(50).default(20).describe("Records per page, up to 50"),
};

export const sortInput = <const Fields extends readonly [string, ...string[]]>(fields: Fields) => ({
  sort: z.enum(fields).optional(),
  direction: z.enum(["asc", "desc"]).default("desc"),
});

type Condition = { field: string; operator?: string; value?: unknown };

/** The tool's conditions as the CRM's own filter groups. `always` holds whatever `match` says. */
export function filterGroups(input: { filters?: Condition[]; match?: "all" | "any" }, always: Array<Condition | null | undefined | false> = []) {
  const fixed = always.filter((entry): entry is Condition => !!entry);
  return [
    ...(fixed.length ? [{ logic: "AND" as const, conditions: fixed }] : []),
    ...(input.filters?.length ? [{ logic: input.match === "any" ? "OR" as const : "AND" as const, conditions: input.filters }] : []),
  ] as any[];
}

export const ownerIs = (value: string | undefined) => (value ? { field: "ownerId", operator: "equals", value: value === "me" ? "@me" : value } : null);

/** Without empty values: shorter answers, and nothing that only says "there is no value". */
export function compact<T extends Record<string, unknown>>(record: T): Partial<T> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && !value.length)
    && !(typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !Object.keys(value as object).length))) as Partial<T>;
}

/**
 * Long text, shortened. The last word goes, and any digits and signs before it: half a phone number or address would
 * no longer be recognised as one by the step that hides them.
 */
export const shorten = (text: string, length: number) => (text.length > length ? text.slice(0, length).replace(/\S{1,200}$/, "").replace(/[^\p{L}]{1,200}$/u, "") : text);
export const cut = (text: unknown, length: number) => (typeof text === "string" && text ? (text.length > length ? `${shorten(text, length)}… (cut)` : text) : null);

export const pageOf = (meta: { total: number; page: number; last_page: number }) => ({ total: meta.total, page: meta.page, pages: meta.last_page });
