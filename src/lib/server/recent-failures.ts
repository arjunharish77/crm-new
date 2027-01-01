// What really happened to a workspace's calls, messages and webhooks in the last 24 hours. The module health badges
// (with their daily notice to admins) and the page Connection health judge a connection by it, not only by "is it
// set up": a wrong key looks set up while every call fails.

/** Failures count from this many, and from this share, in the last 24 hours. */
export const FAILURE_MIN_COUNT = 3;
export const FAILURE_MIN_RATE = 0.2;
export const FAILURE_WINDOW = `interval '24 hours'`;
/** Fixed again: the last calls all started, whatever happened before them. */
const RECOVERED_AFTER = 3;

/** `unclear`: how many of the failed are messages whose provider never said whether it took them (SVC-01). */
export type RecentFailures = { failed: number; total: number; refused: number; unclear: number };
/** What happened to the messages, in words. */
export const failedWords = ({ unclear }: RecentFailures) => (unclear ? "failed or got no answer" : "failed");

/** The row of a failure query, when it is bad enough to tell somebody; null otherwise. */
export function recentFailures(row: Record<string, unknown> | null | undefined): RecentFailures | null {
  const failed = Number(row?.failed ?? 0);
  const total = failed + Number(row?.succeeded ?? 0);
  if (failed < FAILURE_MIN_COUNT || failed / total < FAILURE_MIN_RATE) return null;
  return { failed, total, refused: Number(row?.refused ?? 0), unclear: Number(row?.unclear ?? 0) };
}

/**
 * Calls the CRM asked the phone system to start ($1 = tenant id). Failed: the phone system could not be reached or
 * answered with an error. A dialler that answered normally but didn't place the call (an agent who isn't signed in)
 * is working. "refused": it did not accept the key. Calls from the settings' Test tab are left out.
 */
export const CALL_FAILURES_SQL = `
  select count(*) filter (where bad)::int as failed, count(*) filter (where not bad)::int as succeeded, count(*) filter (where bad and refused)::int as refused
  from (
    select x.*, bool_or(bad) filter (where newest <= ${RECOVERED_AFTER}) over () as "stillBad"
    from (
      select row_number() over (order by "startedAt" desc) as newest,
             coalesce(metadata ->> 'outcomeReason', '') in ('PLIVO_REQUEST_FAILED', 'PROVIDER_REQUEST_FAILED')
               and coalesce(metadata ->> 'httpStatus', '') not like '2__' as bad,
             coalesce(metadata ->> 'httpStatus', substring(metadata ->> 'error' from ':([0-9]{3})$'), '') in ('401', '403') as refused
      from "TelephonyCallLog"
      where "tenantId" = $1 and direction = 'OUTBOUND' and status not in ('blocked', 'not-attempted') and "startedAt" > now() - ${FAILURE_WINDOW}
        and metadata ->> 'source' = 'click-to-call' and metadata ->> 'test' is distinct from 'true'
    ) x
  ) y
  where "stillBad"`;

export function callFailuresMessage({ failed, total, refused }: RecentFailures) {
  const start = `${failed} of ${total} calls could not be started in the last 24 hours.`;
  return refused ? `${start} The phone system did not accept the CRM's key: check it in the phone system's settings.` : start;
}
