-- Communications P3 WP-3K (docs/communications-p3/P3_PLAN.md §6.11, §8 M3-6; spec §11 "Reputation
-- defaults", §14, §16; D09, D14, T26; owner decisions P3-Q12 and P3-Q13): reputation and sending
-- safety. Additive only: new tables, indexes, one trigger function pair and policies. No existing
-- table, column, grant or policy changes. No role, password or LOGIN appears here.
--
--   "CommunicationReputationSettings"  platform singleton (Super Admin): the spec §11 thresholds in ppm,
--                                      the window minimums, the Q13 warm-up parameters and the account's
--                                      24-hour quota as known to the CRM. Seeded with the defaults.
--   "CommunicationSendingState"        one row per workspace (scope TENANT) and per sending domain
--                                      (scope DOMAIN): the ENFORCED state (NORMAL/WARNED/RESTRICTED/
--                                      PAUSED) the WP-A gate reads, the observe-only state, the warm-up
--                                      stage and an optional Super Admin cap. A missing row reads NORMAL.
--   "CommunicationSendingStateEvent"   append-only history of every change (automatic, observed,
--                                      Super Admin, warm-up). Only a platform admin can RESTORE (CHECK).
--   "CommunicationReputationMessage"   one row per accepted tenant message (the cohort): accepted time
--                                      and the first hard bounce / complaint / reject. Written by the
--                                      incremental job from projected events; replays change nothing.
--   "CommunicationReputationWindow"    latest per-workspace / domain / sender 7-day and 24-hour counts.
--   "CommunicationReputationCursor"    the job's incremental positions (platform).
--
-- Row security. Tenant tables: ENABLED and FORCED with a tenant SELECT policy only, so the restricted
-- runtime login reads its own workspace's state (the gate snapshot and checkSendingAllowance run on the
-- caller's transaction) and can write nothing. Writes come only from the owner path (the CRM app login
-- keeps BYPASSRLS until phase F, D5): the reputation job and Super Admin actions. The settings singleton
-- is readable by every login (like "CommunicationEmergencyStop"); the cursor table has no policy.
--
-- Grants: the runner and deploy/vps/sql/harden-db-roles.sql give the app login blanket DML and take
-- UPDATE/DELETE/TRUNCATE back on append-only tables; this file adds "CommunicationSendingStateEvent" to
-- that list (APPEND_ONLY_TABLES, harden-db-roles.sql, check-db-roles.sql, db-restricted-login-smoke.ts)
-- and revokes those privileges from every current grantee here too. PUBLIC gets nothing.
--
-- Three partial indexes serve the job and the daily-cap count on existing tables (additive).
-- Functions are SECURITY INVOKER with a fixed search_path and EXECUTE revoked from PUBLIC. Timeouts as
-- 0165-0190. The runner applies this file in one transaction. Works when run by the non-superuser
-- migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Platform settings (singleton).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationReputationSettings" (
  "id" text primary key default 'singleton' check ("id" = 'singleton'),
  -- Spec §11 defaults, parts per million (20000 = 2 %, 300 = 0.03 %).
  "bounceWarnPpm" integer not null default 20000,
  "bounceRestrictPpm" integer not null default 30000,
  "bouncePausePpm" integer not null default 50000,
  "complaintWarnPpm" integer not null default 300,
  "complaintRestrictPpm" integer not null default 500,
  "complaintPausePpm" integer not null default 1000,
  -- P3_PLAN §6.11 / Q12: rolling 7 days (min 200 accepted) + 24-hour burst (min 100 accepted).
  "window7dMinAccepted" integer not null default 200 check ("window7dMinAccepted" between 1 and 1000000),
  "window24hMinAccepted" integer not null default 100 check ("window24hMinAccepted" between 1 and 1000000),
  -- Q13 warm-up.
  "warmupBaseCap" integer not null default 500 check ("warmupBaseCap" between 1 and 10000000),
  "warmupHealthyDays" integer not null default 2 check ("warmupHealthyDays" between 1 and 30),
  "warmupAccountSharePpm" integer not null default 300000 check ("warmupAccountSharePpm" between 1 and 1000000),
  "warmupMinAcceptedPerDay" integer not null default 1 check ("warmupMinAcceptedPerDay" between 0 and 1000000),
  "warmupMaxStage" integer not null default 20 check ("warmupMaxStage" between 0 and 30),
  -- The SES account's Max24HourSend as known to the CRM (the service's GetAccount reading lives in the
  -- service's Redis; see the WP-3K report). Proposal value: today's 50,000.
  "accountDailyQuota" integer not null default 50000 check ("accountDailyQuota" between 1 and 1000000000),
  "version" integer not null default 1 check ("version" >= 1),
  "updatedBy" text check ("updatedBy" is null or char_length("updatedBy") <= 64),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationReputationSettings_bounce_order" check (0 < "bounceWarnPpm" and "bounceWarnPpm" <= "bounceRestrictPpm" and "bounceRestrictPpm" <= "bouncePausePpm" and "bouncePausePpm" <= 1000000),
  constraint "CommunicationReputationSettings_complaint_order" check (0 < "complaintWarnPpm" and "complaintWarnPpm" <= "complaintRestrictPpm" and "complaintRestrictPpm" <= "complaintPausePpm" and "complaintPausePpm" <= 1000000)
);
insert into public."CommunicationReputationSettings" ("id") values ('singleton') on conflict ("id") do nothing;

