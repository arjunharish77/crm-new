-- Communications P1, review fixes M-1 and M-8 (docs/communications-p1/reports/P1-CRM-REVIEW.md):
-- read indexes on public."CommunicationEventProjection" for the queries the P1 jobs run on a timer.
-- Additive only: no table, column, grant or policy changes.
--
-- 1. projectProviderEvents (src/lib/server/comm-projection.ts), every 5 s:
--    a. the high-water mark for new inbox rows reads the most recently created projection row
--       (order by "createdAt" desc limit 1) instead of anti-joining the whole inbox;
--    b. due retries come from two partial ranges: PENDING rows with no lease, and PENDING / FAILED /
--       QUARANTINED rows whose lease is due. 0171's CommunicationEventProjection_work_idx leaves
--       QUARANTINED out, so retrying unmatched events were found by a sequential scan.
-- 2. reconcileCommAttempts (src/lib/server/comm-intent-jobs.ts), every 60 s: the UNKNOWN_ACCEPTANCE
--    ageing step counts only VERIFIED evidence, i.e. a projection row PROJECTED / IGNORED_SIMULATOR
--    onto the intent (matchedScope 'PLATFORM', matchedId = the intent id).
--
-- The table is new in P1 (0171) and empty until the dark deploy, so a plain CREATE INDEX inside the
-- runner's transaction is short. Timeouts as 0165-0177.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create index if not exists "CommunicationEventProjection_created_idx"
  on public."CommunicationEventProjection" ("createdAt");

create index if not exists "CommunicationEventProjection_new_idx"
  on public."CommunicationEventProjection" ("inboxId")
  where status = 'PENDING' and "leaseExpiresAt" is null;

create index if not exists "CommunicationEventProjection_due_idx"
  on public."CommunicationEventProjection" ("leaseExpiresAt", "inboxId")
  where status in ('PENDING', 'FAILED', 'QUARANTINED') and "leaseExpiresAt" is not null;

create index if not exists "CommunicationEventProjection_matched_idx"
  on public."CommunicationEventProjection" ("matchedId")
  where "matchedScope" = 'PLATFORM' and status in ('PROJECTED', 'IGNORED_SIMULATOR');
