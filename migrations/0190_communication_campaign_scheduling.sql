-- Communications P3 WP-3E: campaign scheduling (docs/communications-p3/P3_PLAN.md §5 WP-3E, §6.2, §6.3,
-- §7 M3-1 "partial index for the scheduler"; spec §14 "one run per scheduled occurrence with unique
-- idempotency key", "timezone-aware scheduling, missed-run/catchup policy (default do not send stale
-- campaigns)"; owner decision P3-Q8: 30-minute grace, then skip and notify the author; opt-in late send
-- up to 24 h; documented DST rules).
--
-- Additive only, on the WP-3A tables of migration 0186 (no new table, so nothing is added to the
-- append-only hardening lists):
--   "MarketingCampaignRun"   status DUE (materialised by the scheduler, waiting for execution: WP-3F turns
--                            it into PENDING/EXPANDING; nothing in WP-3E sends); "releaseAt" (the earliest
--                            instant execution may start: the end of quiet hours, else the materialisation
--                            time); shape rules for DUE/SKIPPED; indexes for the executor and the calendar;
--                            a guard trigger: a scheduled run (ONE_TIME/RECURRING) is only ever created for
--                            an engine campaign's APPROVED version, and a run's identity (campaign,
--                            version, occurrence, idempotency key, scheduled instant) never changes.
--   "MarketingCampaign"      shape checks on the frozen schedule JSON of engine rows (recurrence frequency,
--                            late-send window at most 24 h); an AFTER trigger that cancels a campaign's DUE
--                            runs when it leaves SCHEDULED/RUNNING for DRAFT or CANCELLED (an approval
--                            dropped or a cancelled campaign never executes an old occurrence).
-- The occurrence materialisation job (src/lib/server/communication-campaign-schedule.ts) inserts runs with
-- ON CONFLICT ("campaignId", "occurrenceKey") DO NOTHING under FOR UPDATE SKIP LOCKED, so two schedulers or
-- a restart can't create two runs for one occurrence (unique keys from 0186).
--
-- Row security: unchanged (0186 tenant_scope on runs; 0021 policy on campaigns). Grants: unchanged (no new
-- table; new columns inherit table privileges). Trigger functions: SECURITY INVOKER, fixed search_path, no
-- PUBLIC execute. Timeouts as 0165-0188. The runner applies this file in one transaction. Works when run
-- by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Runs: the DUE state, releaseAt, shape, indexes.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaignRun" add column if not exists "releaseAt" timestamptz;

alter table public."MarketingCampaignRun" drop constraint if exists "MarketingCampaignRun_status_check";
alter table public."MarketingCampaignRun" add constraint "MarketingCampaignRun_status_check"
  check ("status" in ('DUE', 'PENDING', 'EXPANDING', 'DISPATCHING', 'COMPLETED', 'PARTIAL',
                      'FAILED', 'PAUSED', 'CANCELLED', 'HELD', 'SKIPPED'));

do $$
begin
  -- A DUE run knows its occurrence and when it may start; a SKIPPED run always says why.
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRun_schedule_shape' and conrelid = 'public."MarketingCampaignRun"'::regclass) then
    alter table public."MarketingCampaignRun" add constraint "MarketingCampaignRun_schedule_shape" check (
      ("status" <> 'DUE' or ("scheduledFor" is not null and "releaseAt" is not null and "statusReason" is not null))
      and ("status" <> 'SKIPPED' or "statusReason" is not null)
    );
  end if;
end $$;

-- The executor (WP-3F) picks DUE runs by release time; the calendar reads runs per workspace by time.
create index if not exists "MarketingCampaignRun_due_idx"
  on public."MarketingCampaignRun" ("releaseAt") where "status" = 'DUE';
create index if not exists "MarketingCampaignRun_calendar_idx"
  on public."MarketingCampaignRun" ("tenantId", "scheduledFor") where "scheduledFor" is not null;

