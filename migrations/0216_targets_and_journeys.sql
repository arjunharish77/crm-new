-- Targets for people and teams, and who a continuous journey runs as
-- (docs/crm/modules/reports-analytics.md, docs/crm/modules/marketing.md; owner, 27 Dec 2026).
--
-- One new column on "MarketingJourney", eight new tables, and triggers on "Lead", "Opportunity",
-- "Application" and "User" that note who and what a record moved to. No existing row is changed. An older
-- image ignores the tables; the triggers go on noting changes, which is harmless.
--
-- Row security: every new table has the `tenant_scope` policy, enabled but not forced (as 0214).
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---- Journeys: new people are added in the background as whoever switched the journey on last ---------------
-- Empty for a journey switched on before this: then its maker is used.
alter table public."MarketingJourney" add column if not exists "runsAs" text references public."User"(id) on delete set null;

-- ---- What happened to a record, for targets ----------------------------------------------------------------
-- One small row each time a lead, opportunity or application is created, changes status or stage, or changes
-- owner, and each time a person changes team. Holds ids and codes only, no names or contact details. The audit
-- log can't be used for this: a workspace may delete its old entries. Filled from now on.
create table if not exists public."RecordHistory" (
  id bigint generated always as identity primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "recordType" text not null check ("recordType" in ('LEAD', 'OPPORTUNITY', 'APPLICATION', 'USER')),
  "recordId" text not null,
  "created" boolean not null default false,
  -- The lead's status key, the stage's id, or (USER) the team's id.
  "state" text,
  "previousState" text,
  "ownerId" text,
  "previousOwnerId" text,
  "at" timestamptz not null default now()
);
create index if not exists "RecordHistory_record" on public."RecordHistory" ("tenantId", "recordType", "recordId", "at");
create index if not exists "RecordHistory_when" on public."RecordHistory" ("tenantId", "recordType", "at");
-- For the clean-up of old rows; rows arrive in time order, so this index stays tiny.
create index if not exists "RecordHistory_age" on public."RecordHistory" using brin ("at");

-- Runs inside every save of these records, whoever makes it (the CRM, an import, an automation, a merge), so it
-- only adds its row. "security definer": the person or service that saves needs no right on this table.
create or replace function public.crm_record_history() returns trigger
language plpgsql security definer set search_path to 'pg_catalog', 'public', 'pg_temp' as $$
declare
  kind text := tg_argv[0];
  state_column text := tg_argv[1];
  before_row jsonb := '{}'::jsonb;
  after_row jsonb;
  now_state text;
  old_state text;
begin
  if tg_op = 'DELETE' then
    delete from public."RecordHistory" where "tenantId" = old."tenantId" and "recordType" = kind and "recordId" = old.id;
    return null;
  end if;
  after_row := to_jsonb(new);
  if tg_op = 'UPDATE' then before_row := to_jsonb(old); end if;
  now_state := after_row ->> state_column;
  old_state := before_row ->> state_column;
  if kind = 'LEAD' then
    now_state := public.crm_lead_status_key(now_state);
    old_state := public.crm_lead_status_key(old_state);
  end if;
  insert into public."RecordHistory" ("tenantId", "recordType", "recordId", "created", "state", "previousState", "ownerId", "previousOwnerId")
  values (after_row ->> 'tenantId', kind, after_row ->> 'id', tg_op = 'INSERT', now_state, old_state, after_row ->> 'ownerId', before_row ->> 'ownerId');
  return null;
end $$;
revoke all on function public.crm_record_history() from public;

-- Deleting a lead or an opportunity makes the database look for whatever still points at it. The indexes there
-- begin with the workspace, which that search doesn't know, so each deleted lead read the whole index of
-- activities: 300 leads took 2 s beside 180,000 activities. Used by the recycle bin and "Undo import".
-- migration-lint: allow index-on-existing-table: the largest of these tables; 300,000 rows take under a second. Build it beforehand with CREATE INDEX CONCURRENTLY under this name if it has more than a million rows at release.
create index if not exists "Activity_lead_link" on public."Activity" ("leadId") where "leadId" is not null;
-- migration-lint: allow index-on-existing-table: as the one above.
create index if not exists "Activity_opportunity_link" on public."Activity" ("opportunityId") where "opportunityId" is not null;
-- migration-lint: allow index-on-existing-table: a small table.
create index if not exists "Task_lead_link" on public."Task" ("leadId") where "leadId" is not null;
-- migration-lint: allow index-on-existing-table: a small table.
create index if not exists "Task_opportunity_link" on public."Task" ("opportunityId") where "opportunityId" is not null;
-- migration-lint: allow index-on-existing-table: fewer rows than activities, see above.
create index if not exists "Opportunity_lead_link" on public."Opportunity" ("leadId");
-- migration-lint: allow index-on-existing-table: fewer rows than activities, see above.
create index if not exists "OpportunityStageHistory_opportunity_link" on public."OpportunityStageHistory" ("opportunityId");
-- migration-lint: allow index-on-existing-table: holds only merged leads, so it is built at once.
create index if not exists "Lead_merged_link" on public."Lead" ("mergedIntoId") where "mergedIntoId" is not null;
-- migration-lint: allow index-on-existing-table: holds only merged opportunities, so it is built at once.
create index if not exists "Opportunity_merged_link" on public."Opportunity" ("mergedIntoId") where "mergedIntoId" is not null;

