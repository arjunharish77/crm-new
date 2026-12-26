/** What a list says in place of a linked record's name when this person can't open that record. */
export const CLOSED_LEAD = "A lead you can't open";
export const CLOSED_OPPORTUNITY = "An opportunity you can't open";

/** The words for a row whose linked record is closed to this person, or null when there is none. */
export function closedLink(row: { leadClosed?: boolean; opportunityClosed?: boolean }): string | null {
  return row.opportunityClosed ? CLOSED_OPPORTUNITY : row.leadClosed ? CLOSED_LEAD : null;
}