-- ---------------------------------------------------------------------------------------------
-- 2. Sending state per workspace and per sending domain.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSendingState" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "scope" text not null check ("scope" in ('TENANT', 'DOMAIN')),
  -- 'TENANT' for the workspace row; the "CommunicationDomain".id for a domain row.
  "scopeKey" text not null check ("scopeKey" ~ '^[A-Za-z0-9_-]{1,64}$'),
  "state" text not null default 'NORMAL' check ("state" in ('NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED')),
  "observedState" text not null default 'NORMAL' check ("observedState" in ('NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED')),
  "reasonCodes" text[] not null default '{}' check (cardinality("reasonCodes") <= 8),
  "stateChangedAt" timestamptz,
  "stateChangedBy" text check ("stateChangedBy" is null or char_length("stateChangedBy") <= 64),
  -- Rates for automatic decisions count only messages accepted from here on (set at RESTORE), so a
  -- restored workspace is not re-paused by the same bad cohort.
  "evaluateFrom" timestamptz,
  "warmupStage" integer not null default 0 check ("warmupStage" between 0 and 30),
  "warmupStreak" integer not null default 0 check ("warmupStreak" between 0 and 30),
  "warmupLastDay" date,
  "capOverride" integer check ("capOverride" is null or "capOverride" between 1 and 1000000000),
  "lastEvaluatedAt" timestamptz,
  "version" integer not null default 1 check ("version" >= 1),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "scope", "scopeKey"),
  constraint "CommunicationSendingState_scope_key" check (("scope" = 'TENANT') = ("scopeKey" = 'TENANT')),
  -- What enforcement would do is never milder than what is enforced.
  constraint "CommunicationSendingState_observed_rank" check (
    array_position(array['NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED']::text[], "observedState")
      >= array_position(array['NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED']::text[], "state"))
);
create index if not exists "CommunicationSendingState_attention_idx"
  on public."CommunicationSendingState" ("state", "observedState") where "state" <> 'NORMAL' or "observedState" <> 'NORMAL';

