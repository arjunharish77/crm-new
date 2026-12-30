-- Portals: online interviews that a person books themselves (docs/crm/PORTALS_2_PLAN.md, decisions 18 to 21;
-- owner, 30 Dec 2026).
--
-- "PortalInterviewer": who holds interviews for a portal, with the meeting link they normally use.
-- "PortalInterviewTime": when: once, every week, or a time off that is taken out of the others.
-- "PortalInterview": one booking, of one person with one interviewer.
-- Three new tables, no existing one is changed. An older image ignores them.
--
-- Two people can't get the same time: a booking is written under one lock per workspace that looks for an overlap in
-- the same transaction (src/lib/server/portals/interviews.ts); the unique index holds the exact time besides.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."PortalInterviewer" (
  "tenantId" text not null,
  "portalId" text not null,
  "userId" text not null references public."User"(id) on delete cascade,
  "meetingUrl" text check ("meetingUrl" is null or length("meetingUrl") <= 1000),
  "isActive" boolean not null default true,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  primary key ("portalId", "userId"),
  unique ("tenantId", "portalId", "userId"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalInterviewer_user" on public."PortalInterviewer" ("userId");

create table if not exists public."PortalInterviewTime" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "userId" text not null,
  "kind" text not null check ("kind" in ('ONCE', 'WEEKLY', 'OFF')),
  -- ONCE and OFF: the first and last day (the same for one day). WEEKLY: from when until when it holds.
  "fromDate" date not null,
  "untilDate" date,
  -- WEEKLY: 1 is Monday, 7 is Sunday.
  "weekday" integer check ("weekday" between 1 and 7),
  -- Minutes since midnight in India.
  "startMinute" integer not null check ("startMinute" between 0 and 1439),
  "endMinute" integer not null check ("endMinute" between 1 and 1440),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  check ("endMinute" > "startMinute"),
  check ("untilDate" is null or "untilDate" >= "fromDate"),
  check (("kind" = 'WEEKLY') = ("weekday" is not null)),
  check ("kind" = 'WEEKLY' or "untilDate" is not null),
  foreign key ("tenantId", "portalId", "userId") references public."PortalInterviewer"("tenantId", "portalId", "userId") on delete cascade
);
create index if not exists "PortalInterviewTime_interviewer" on public."PortalInterviewTime" ("tenantId", "portalId", "userId");

create table if not exists public."PortalInterview" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "submissionId" text not null,
  "accountId" text not null,
  "isTest" boolean not null default false,
  "interviewerId" text not null,
  "startsAt" timestamptz not null,
  "endsAt" timestamptz not null,
  "meetingUrl" text check ("meetingUrl" is null or length("meetingUrl") <= 1000),
  "status" text not null default 'BOOKED' check ("status" in ('BOOKED', 'CANCELLED', 'DONE', 'MISSED')),
  -- How often the person moved or cancelled it; what staff do isn't counted.
  "changes" integer not null default 0 check ("changes" >= 0),
  -- After a missed one: they may choose a new time.
  "mayRebook" boolean not null default false,
  "note" text,
  "bookedBy" text not null check ("bookedBy" in ('PERSON', 'STAFF')),
  "endedBy" text check ("endedBy" in ('PERSON', 'STAFF', 'SYSTEM')),
  "endedAt" timestamptz,
  -- Counts up with every new time, so that news about one time is sent once.
  "revision" integer not null default 1 check ("revision" > 0),
  "bookedAt" timestamptz not null default now(),
  -- The application still has to move on because of this booking.
  "stageDue" boolean not null default false,
  "reminded" integer[] not null default '{}',
  "requestKey" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check ("endsAt" > "startsAt"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id) on delete cascade
);
create unique index if not exists "PortalInterview_time" on public."PortalInterview" ("tenantId", "isTest", "interviewerId", "startsAt") where "status" = 'BOOKED';
create unique index if not exists "PortalInterview_one_open" on public."PortalInterview" ("submissionId") where "status" = 'BOOKED';
create index if not exists "PortalInterview_submission" on public."PortalInterview" ("tenantId", "submissionId", "createdAt" desc);
create index if not exists "PortalInterview_list" on public."PortalInterview" ("tenantId", "startsAt");
create index if not exists "PortalInterview_account" on public."PortalInterview" ("tenantId", "accountId");
create index if not exists "PortalInterview_ahead" on public."PortalInterview" ("startsAt") where "status" = 'BOOKED';

do $$
declare t text;
begin
  foreach t in array array['PortalInterviewer', 'PortalInterviewTime', 'PortalInterview']
  loop
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'tenant_scope') then
      execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    end if;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;
