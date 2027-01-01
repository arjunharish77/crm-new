import { ruleFieldsFromRows, type NewOption } from "@/lib/field-rules";
import { addsNewValues, cleanOption, isListed, matchOptionValue, MOST_OPTION_LENGTH, MOST_OPTIONS, optionValueOf, type FieldOption } from "@/lib/option-match";

// What becomes of values from outside that a dropdown with "Add new values by themselves" didn't have: worked out the
// same way for the save (lib/server/new-options.ts) and for the import's preview. No server code here.

/** Option -> the values of the other dropdown it is offered under. */
export type OptionTies = Record<string, string[]>;
type Lists = { options: unknown; /** Only of a dropdown that depends on another. */ ties?: OptionTies | null; parentOptions?: unknown };

/** The list with the new values in it. `tied`: options that were there and are now offered under one more value. */
export function mergeNewOptions(lists: Lists, items: NewOption[]): { options: FieldOption[]; ties: OptionTies; added: string[]; tied: string[]; noRoom: boolean } {
  const options: FieldOption[] = Array.isArray(lists.options) ? [...lists.options] : [], ties: OptionTies = { ...(lists.ties ?? {}) }, added: string[] = [], tied: string[] = [];
  let noRoom = false;
  for (const item of items) {
    const under = lists.ties ? matchOptionValue(lists.parentOptions as FieldOption[], item.parentValue) : null;
    // It is saved with the record, but nobody could be told when to offer it.
    if (lists.ties && under === null) continue;
    const value = cleanOption(item.value);
    let option = matchOptionValue(options, value);
    const isNew = option === null && !isListed(options, value);
    if (isNew) {
      if (!value || value.length > MOST_OPTION_LENGTH) continue;
      if (options.length >= MOST_OPTIONS) { noRoom = true; continue; }
      options.push(value); added.push(value); option = value;
    }
    // One that was there without a tie is offered always already.
    if (under !== null && option !== null && (isNew || ties[option]?.length) && !ties[option]?.includes(under)) {
      ties[option] = [...(ties[option] ?? []), under];
      if (!isNew && !added.includes(option)) tied.push(option);
    }
  }
  return { options, ties, added, tied, noRoom };
}

/** An admin's save of a list: options that came in after the page was opened (not in `known`) stay, at the end. */
export function keepArrivedOptions(stored: unknown, known: unknown, wanted: FieldOption[]): { options: FieldOption[]; arrived: FieldOption[] } {
  if (!Array.isArray(stored) || !Array.isArray(known)) return { options: wanted, arrived: [] };
  const arrived = (stored as FieldOption[]).filter((option) => !isListed(known, optionValueOf(option)) && !isListed(wanted, optionValueOf(option)));
  return { options: [...wanted, ...arrived], arrived };
}

/** Each field after the one it depends on: a new branch under a new course, the course first. */
export function parentsFirst(ids: string[], parentOf: (id: string) => string | null | undefined): string[] {
  const depth = (id: string) => { let steps = 0; for (let at = parentOf(id); at && steps < 10; at = parentOf(at)) steps += 1; return steps; };
  return [...ids].sort((a, b) => depth(a) - depth(b));
}

const MOST_NAMED = 10;
/** For the import's preview: the options each field would get. `full`: some don't fit any more. */
export type PlannedOptions = { field: string; values: string[]; count: number; full: boolean };

export function plannedOptions(definitions: Array<{ id: string; key: string; label: string; type: string; options: unknown; addNewValues?: boolean }>, items: NewOption[]): PlannedOptions[] {
  const fields = ruleFieldsFromRows(definitions).filter((field) => addsNewValues(field) && items.some((item) => item.fieldId === field.id));
  const lists = new Map<string, unknown>(definitions.map((definition) => [definition.id, definition.options])), plan: PlannedOptions[] = [];
  const all = new Map(ruleFieldsFromRows(definitions).map((field) => [field.id, field]));
  for (const id of parentsFirst(fields.map((field) => field.id), (at) => all.get(at)?.dependsOn?.parentId)) {
    const field = all.get(id)!;
    const made = mergeNewOptions({ options: field.options, ties: field.dependsOn?.optionParents, parentOptions: field.dependsOn ? lists.get(field.dependsOn.parentId) : null }, items.filter((item) => item.fieldId === field.id));
    lists.set(field.id, made.options);
    if (made.added.length || made.noRoom) plan.push({ field: field.label, values: made.added.slice(0, MOST_NAMED), count: made.added.length, full: made.noRoom });
  }
  return plan;
}
