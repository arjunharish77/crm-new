-- Communications P3 WP-3F: campaign execution (docs/communications-p3/P3_PLAN.md §5 WP-3F, §6.5, §6.8,
-- §6.17; spec §14 runs, chunked dispatch, budget and recipient caps, backpressure, pause/cancel/resume;
-- owner decisions P3-Q13 warm-up, P3-Q14 no default frequency limit).
--
-- Additive only. Nothing here sends: the execution code (src/lib/server/communication-campaign-execution.ts)
-- writes each campaign message through the P2 WP-J send intent (entry point CAMPAIGN).
--   "MarketingCampaignRun"               dispatch progress ("dispatchState"), "lastProgressAt" (stalled-run
--                                        alerts), "pausedFrom" (where a paused run resumes), "stalledAlertAt";
--                                        the run guard (0190) also makes terminal run states final.
--   "MarketingCampaignDispatchChunk"     one row per dispatch chunk of a run: its frozen recipient list (by
--                                        "dispatchChunkId"/"dispatchIndex" on the recipient rows), the
--                                        deterministic idempotency key base handed to the send intent, its
--                                        state (SENDING -> DONE / ABANDONED / CANCELLED) and counts. A crash
--                                        between "chunk frozen" and "chunk recorded" is resolved from it: the
--                                        same keys are looked up (or sent again, idempotently), never re-picked.
--   "MarketingCampaignRunEvent"          APPEND-ONLY run history (start, holds, chunk refusals, pause, resume,
--                                        cancel, stalls, completion) with counts and reason codes, never
--                                        addresses or content.
--   "MarketingCampaignRecipient"         "dispatchChunkId" + "dispatchIndex" (unique per chunk) and a partial
--                                        index over the rows still to dispatch.
--   "CommunicationOutbox"                index on the campaign run (0186 left it to WP-3F): pause/cancel,
--                                        completion and budget read a run's messages through it.
--
-- Row security: the 0180 `tenant_scope` policy shape (enabled, not forced), as 0186/0189. Grants: crm_app when
-- it exists (the run event table: SELECT and INSERT only; chunks: SELECT, INSERT, UPDATE), nothing to
-- comm_service, nothing to PUBLIC. The runner (scripts/db-migrate-local.js APPEND_ONLY_TABLES),
-- deploy/vps/sql/harden-db-roles.sql, check-db-roles.sql and scripts/db-restricted-login-smoke.ts list the
-- run event table as append-only. Timeouts as 0165-0195. The runner applies this file in one transaction.
-- Works when run by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Runs: dispatch progress and pause bookkeeping.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaignRun"
  add column if not exists "dispatchState" jsonb not null default '{}'::jsonb,
  add column if not exists "lastProgressAt" timestamptz,
  add column if not exists "pausedFrom" text,
  add column if not exists "stalledAlertAt" timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRun_dispatch_shape' and conrelid = 'public."MarketingCampaignRun"'::regclass) then
    alter table public."MarketingCampaignRun" add constraint "MarketingCampaignRun_dispatch_shape" check (
      jsonb_typeof("dispatchState") = 'object' and pg_column_size("dispatchState") <= 16384
      and ("pausedFrom" is null or "pausedFrom" in ('DUE', 'PENDING', 'EXPANDING', 'DISPATCHING'))
      -- Only a paused run remembers where it resumes.
      and ("pausedFrom" is null or "status" = 'PAUSED')
    );
  end if;
end $$;

-- Dispatch discovery: runs being expanded or dispatched, by lease.
create index if not exists "MarketingCampaignRun_dispatch_idx"
  on public."MarketingCampaignRun" ("leaseUntil", "tenantId") where "status" in ('EXPANDING', 'DISPATCHING');
-- Stalled-run detection.
create index if not exists "MarketingCampaignRun_progress_idx"
  on public."MarketingCampaignRun" ("lastProgressAt") where "status" = 'DISPATCHING';

