/**
 * What "after" a day means in a condition (owner, 27 Dec 2026: left as it is, with a note). A moment
 * (Created, Completed, Due) is after the day has begun, so that day counts; a date without a time
 * (Expected close date, a Date field) is after it from the next day. The rule itself is
 * isBeforeOrAfter in lib/server/date-format.ts. Null when there is nothing to say.
 */
export function afterDayNote(condition: { field?: string | null; operator?: string | null; value?: unknown }, fieldType?: string | null): string | null {
  const type = String(fieldType ?? "").toUpperCase();
  if (condition.operator !== "after" || (type !== "DATE" && type !== "DATETIME")) return null;
  if (/\d:\d{2}/.test(String(condition.value ?? ""))) return null; // compared with a time of day
  const field = String(condition.field ?? "");
  const own = field.includes("customFields.");
  return type === "DATETIME" || (!own && field.endsWith("At")) ? "That day itself is included." : "Starts the day after.";
}