drop trigger if exists record_history_new on public."Lead";
create trigger record_history_new after insert on public."Lead" for each row execute function public.crm_record_history('LEAD', 'status');
drop trigger if exists record_history_change on public."Lead";
create trigger record_history_change after update on public."Lead" for each row
  when (old.status is distinct from new.status or old."ownerId" is distinct from new."ownerId") execute function public.crm_record_history('LEAD', 'status');
drop trigger if exists record_history_gone on public."Lead";
create trigger record_history_gone after delete on public."Lead" for each row execute function public.crm_record_history('LEAD', 'status');

drop trigger if exists record_history_new on public."Opportunity";
create trigger record_history_new after insert on public."Opportunity" for each row execute function public.crm_record_history('OPPORTUNITY', 'stageId');
drop trigger if exists record_history_change on public."Opportunity";
create trigger record_history_change after update on public."Opportunity" for each row
  when (old."stageId" is distinct from new."stageId" or old."ownerId" is distinct from new."ownerId") execute function public.crm_record_history('OPPORTUNITY', 'stageId');
drop trigger if exists record_history_gone on public."Opportunity";
create trigger record_history_gone after delete on public."Opportunity" for each row execute function public.crm_record_history('OPPORTUNITY', 'stageId');

drop trigger if exists record_history_new on public."Application";
create trigger record_history_new after insert on public."Application" for each row execute function public.crm_record_history('APPLICATION', 'stageId');
drop trigger if exists record_history_change on public."Application";
create trigger record_history_change after update on public."Application" for each row
  when (old."stageId" is distinct from new."stageId" or old."ownerId" is distinct from new."ownerId") execute function public.crm_record_history('APPLICATION', 'stageId');
drop trigger if exists record_history_gone on public."Application";
create trigger record_history_gone after delete on public."Application" for each row execute function public.crm_record_history('APPLICATION', 'stageId');

-- A person's results stay with the team they were in at the time.
drop trigger if exists record_history_change on public."User";
create trigger record_history_change after update on public."User" for each row
  when (new."tenantId" is not null and old."teamId" is distinct from new."teamId") execute function public.crm_record_history('USER', 'teamId');

-- ---- Targets ---------------------------------------------------------------------------------------------

create table if not exists public."Target" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "name" text not null check (char_length(btrim("name")) between 1 and 80),
  "note" text check (char_length("note") <= 300),
  -- Which numbers it has. Each has its own rewards.
  "weekly" boolean not null default false,
  "monthly" boolean not null default true,
  "weeklyRewards" boolean not null default false,
  "monthlyRewards" boolean not null default false,
  "onLeaderboard" boolean not null default false,
  -- The first and last day counted; the week and month they fall in count whole.
  "startsOn" date not null,
  "endsOn" date,
  "createdBy" text references public."User"(id) on delete set null,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "archivedAt" timestamptz,
  check ("weekly" or "monthly"),
  check ("endsOn" is null or "endsOn" >= "startsOn")
);
create index if not exists "Target_tenant" on public."Target" ("tenantId") where "archivedAt" is null;
create unique index if not exists "Target_name" on public."Target" ("tenantId", lower(btrim("name"))) where "archivedAt" is null;

-- What a target counts. A change is a new row and counts from the first period that starts after it.
create table if not exists public."TargetDefinition" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "targetId" text not null references public."Target"(id) on delete cascade,
  "definition" jsonb not null check (jsonb_typeof("definition") = 'object'),
  "createdBy" text references public."User"(id) on delete set null,
  "createdAt" timestamptz not null default now()
);
create index if not exists "TargetDefinition_target" on public."TargetDefinition" ("targetId", "createdAt");

