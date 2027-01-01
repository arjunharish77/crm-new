// How long a workspace's audit log is kept (owner, 1 Jan 2027: 400 days, never under 365). Migration 0236 holds the
// same two numbers in the database. Empty (off) is allowed: nothing is deleted. No server imports: screens use this.
export const AUDIT_LOG_DEFAULT_DAYS = 400;
export const AUDIT_LOG_MIN_DAYS = 365;
export const AUDIT_LOG_TOO_SHORT = `Keep the audit log for at least ${AUDIT_LOG_MIN_DAYS} days.`;

/** The line on the workspace's audit log page. Null: no policy, or its clean-up is off. */
export const auditLogKeptText = (days: number | null) => (days ? `Kept for ${days.toLocaleString("en-IN")} days.` : "Kept with no end date.");
