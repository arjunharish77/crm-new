-- Communications P1 (coordinator, from the WP-5 and WP-6 reports): two read indexes on schema comm
-- for queries the P1 jobs run on a timer. Additive only: no table, column, grant or policy changes.
--
-- 1. The limiter's usage rebuild (apps/communications/src/limits/usage-rebuild.ts RECENT_USAGE_SQL)
--    counts attempts per minute for one SES account and region over the last 24 hours. Without this
--    index it scans every attempt ever recorded.
-- 2. The UNKNOWN_ACCEPTANCE ageing step of reconcileCommAttempts (src/lib/server/comm-intent-jobs.ts)
--    looks for any provider event tagged with the intent's id (`tags ->> 'crm_intent' = i.id`).
--    Partial on the tag being present: the equality implies it, so the planner can use the index.
--
-- Both tables are new in P1 (0172) and empty until the dark deploy, so a plain CREATE INDEX inside
-- the runner's transaction is short. Timeouts as 0165-0172.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create index if not exists attempt_provider_started_idx
  on comm.attempt ("providerAccount", "providerRegion", "startedAt");

create index if not exists provider_event_crm_intent_idx
  on comm.provider_event_inbox ((tags ->> 'crm_intent'))
  where (tags ->> 'crm_intent') is not null;
