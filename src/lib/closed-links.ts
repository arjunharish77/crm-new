/** What a list says in place of a linked record's name when this person can't open that record. */
export const CLOSED_LEAD = "A lead you can't open";
export const CLOSED_OPPORTUNITY = "An opportunity you can't open";
export const CLOSED_TASK = "A task you can't open";

/**
 * The words for a row whose linked record is closed to this person, or null when there is none. The student's name
 * where the server gave it: they have an opportunity of that lead (27 Dec 2026).
 */
export function closedLink(row: { leadClosed?: boolean; opportunityClosed?: boolean; leadName?: string | null }): string | null {
  return row.leadClosed && row.leadName ? row.leadName : row.opportunityClosed ? CLOSED_OPPORTUNITY : row.leadClosed ? CLOSED_LEAD : null;
}