-- ---------------------------------------------------------------------------------------------
-- 3. Append-only history.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSendingStateEvent" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "scope" text not null check ("scope" in ('TENANT', 'DOMAIN')),
  "scopeKey" text not null check ("scopeKey" ~ '^[A-Za-z0-9_-]{1,64}$'),
  "kind" text not null check ("kind" in ('AUTO_ESCALATED', 'AUTO_CLEARED', 'OBSERVED_WOULD_ESCALATE', 'OBSERVED_WOULD_CLEAR',
                                         'MANUAL_PAUSED', 'MANUAL_RESTRICTED', 'RESTORED', 'WARMUP_ADVANCED', 'WARMUP_CHANGED')),
  "fromState" text check ("fromState" is null or "fromState" in ('NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED')),
  "toState" text check ("toState" is null or "toState" in ('NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED')),
  "enforced" boolean not null,
  "mode" text not null check ("mode" in ('OBSERVE', 'ENFORCE', 'MANUAL')),
  "reasonCodes" text[] not null default '{}' check (cardinality("reasonCodes") <= 8),
  "metrics" jsonb not null default '{}'::jsonb check (jsonb_typeof("metrics") = 'object' and pg_column_size("metrics") <= 4096),
  "actorType" text not null check ("actorType" in ('SYSTEM', 'PLATFORM_ADMIN')),
  "actorUserId" text check ("actorUserId" is null or char_length("actorUserId") <= 64),
  "note" text check ("note" is null or char_length("note") between 5 and 1000),
  "warmupStage" integer check ("warmupStage" is null or "warmupStage" between 0 and 30),
  "capOverride" integer check ("capOverride" is null or "capOverride" between 1 and 1000000000),
  "createdAt" timestamptz not null default now(),
  "dbRole" text not null default current_user,
  -- Q12: only a Super Admin restores or acts by hand, with a reason; the job only escalates/observes.
  constraint "CommunicationSendingStateEvent_actor" check (
    case when "kind" in ('MANUAL_PAUSED', 'MANUAL_RESTRICTED', 'RESTORED', 'WARMUP_CHANGED')
      then "actorType" = 'PLATFORM_ADMIN' and "actorUserId" is not null and "note" is not null and "mode" = 'MANUAL'
      else "actorType" = 'SYSTEM' and "actorUserId" is null and "mode" in ('OBSERVE', 'ENFORCE') end),
  -- Observe-only state changes are never enforced; warm-up caps apply in both modes (Q13).
  constraint "CommunicationSendingStateEvent_enforced" check ("kind" in ('WARMUP_ADVANCED', 'WARMUP_CHANGED') or (("mode" = 'OBSERVE') = (not "enforced"))),
  constraint "CommunicationSendingStateEvent_states" check ("kind" in ('WARMUP_ADVANCED', 'WARMUP_CHANGED') or ("fromState" is not null and "toState" is not null))
);
create index if not exists "CommunicationSendingStateEvent_tenant_idx"
  on public."CommunicationSendingStateEvent" ("tenantId", "createdAt" desc);
create index if not exists "CommunicationSendingStateEvent_recent_idx"
  on public."CommunicationSendingStateEvent" ("createdAt" desc);

create or replace function public.comm_sending_state_event_stamp() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  new."createdAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

create or replace function public.comm_sending_state_event_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  -- Allowed only when cascading from removing the workspace (fired from the foreign key's trigger).
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'COMM_SENDING_STATE_EVENT_APPEND_ONLY: sending state history cannot be changed or removed (%)', tg_op
    using errcode = '42501';
end $$;
revoke all on function public.comm_sending_state_event_stamp() from public;
revoke all on function public.comm_sending_state_event_append_only() from public;

drop trigger if exists comm_sending_state_event_stamp on public."CommunicationSendingStateEvent";
create trigger comm_sending_state_event_stamp before insert on public."CommunicationSendingStateEvent"
  for each row execute function public.comm_sending_state_event_stamp();
drop trigger if exists comm_sending_state_event_no_change on public."CommunicationSendingStateEvent";
create trigger comm_sending_state_event_no_change before update or delete on public."CommunicationSendingStateEvent"
  for each row execute function public.comm_sending_state_event_append_only();
drop trigger if exists comm_sending_state_event_no_truncate on public."CommunicationSendingStateEvent";
create trigger comm_sending_state_event_no_truncate before truncate on public."CommunicationSendingStateEvent"
  for each statement execute function public.comm_sending_state_event_append_only();
alter table public."CommunicationSendingStateEvent" enable always trigger comm_sending_state_event_stamp;
alter table public."CommunicationSendingStateEvent" enable always trigger comm_sending_state_event_no_change;
alter table public."CommunicationSendingStateEvent" enable always trigger comm_sending_state_event_no_truncate;

-- ---------------------------------------------------------------------------------------------
-- 4. Cohort facts and windows.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationReputationMessage" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "outboxId" text not null check (char_length("outboxId") between 1 and 64),
  "domainId" text check ("domainId" is null or "domainId" ~ '^[A-Za-z0-9_-]{1,64}$'),
  "senderId" text check ("senderId" is null or char_length("senderId") <= 64),
  "category" text check ("category" is null or "category" in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  "acceptedAt" timestamptz not null,
  "hardBounceAt" timestamptz,
  "complaintAt" timestamptz,
  "rejectAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "outboxId")
);
create index if not exists "CommunicationReputationMessage_cohort_idx"
  on public."CommunicationReputationMessage" ("tenantId", "acceptedAt");
create index if not exists "CommunicationReputationMessage_retention_idx"
  on public."CommunicationReputationMessage" ("acceptedAt");

create table if not exists public."CommunicationReputationWindow" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "scope" text not null check ("scope" in ('TENANT', 'DOMAIN', 'SENDER')),
  "scopeKey" text not null check (char_length("scopeKey") between 1 and 64),
  "window" text not null check ("window" in ('7D', '24H')),
  "since" timestamptz not null,
  "accepted" integer not null default 0 check ("accepted" >= 0),
  "hardBounces" integer not null default 0 check ("hardBounces" >= 0),
  "complaints" integer not null default 0 check ("complaints" >= 0),
  "rejects" integer not null default 0 check ("rejects" >= 0),
  "sufficient" boolean not null default false,
  "level" text not null default 'NORMAL' check ("level" in ('NORMAL', 'WARNED', 'RESTRICTED', 'PAUSED')),
  "computedAt" timestamptz not null default now(),
  primary key ("tenantId", "scope", "scopeKey", "window")
);

