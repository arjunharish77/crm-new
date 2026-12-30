// A person's named filters on the Leads, Opportunities, Activities and Lists pages. They are kept
// in the CRM with the person's preferences, so they are there on every device (owner decision,
// 23 Dec 2026). Views are something else: shared sets of tabs.
// Pure, so the filter window (hooks/use-saved-filters.ts) and the server share it.

export const SAVED_FILTER_LISTS = ["leads", "opportunities", "activities", "lists", "applications"] as const;
export type SavedFilterList = (typeof SAVED_FILTER_LISTS)[number];
export type SavedFilterCondition = { id: string; field: string; operator: string; value: unknown };
export type SavedFilterGroup = { id: string; logic: "AND" | "OR"; conditions: SavedFilterCondition[] };
export type SavedFilter = { name: string; groups: SavedFilterGroup[] };

export const MAX_SAVED_FILTERS = 100;
export const MAX_FILTER_NAME = 80;
const MAX_GROUPS = 20;
const MAX_CONDITIONS = 50;
const MAX_VALUES = 500;
const MAX_TEXT = 500;

export const isSavedFilterList = (value: unknown): value is SavedFilterList => SAVED_FILTER_LISTS.includes(value as SavedFilterList);
export const cleanFilterName = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_FILTER_NAME).trim() : "");

const text = (value: unknown) => (typeof value === "string" ? value.slice(0, MAX_TEXT) : "");
function cleanValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, MAX_VALUES).map(cleanValue).filter((item) => item !== null && !Array.isArray(item));
  if (typeof value === "string") return text(value);
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  return null;
}

/** The filter with only what a filter is made of, or null when nothing usable is left. */
export function cleanSavedFilter(value: unknown): SavedFilter | null {
  const input = value as { name?: unknown; groups?: unknown } | null;
  const name = cleanFilterName(input?.name);
  if (!name || !Array.isArray(input?.groups)) return null;
  const groups = input.groups.slice(0, MAX_GROUPS).map((group: any, g: number): SavedFilterGroup => ({
    id: text(group?.id) || `g${g + 1}`,
    logic: group?.logic === "OR" ? "OR" : "AND",
    conditions: (Array.isArray(group?.conditions) ? group.conditions : []).slice(0, MAX_CONDITIONS)
      .filter((condition: any) => text(condition?.field))
      .map((condition: any, c: number) => ({ id: text(condition.id) || `c${c + 1}`, field: text(condition.field), operator: text(condition.operator) || "equals", value: cleanValue(condition.value) })),
  })).filter((group) => group.conditions.length > 0);
  return groups.length ? { name, groups } : null;
}

export const cleanSavedFilters = (value: unknown): SavedFilter[] => {
  const seen = new Set<string>();
  return (Array.isArray(value) ? value : []).map(cleanSavedFilter).filter((filter): filter is SavedFilter => {
    if (!filter || seen.has(filter.name)) return false;
    seen.add(filter.name);
    return true;
  });
};

// What the filter does, without the ids the window gives its rows.
const meaning = (filter: SavedFilter) => JSON.stringify(filter.groups.map((group) => [group.logic, group.conditions.map(({ field, operator, value }) => [field, operator, value])]));

/** Saving under a name that is taken replaces that filter, where it stood. */
export function withSavedFilter(filters: SavedFilter[], filter: SavedFilter): SavedFilter[] {
  return filters.some((item) => item.name === filter.name) ? filters.map((item) => (item.name === filter.name ? filter : item)) : [...filters, filter];
}

/**
 * Filters one browser kept before, added to those in the CRM. The same filter isn't added twice, and
 * a different one with the same name gets a number, so nothing is overwritten.
 */
export function withImportedFilters(filters: SavedFilter[], imported: SavedFilter[]): SavedFilter[] {
  const result = [...filters];
  for (const filter of imported) {
    const base = filter.name;
    let name = base;
    for (let n = 2; result.some((item) => item.name === name && meaning(item) !== meaning(filter)); n += 1) name = `${base.slice(0, MAX_FILTER_NAME - 5)} (${n})`;
    if (!result.some((item) => item.name === name)) result.push({ ...filter, name });
  }
  return result;
}