-- The 0190 run guard, redefined whole (create or replace: idempotent; the 0190 trigger keeps pointing at it).
-- Unchanged from 0190 except one rule: a run in a final state (COMPLETED, PARTIAL, FAILED, CANCELLED,
-- SKIPPED) never changes state again (WP-3F: a late worker can never reopen a finished run).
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
    if old."status" in ('COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED', 'SKIPPED') and new."status" is distinct from old."status" then
      raise exception 'CAMPAIGN_RUN_FINAL' using errcode = '23514';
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

-- ---------------------------------------------------------------------------------------------
-- 2. Dispatch chunks.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignDispatchChunk" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "runId" text not null,
  "chunkNo" integer not null check ("chunkNo" >= 1),
  -- The send intent's idempotency key base: each recipient's outbox key is "<base>:<dispatchIndex>"
  -- (a one-recipient chunk uses the base itself), so a recipient maps to exactly one key forever.
  "idempotencyKey" text not null check (char_length("idempotencyKey") between 8 and 180),
  "status" text not null default 'SENDING' check ("status" in ('SENDING', 'DONE', 'ABANDONED', 'CANCELLED')),
  "recipientCount" integer not null check ("recipientCount" between 1 and 1000),
  "queuedCount" integer not null default 0 check ("queuedCount" >= 0),
  "refusedCount" integer not null default 0 check ("refusedCount" >= 0),
  "outcomeCode" text check ("outcomeCode" is null or char_length("outcomeCode") <= 64),
  "attempts" integer not null default 0 check ("attempts" >= 0),
  "leaseGeneration" integer not null default 0,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "finishedAt" timestamptz,
  constraint "MarketingCampaignDispatchChunk_run_fk" foreign key ("tenantId", "runId")
    references public."MarketingCampaignRun" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignDispatchChunk_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignDispatchChunk_tenant_id_key" unique ("tenantId", id),
  constraint "MarketingCampaignDispatchChunk_run_chunk_key" unique ("runId", "chunkNo"),
  constraint "MarketingCampaignDispatchChunk_key_key" unique ("tenantId", "idempotencyKey"),
  constraint "MarketingCampaignDispatchChunk_counts" check ("queuedCount" + "refusedCount" <= "recipientCount"),
  constraint "MarketingCampaignDispatchChunk_finished" check (("status" = 'SENDING') = ("finishedAt" is null))
);
create index if not exists "MarketingCampaignDispatchChunk_open_idx"
  on public."MarketingCampaignDispatchChunk" ("runId") where "status" = 'SENDING';

-- ---------------------------------------------------------------------------------------------
-- 3. Run history (append-only).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignRunEvent" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "runId" text not null,
  "kind" text not null check ("kind" in ('STARTED', 'HELD', 'DISPATCHING', 'CHUNK', 'CHUNK_REFUSED', 'WAITING', 'PAUSED', 'RESUMED',
                                         'CANCELLED', 'STALLED', 'COMPLETED', 'PARTIAL', 'FAILED', 'SKIPPED', 'RECOVERED', 'RELEASED')),
  "fromStatus" text,
  "toStatus" text,
  "reason" text check ("reason" is null or char_length("reason") <= 64),
  "details" jsonb not null default '{}'::jsonb check (jsonb_typeof("details") = 'object' and pg_column_size("details") <= 8192),
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignRunEvent_run_fk" foreign key ("tenantId", "runId")
    references public."MarketingCampaignRun" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignRunEvent_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade
);
create index if not exists "MarketingCampaignRunEvent_run_idx" on public."MarketingCampaignRunEvent" ("tenantId", "runId", "createdAt");

create or replace function public.marketing_campaign_run_event_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'CAMPAIGN_RUN_EVENT_IMMUTABLE' using errcode = '42501';
  end if;
  -- Deleted only by the cascade of a run / campaign removal, never on its own.
  if exists (select 1 from public."MarketingCampaignRun" r where r."tenantId" = old."tenantId" and r.id = old."runId")
     and exists (select 1 from public."MarketingCampaign" c where c."tenantId" = old."tenantId" and c.id = old."campaignId") then
    raise exception 'CAMPAIGN_RUN_EVENT_IMMUTABLE' using errcode = '42501';
  end if;
  return old;