create or replace function public.marketing_campaign_run_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  c record;
begin
  if tg_op = 'UPDATE' then
    if new."tenantId" is distinct from old."tenantId" or new."campaignId" is distinct from old."campaignId"
       or new."versionId" is distinct from old."versionId" or new."kind" is distinct from old."kind"
       or new."occurrenceKey" is distinct from old."occurrenceKey" or new."idempotencyKey" is distinct from old."idempotencyKey"
       or new."scheduledFor" is distinct from old."scheduledFor" or new."parentRunId" is distinct from old."parentRunId" then
      raise exception 'CAMPAIGN_RUN_IDENTITY_IMMUTABLE' using errcode = '42501';
    end if;
    return new;
  end if;
  -- INSERT: scheduled occurrences run exactly what was approved, and only on the engine.
  if new."kind" in ('ONE_TIME', 'RECURRING') then
    select mc."engine", mc."approvedVersionId" into c from public."MarketingCampaign" mc
     where mc."tenantId" = new."tenantId" and mc.id = new."campaignId";
    if not found or c."engine" <> 'COMM_V1' then
      raise exception 'CAMPAIGN_RUN_ENGINE_REQUIRED' using errcode = '23514';
    end if;
    if c."approvedVersionId" is null or c."approvedVersionId" <> new."versionId" then
      raise exception 'CAMPAIGN_RUN_VERSION_NOT_APPROVED' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.marketing_campaign_run_guard() from public;

drop trigger if exists marketing_campaign_run_guard on public."MarketingCampaignRun";
create trigger marketing_campaign_run_guard before insert or update on public."MarketingCampaignRun"
  for each row execute function public.marketing_campaign_run_guard();
alter table public."MarketingCampaignRun" enable always trigger marketing_campaign_run_guard;

-- ---------------------------------------------------------------------------------------------
-- 2. Campaigns: frozen schedule JSON shape (engine rows), and DUE runs cancelled with the approval.
-- ---------------------------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_schedule_shape' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_schedule_shape" check (
      "engine" <> 'COMM_V1' or (
        ("recurrence" is null or (
          "recurrence"->>'freq' in ('DAILY', 'WEEKLY', 'MONTHLY')
          and jsonb_typeof("recurrence"->'time') = 'string'
          and jsonb_typeof("recurrence"->'startDate') = 'string'
          and pg_column_size("recurrence") <= 4096
        ))
        and ("recurrence" is null or "scheduledAt" is null)
        and ("missedRunPolicy" is null or (
          jsonb_typeof("missedRunPolicy"->'lateSend') = 'boolean'
          and (case when "missedRunPolicy" ? 'lateSendMaxMinutes'
                    then jsonb_typeof("missedRunPolicy"->'lateSendMaxMinutes') = 'number'
                         and (case when jsonb_typeof("missedRunPolicy"->'lateSendMaxMinutes') = 'number'
                                   then ("missedRunPolicy"->>'lateSendMaxMinutes')::numeric between 1 and 1440
                                   else false end)
                    else true end)
        ))
      ));
  end if;
end $$;

create or replace function public.marketing_campaign_cancel_due_runs() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if new."engine" = 'COMM_V1' and new."status" in ('DRAFT', 'CANCELLED') and old."status" is distinct from new."status" then
    update public."MarketingCampaignRun" r
       set "status" = 'CANCELLED',
           "statusReason" = case when new."status" = 'DRAFT' then 'CAMPAIGN_REOPENED' else 'CAMPAIGN_CANCELLED' end,
           "finishedAt" = now(), "updatedAt" = now()
     where r."tenantId" = new."tenantId" and r."campaignId" = new.id and r."status" = 'DUE';
  end if;
  return null;
end $$;
revoke all on function public.marketing_campaign_cancel_due_runs() from public;

drop trigger if exists marketing_campaign_cancel_due_runs on public."MarketingCampaign";
create trigger marketing_campaign_cancel_due_runs after update of "status" on public."MarketingCampaign"
  for each row execute function public.marketing_campaign_cancel_due_runs();
alter table public."MarketingCampaign" enable always trigger marketing_campaign_cancel_due_runs;

comment on column public."MarketingCampaignRun"."releaseAt" is 'P3 WP-3E: earliest instant execution may start (end of quiet hours, else materialisation time). Set for DUE runs.';
comment on constraint "MarketingCampaignRun_schedule_shape" on public."MarketingCampaignRun" is 'P3 WP-3E: DUE runs carry scheduledFor, releaseAt and a reason; SKIPPED runs a reason.';
comment on function public.marketing_campaign_run_guard() is 'P3 WP-3E: scheduled runs only for the approved version of an engine campaign; run identity immutable.';
comment on function public.marketing_campaign_cancel_due_runs() is 'P3 WP-3E: DUE runs are cancelled when their campaign returns to DRAFT or is cancelled.';
