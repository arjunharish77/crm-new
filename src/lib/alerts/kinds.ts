// What somebody can be alerted of on a phone or in a browser when the CRM isn't open (docs/crm/FIRST_CONTACT_PLAN.md,
// decision 10). Client-safe.
export const ALERT_KINDS = ["FIRST_CALL", "BOOKING", "OTHER"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const ALERT_KIND_LABELS: Record<AlertKind, string> = { FIRST_CALL: "New leads to call", BOOKING: "Bookings", OTHER: "My other CRM notifications" };
/** What is ticked at the start. */
export const FIRST_ALERT_KINDS: AlertKind[] = ["FIRST_CALL", "BOOKING"];
export const MOST_ALERT_DEVICES = 10;
