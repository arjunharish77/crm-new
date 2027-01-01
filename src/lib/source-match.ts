// A lead's source is typed text, so "Website", "website " and "WEBSITE" are one source (owner, 1 Jan 2027). Whatever
// compares, lists or counts sources goes through here; what is stored stays as it was typed.

/** What makes two spellings one source. The same as lower(btrim(source)) in the database, which strips spaces only. */
export const sourceKey = (value: unknown) => String(value ?? "").replace(/^ +| +$/g, "").toLowerCase();

/** The same in a query. `column` comes from the code, never from a person. */
export const sourceKeySql = (column: string) => `lower(btrim(${column}))`;

/** The same for a list of names sent along with a query, e.g. "= any(...)". `param` is its placeholder ("$3"). */
export const sourceKeysSql = (param: string) => `array(select lower(btrim(v)) from unnest(${param}::text[]) v)`;

export const sameSource = (a: unknown, b: unknown) => sourceKey(a) === sourceKey(b);

/** Whether a condition is about a lead's source, by the name its field has in rules, views and filters. */
export const isSourceField = (field: unknown) => typeof field === "string" && /^(lead\.)?source$/i.test(field);

/** The two sides of a condition, made alike when it is about a source. Every other field is left as it is. */
export function looseSource(field: unknown, actual: unknown, expected: unknown): [unknown, unknown] {
  if (!isSourceField(field)) return [actual, expected];
  return [sourceKey(actual), Array.isArray(expected) ? expected.map(sourceKey) : sourceKey(expected)];
}

/** For a report: the one name each source is shown under, its most used spelling here. Null for an empty source. `times`: how often each value counts. */
export function oneSpelling(values: Iterable<unknown>, times?: number[]): (value: unknown) => string | null {
  const counts = new Map<string, Map<string, number>>();
  const trimmed = (value: unknown) => String(value ?? "").replace(/^ +| +$/g, "");
  let index = 0;
  for (const value of values) {
    const count = times?.[index++] ?? 1;
    const spelling = trimmed(value), key = spelling.toLowerCase();
    if (!key) continue;
    const spellings = counts.get(key) ?? new Map<string, number>();
    counts.set(key, spellings.set(spelling, (spellings.get(spelling) ?? 0) + count));
  }
  const names = new Map([...counts].map(([key, spellings]) => [key, [...spellings].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]]));
  return (value) => trimmed(value) ? names.get(sourceKey(value)) ?? trimmed(value) : null;
}
