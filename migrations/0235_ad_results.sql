-- Ad results: Meta and Google are told which leads did well (docs/crm/FIRST_CONTACT_PLAN.md, decisions 11 and 12; owner,
-- 31 Dec 2026).
--
-- "AdResultPlan": for one lead source, or for all leads that came another way: which stages count, what they are called
-- at Meta or Google, where they go, and who confirmed that the students agreed. Off until an admin switches it on.
-- "AdResult": one result of one lead, sent once: what became of it and why it was refused. It holds no name, email or
-- phone; those are read and scrambled only while sending. It goes with its lead.
-- Two new tables, no existing one is changed. An older image ignores them.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."AdResultPlan" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- Empty: leads that didn't come from an ad's own form.
  "sourceId" text references public."CaptureSource"(id) on delete cascade,
  "connectionId" text not null,
  "isActive" boolean not null default false,
  "settings" jsonb not null default '{}'::jsonb,
  -- Who confirmed that the students agreed, and when. Needed without a source.
  "consentBy" text,
  "consentAt" timestamptz,
  -- Only what happens after this is sent.
  "startedAt" timestamptz,
  "lastSentAt" timestamptz,
  "lastErrorAt" timestamptz,
  "lastError" text check ("lastError" is null or length("lastError") <= 500),
  "version" integer not null default 1 check ("version" > 0),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  foreign key ("tenantId", "connectionId") references public."CaptureConnection"("tenantId", id) on delete cascade,
  check (not "isActive" or "sourceId" is not null or "consentAt" is not null)
);
create unique index if not exists "AdResultPlan_source" on public."AdResultPlan" ("sourceId") where "sourceId" is not null;
create unique index if not exists "AdResultPlan_others" on public."AdResultPlan" ("tenantId", "connectionId") where "sourceId" is null;
create index if not exists "AdResultPlan_connection" on public."AdResultPlan" ("tenantId", "connectionId");

create table if not exists public."AdResult" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "planId" text not null references public."AdResultPlan"(id) on delete cascade,
  "leadId" text not null references public."Lead"(id) on delete cascade,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  -- The result's own key in the plan, and what it is called at Meta or Google.
  "resultKey" text not null check (length("resultKey") <= 64),
  "eventName" text not null check (length("eventName") <= 200),
  "happenedAt" timestamptz not null,
  "value" numeric(14, 2),
  "status" text not null default 'WAITING' check ("status" in ('WAITING', 'SENT', 'REFUSED', 'FAILED', 'LEFT_OUT')),
  "reason" text check ("reason" is null or length("reason") <= 500),
  "attempts" integer not null default 0 check ("attempts" >= 0),
  "nextAttemptAt" timestamptz,
  "leaseUntil" timestamptz,
  "sentAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  unique ("planId", "leadId", "resultKey")
);
create index if not exists "AdResult_tenant" on public."AdResult" ("tenantId", "createdAt" desc);
create index if not exists "AdResult_plan" on public."AdResult" ("planId", "createdAt" desc);
create index if not exists "AdResult_lead" on public."AdResult" ("leadId");
create index if not exists "AdResult_opportunity" on public."AdResult" ("opportunityId") where "opportunityId" is not null;
create index if not exists "AdResult_due" on public."AdResult" ("nextAttemptAt") where "status" = 'WAITING';

do $$
declare t text;
begin
  foreach t in array array['AdResultPlan', 'AdResult']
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
