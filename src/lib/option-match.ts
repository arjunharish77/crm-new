// Dropdown and multi-select custom fields (16 Dec 2026): a saved value must match one of the field's
// options to show in a form. Values that came from an import or the API are often spelled a little
// differently ("mba", " M.Com " for "MBA", "M.Com"), so they're matched ignoring capitals and extra
// spaces -- never symbols ("C++" is not "C"), and only when exactly one option fits (review, 21 Dec
// 2026). A value that matches no option is still shown (never blanked or lost on save).

export type FieldOption = string | { value?: unknown; label?: unknown };

export function optionValueOf(option: FieldOption): string {
  return typeof option === "string" ? option : String(option?.value ?? option?.label ?? "");
}

export function optionLabelOf(option: FieldOption): string {
  return typeof option === "string" ? option : String(option?.label ?? option?.value ?? "");
}

function loose(text: unknown) {
  return String(text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** The option value a saved value stands for: exact first, then ignoring capitals and extra spaces (one option only); null when none. */
export function matchOptionValue(options: FieldOption[] | null | undefined, value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const list = Array.isArray(options) ? options : [];
  const text = String(value);
  const exact = list.find((option) => optionValueOf(option) === text);
  if (exact !== undefined) return optionValueOf(exact);
  const key = loose(text);
  if (!key) return null;
  const close = list.filter((option) => loose(optionValueOf(option)) === key || loose(optionLabelOf(option)) === key);
  return close.length === 1 ? optionValueOf(close[0]) : null;
}

/** Multi-select values matched to their options, each once (unmatched values kept as given). */
export function matchOptionValues(options: FieldOption[] | null | undefined, values: unknown[]): string[] {
  return [...new Set(values.map((value) => matchOptionValue(options, value) ?? String(value)))];
}

// ---- Dropdowns that add new values by themselves (owner, 1 Jan 2027) ------------------------------------------------

/** More than this and nothing is added by itself any more; the admins are told once. */
export const MOST_OPTIONS = 500;
/** A longer text is a remark, not a choice: it is saved with the record and not added. */
export const MOST_OPTION_LENGTH = 200;
const CHOICE_TYPES = new Set(["DROPDOWN", "SELECT", "MULTI_SELECT", "MULTISELECT"]);
export const isChoiceType = (type: unknown) => CHOICE_TYPES.has(String(type ?? "").toUpperCase());

/** Whether this field takes new values by itself: a dropdown or multi-select with the switch on. */
export const addsNewValues = (field: { type: unknown; addNewValues?: unknown }) => field.addNewValues === true && isChoiceType(field.type);

/** A value as it goes into the list: one line, no spaces around it. */
export const cleanOption = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ");

/** Whether the list has this value, whatever the capitals and spaces (also when two options fit it). */
export function isListed(options: FieldOption[] | null | undefined, value: unknown): boolean {
  const key = loose(value);
  return (Array.isArray(options) ? options : []).some((option) => loose(optionValueOf(option)) === key || loose(optionLabelOf(option)) === key);
}