-- The numbers to reach. EVERYONE: each person. TEAM_EACH: each person of the team. PERSON: one person.
-- TEAM: the team together. The narrowest one that has a row for the period decides; an empty amount is "no number".
create table if not exists public."TargetNumber" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "targetId" text not null references public."Target"(id) on delete cascade,
  "periodType" text not null check ("periodType" in ('WEEK', 'MONTH')),
  "scope" text not null check ("scope" in ('EVERYONE', 'TEAM_EACH', 'PERSON', 'TEAM')),
  "subjectId" text not null default '',
  -- true: from this period until the next such row. false: for this period only.
  "repeats" boolean not null,
  "periodStart" date not null,
  "amount" numeric(18, 2) check ("amount" > 0),
  -- A repeating row stops here: from this period on, the wider one (the team's, everyone's) counts again.
  "endsBefore" date,
  "updatedBy" text references public."User"(id) on delete set null,
  "updatedAt" timestamptz not null default now(),
  check (("scope" = 'EVERYONE') = ("subjectId" = '')),
  unique ("targetId", "periodType", "scope", "subjectId", "repeats", "periodStart")
);
create index if not exists "TargetNumber_tenant" on public."TargetNumber" ("tenantId");

-- Points, and a badge if chosen, at a share of the number: 100%, 120% and so on.
create table if not exists public."TargetRewardStep" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "targetId" text not null references public."Target"(id) on delete cascade,
  "periodType" text not null check ("periodType" in ('WEEK', 'MONTH')),
  "percent" integer not null check ("percent" between 1 and 1000),
  "points" integer not null check ("points" between 0 and 1000000),
  "badgeId" text references public."Badge"(id) on delete set null,
  unique ("targetId", "periodType", "percent")
);

-- One week or month of a target: when it was last counted, and whether it is closed.
create table if not exists public."TargetPeriod" (
  "targetId" text not null references public."Target"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "periodType" text not null check ("periodType" in ('WEEK', 'MONTH')),
  "periodStart" date not null,
  "countedAt" timestamptz,
  "finalAt" timestamptz,
  -- Why it couldn't be counted, in the CRM's words.
  "problem" text check (char_length("problem") <= 300),
  primary key ("targetId", "periodType", "periodStart")
);

create table if not exists public."TargetResult" (
  "targetId" text not null references public."Target"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "periodType" text not null check ("periodType" in ('WEEK', 'MONTH')),
  "periodStart" date not null,
  "subjectType" text not null check ("subjectType" in ('PERSON', 'TEAM')),
  "subjectId" text not null,
  -- The person's team in that period.
  "teamId" text,
  "value" numeric(18, 2) not null default 0,
  "goal" numeric(18, 2),
  -- Set once, when the number was first reached, so the person is told once.
  "reachedAt" timestamptz,
  "updatedAt" timestamptz not null default now(),
  primary key ("targetId", "periodType", "periodStart", "subjectType", "subjectId")
);
create index if not exists "TargetResult_subject" on public."TargetResult" ("tenantId", "subjectType", "subjectId", "periodStart" desc);
create index if not exists "TargetResult_period" on public."TargetResult" ("tenantId", "periodType", "periodStart");

-- What was given for reaching a step: once per person, period and step. The points are rows of the points
-- ledger that name this row ("sourceEntityType" = 'TARGET_STEP'). They can be redeemed once "releasedAt" is set,
-- which is when the week or month is closed.
create table if not exists public."TargetRewardGiven" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "targetId" text not null references public."Target"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "periodType" text not null check ("periodType" in ('WEEK', 'MONTH')),
  "periodStart" date not null,
  "percent" integer not null,
  "points" integer not null check ("points" >= 0),
  "badgeId" text references public."Badge"(id) on delete set null,
  "userBadgeId" text,
  -- The result that was needed when it was given: a number raised later takes nothing back.
  "neededValue" numeric(18, 2) not null,
  "givenAt" timestamptz not null default now(),
  "takenBackAt" timestamptz,
  "releasedAt" timestamptz,
  unique ("targetId", "userId", "periodType", "periodStart", "percent")
);
create index if not exists "TargetRewardGiven_open" on public."TargetRewardGiven" ("tenantId", "userId") where "releasedAt" is null;

-- ---- Row security and grants -----------------------------------------------------------------------------

do $$
declare
  name text;
begin
  foreach name in array array['RecordHistory', 'Target', 'TargetDefinition', 'TargetNumber', 'TargetRewardStep', 'TargetPeriod', 'TargetResult', 'TargetRewardGiven'] loop
    execute format('alter table public.%I enable row level security', name);
    execute format('drop policy if exists tenant_scope on public.%I', name);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', name);
    execute format('revoke all on public.%I from public', name);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', name);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', name);
    end if;
  end loop;
end $$;
