// P2 domain setup (p2-1 §7.3 and task 1.6; E5): when the next SES check runs. Scheduled in SQL
// ("CommunicationProvisioningJob".nextRunAt / "CommunicationDomain".nextCheckAt), never in timers,
// so it survives restarts. Pure; every function takes `now`.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Checks after the records are shown: 2, 5, 10, 15 and 30 minutes, then hourly. */
export const CHECK_OFFSETS_MINUTES = [2, 5, 10, 15, 30] as const;
/** SES keeps checking a new identity for a limited time (documented as 72 hours; verify before production). */
export const VERIFICATION_WINDOW_MS = 72 * HOUR;
export const VERIFIED_DRIFT_INTERVAL_MS = 24 * HOUR;
export const DRIFTED_CHECK_INTERVAL_MS = HOUR;
export const MANUAL_CHECK_MIN_INTERVAL_MS = MINUTE;
export const MANUAL_CHECKS_PER_TENANT_PER_HOUR = 20;

/**
 * The next verification check for a domain that is waiting for DNS. `checksDone` counts the checks
 * already made since verification started. Null: the SES window is over (VERIFICATION_TIMED_OUT).
 */
export function nextVerificationCheck(input: { checksDone: number; verificationStartedAt: Date; now: Date }): Date | null {
  const start = input.verificationStartedAt.getTime();
  const deadline = start + VERIFICATION_WINDOW_MS;
  const now = input.now.getTime();
  if (now >= deadline) return null;
  let at: number;
  if (input.checksDone < CHECK_OFFSETS_MINUTES.length) {
    at = start + CHECK_OFFSETS_MINUTES[input.checksDone] * MINUTE;
  } else {
    const hourly = input.checksDone - CHECK_OFFSETS_MINUTES.length + 1;
    at = start + CHECK_OFFSETS_MINUTES[CHECK_OFFSETS_MINUTES.length - 1] * MINUTE + hourly * HOUR;
  }
  // A late check never schedules the next one in the past; a check never goes past the window.
  at = Math.max(at, now + MINUTE);
  if (at > deadline) at = deadline;
  return new Date(at);
}

export function verificationTimedOut(verificationStartedAt: Date | null, now: Date) {
  return !!verificationStartedAt && now.getTime() >= verificationStartedAt.getTime() + VERIFICATION_WINDOW_MS;
}

export type ManualCheckDecision = { allowed: true } | { allowed: false; code: "CHECK_TOO_SOON" | "CHECK_LIMIT_REACHED"; retryAfterSeconds: number };

/** "Check now": at most once a minute per domain and 20 an hour per workspace. */
export function decideManualCheck(input: { lastManualCheckAt: Date | null; tenantChecksLastHour: number; oldestTenantCheckInHour?: Date | null; now: Date }): ManualCheckDecision {
  const now = input.now.getTime();
  if (input.lastManualCheckAt) {
    const wait = input.lastManualCheckAt.getTime() + MANUAL_CHECK_MIN_INTERVAL_MS - now;
    if (wait > 0) return { allowed: false, code: "CHECK_TOO_SOON", retryAfterSeconds: Math.ceil(wait / 1000) };
  }
  if (input.tenantChecksLastHour >= MANUAL_CHECKS_PER_TENANT_PER_HOUR) {
    const oldest = input.oldestTenantCheckInHour?.getTime() ?? now;
    return { allowed: false, code: "CHECK_LIMIT_REACHED", retryAfterSeconds: Math.max(1, Math.ceil((oldest + HOUR - now) / 1000)) };
  }
  return { allowed: true };
}

/** Retry delay after a TRANSIENT provisioner report: exponential with jitter, 30 s to 30 min. */
export function retryDelayMs(attempt: number, random: () => number = Math.random, hintSeconds?: number): number {
  const base = Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, Math.min(attempt - 1, 10)));
  const jittered = Math.round(base / 2 + random() * (base / 2));
  const hinted = hintSeconds ? hintSeconds * 1000 : 0;
  return Math.min(30 * 60_000, Math.max(jittered, hinted));
}

// ---------------------------------------------------------------- DKIM verification restart
// Owner approval 14 Dec 2026 (G-W6): after VERIFICATION_TIMED_OUT the provisioner may restart SES's
// DKIM verification (PutEmailIdentityDkimAttributes, SigningEnabled=true; nothing is deleted).
//
// Bound: at most ONE restart per domain every 6 hours, counting both a Tenant Admin's request and a
// restart the provisioner performed (append-only "CommunicationDomainCheck" rows carrying
// observed.dkimRestart with outcome REQUESTED or RESTARTED). Why 6 h: every restart opens a new
// 72-hour SES window, so restarting more often finds nothing new; DNS changes usually show within a
// few hours; and it caps the extra SES writes at 4 a day per domain even under repeated clicks.
//
// Scheduled checks after a timeout: every 6 hours (the same bound) until 7 days after the SES window
// ended (verificationStartedAt + 72 h + 7 d), then they stop; "Check again" keeps working afterwards.
// Each scheduled check is read-only unless the DKIM CNAMEs now resolve to SES's values.

export const DKIM_RESTART_MIN_INTERVAL_MS = 6 * HOUR;
export const TIMED_OUT_CHECK_INTERVAL_MS = 6 * HOUR;
export const TIMED_OUT_CHECK_PERIOD_MS = 7 * 24 * HOUR;
/** Job idempotency-key prefix of a Tenant Admin's restart request (see comm-domains.ts). */
export const DKIM_RESTART_JOB_KEY_PREFIX = "dkim-restart:";

/** The next read-only check for a VERIFICATION_TIMED_OUT domain, or null once the 7-day period is over. */
export function nextTimedOutCheck(input: { verificationStartedAt: Date | null; now: Date }): Date | null {
  if (!input.verificationStartedAt) return null;
  const until = input.verificationStartedAt.getTime() + VERIFICATION_WINDOW_MS + TIMED_OUT_CHECK_PERIOD_MS;
  const at = input.now.getTime() + TIMED_OUT_CHECK_INTERVAL_MS;
  return at <= until ? new Date(at) : null;
}

export type DkimRestartDecision =
  | { allowed: true }
  | { allowed: false; code: "DKIM_RESTART_TOO_SOON"; retryAfterSeconds: number; nextAllowedAt: Date };

/** At most one restart per domain per DKIM_RESTART_MIN_INTERVAL_MS (`lastRestartAt`: the latest request or restart). */
export function decideDkimRestart(input: { lastRestartAt: Date | null; now: Date }): DkimRestartDecision {
  if (!input.lastRestartAt) return { allowed: true };
  const nextAllowed = input.lastRestartAt.getTime() + DKIM_RESTART_MIN_INTERVAL_MS;
  const wait = nextAllowed - input.now.getTime();
  if (wait <= 0) return { allowed: true };
  return { allowed: false, code: "DKIM_RESTART_TOO_SOON", retryAfterSeconds: Math.ceil(wait / 1000), nextAllowedAt: new Date(nextAllowed) };
}