create table if not exists public."CommunicationReputationCursor" (
  "name" text primary key check ("name" ~ '^[a-z][a-z0-9_]{1,63}$'),
  "position" timestamptz,
  "updatedAt" timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- 5. Indexes on existing tables for the job and the daily cap.
-- ---------------------------------------------------------------------------------------------
-- Accepted tenant messages in update order (acceptedAt is set together with updatedAt).
create index if not exists "CommunicationOutbox_comm_accepted_updated_idx"
  on public."CommunicationOutbox" ("updatedAt", id) where dispatcher = 'COMM_SERVICE' and "acceptedAt" is not null;
-- Rolling 24-hour marketing count per workspace (checkSendingAllowance).
create index if not exists "CommunicationOutbox_comm_marketing_created_idx"
  on public."CommunicationOutbox" ("tenantId", "createdAt") where dispatcher = 'COMM_SERVICE' and category = 'MARKETING';
-- Tenant projection rows in update order (PROJECTED / STATUS_CONFLICT outcomes).
create index if not exists "CommunicationEventProjection_tenant_updated_idx"
  on public."CommunicationEventProjection" ("updatedAt", "inboxId") where "matchedScope" = 'TENANT';

-- ---------------------------------------------------------------------------------------------
-- 6. Row security.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  scope constant text := '"tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')';
begin
  foreach t in array array['CommunicationSendingState', 'CommunicationSendingStateEvent', 'CommunicationReputationMessage', 'CommunicationReputationWindow'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_select on public.%I', t);
    execute format('create policy tenant_select on public.%I for select using (%s)', t, scope);
  end loop;
end $$;

alter table public."CommunicationReputationSettings" enable row level security;
drop policy if exists comm_reputation_settings_read on public."CommunicationReputationSettings";
create policy comm_reputation_settings_read on public."CommunicationReputationSettings" for select using (true);

-- Platform table: no policy, so only the owner path (and BYPASSRLS logins) can read or write it.
alter table public."CommunicationReputationCursor" enable row level security;

-- ---------------------------------------------------------------------------------------------
-- 7. Explicit grants: nothing for PUBLIC; the history is insert + select for everyone but its owner.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  r record;
  t text;
begin
  foreach t in array array['CommunicationReputationSettings', 'CommunicationSendingState', 'CommunicationSendingStateEvent',
                           'CommunicationReputationMessage', 'CommunicationReputationWindow', 'CommunicationReputationCursor'] loop
    execute format('revoke all on public.%I from public', t);
  end loop;
  for r in
    select distinct g.grantee
      from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'CommunicationSendingStateEvent'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."CommunicationSendingStateEvent" from %I', r.grantee);
  end loop;
end $$;

comment on table public."CommunicationReputationSettings" is 'P3 WP-3K reputation thresholds (spec §11, ppm), window minimums, Q13 warm-up and the account 24-hour quota known to the CRM. Super Admin only.';
comment on table public."CommunicationSendingState" is 'P3 WP-3K enforced and observe-only sending state per workspace (TENANT) and sending domain (DOMAIN), plus warm-up. Missing row = NORMAL. Read by the WP-A gate.';
comment on table public."CommunicationSendingStateEvent" is 'P3 WP-3K append-only sending state history. Only a platform admin restores or acts by hand (CHECK).';
comment on table public."CommunicationReputationMessage" is 'P3 WP-3K accepted tenant messages with their first hard bounce / complaint / reject (rate cohort). Job-written, idempotent.';