end $$;
revoke all on function public.marketing_campaign_run_event_append_only() from public;

drop trigger if exists marketing_campaign_run_event_append_only on public."MarketingCampaignRunEvent";
create trigger marketing_campaign_run_event_append_only before update or delete on public."MarketingCampaignRunEvent"
  for each row execute function public.marketing_campaign_run_event_append_only();
alter table public."MarketingCampaignRunEvent" enable always trigger marketing_campaign_run_event_append_only;

-- ---------------------------------------------------------------------------------------------
-- 4. Recipients: chunk assignment, and the rows still to dispatch.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaignRecipient"
  add column if not exists "dispatchChunkId" text,
  add column if not exists "dispatchIndex" integer;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRecipient_dispatch_shape' and conrelid = 'public."MarketingCampaignRecipient"'::regclass) then
    alter table public."MarketingCampaignRecipient" add constraint "MarketingCampaignRecipient_dispatch_shape" check (
      ("dispatchChunkId" is null) = ("dispatchIndex" is null) and ("dispatchIndex" is null or "dispatchIndex" between 0 and 999)
    );
  end if;
end $$;
create unique index if not exists "MarketingCampaignRecipient_chunk_index_key"
  on public."MarketingCampaignRecipient" ("dispatchChunkId", "dispatchIndex") where "dispatchChunkId" is not null;
create index if not exists "MarketingCampaignRecipient_ready_idx"
  on public."MarketingCampaignRecipient" ("runId", id) where "runId" is not null and "status" = 'READY' and "eligibility" = 'ELIGIBLE';

-- ---------------------------------------------------------------------------------------------
-- 5. The outbox, by campaign run.
-- ---------------------------------------------------------------------------------------------
create index if not exists "CommunicationOutbox_campaign_run_idx"
  on public."CommunicationOutbox" ("tenantId", "campaignRunId", status) where "campaignRunId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  r record;
  tables constant text[] := array['MarketingCampaignDispatchChunk', 'MarketingCampaignRunEvent'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      if t = 'MarketingCampaignDispatchChunk' then
        execute format('grant select, insert, update on public.%I to crm_app', t);
      else
        execute format('grant select, insert on public.%I to crm_app', t);
      end if;
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
  -- The run history stays append-only for every grantee but the owner (the hardening lists keep it so).
  for r in
    select distinct g.grantee from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'MarketingCampaignRunEvent'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."MarketingCampaignRunEvent" from %I', r.grantee);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 7. The campaigns feature key can now send (still off by default: no entitlement row is written).
-- ---------------------------------------------------------------------------------------------
update public."PlatformModule"
   set description = 'Email campaigns on the Communications engine: drafts, frozen versions, review, scheduling and chunked sending through the guarded send path.'
 where key = 'COMMUNICATIONS_EMAIL_CAMPAIGNS'
   and description is distinct from 'Email campaigns on the Communications engine: drafts, frozen versions, review, scheduling and chunked sending through the guarded send path.';

comment on column public."MarketingCampaignRun"."dispatchState" is 'P3 WP-3F: dispatch progress (chunks, queued, refused by code, waiting reason, failure streak). Counts only, never addresses.';
comment on column public."MarketingCampaignRun"."lastProgressAt" is 'P3 WP-3F: last dispatch progress (stalled-run alert after 15 minutes without progress while DISPATCHING and not waiting).';
comment on column public."MarketingCampaignRun"."pausedFrom" is 'P3 WP-3F: the state a PAUSED run resumes into.';
comment on table public."MarketingCampaignDispatchChunk" is 'P3 WP-3F: one row per dispatch chunk; its recipients and their order are frozen on the recipient rows, its key base makes every recipient''s send intent idempotent.';
comment on table public."MarketingCampaignRunEvent" is 'P3 WP-3F: append-only campaign run history (counts and reason codes only).';
comment on function public.marketing_campaign_run_guard() is 'P3 WP-3E/3F: scheduled runs only for the approved version of an engine campaign; run identity immutable; final run states never change.';
