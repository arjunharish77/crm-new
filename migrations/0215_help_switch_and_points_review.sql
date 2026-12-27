-- The Super Admin's switch for the help centre, and points that wait for a manager's yes
-- (docs/crm/modules/help-centre.md, docs/crm/modules/rewards.md; owner, 27 Dec 2026).
--
-- Two new tables. No existing table, column or row is changed. An older image ignores both, and a rollback
-- leaves them unused.
--
-- Row security: "GamificationPointsReview" has the `tenant_scope` policy, enabled but not forced (as 0214).
-- "PlatformSettings" belongs to the platform and holds no workspace data.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---- Platform: settings for every workspace ----------------------------------------------------------------

create table if not exists public."PlatformSettings" (
  id text primary key default 'platform' check (id = 'platform'),
  -- false: nothing in the CRM or on its sign-in page mentions the help centre. Its address keeps working.
  "helpCentreVisible" boolean not null default true,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);
insert into public."PlatformSettings" (id) values ('platform') on conflict (id) do nothing;

-- ---- Rewards: points above "Manager review above" ----------------------------------------------------------

create table if not exists public."GamificationPointsReview" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- Who earned the points.
  "userId" text not null references public."User"(id) on delete cascade,
  "gamificationRuleId" text references public."GamificationRule"(id) on delete set null,
  -- The rule's name when the points were earned: the rule can be renamed or deleted while they wait.
  "ruleName" text not null,
  "points" integer not null check ("points" > 0),
  "sourceEntityType" text,
  "sourceEntityId" text,
  "triggerEvent" text,
  "status" text not null default 'PENDING' check ("status" in ('PENDING', 'APPROVED', 'REJECTED')),
  "note" text check (char_length("note") <= 500),
  "reviewedBy" text references public."User"(id) on delete set null,
  "reviewedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  check (("status" = 'PENDING') = ("reviewedAt" is null))
);
create index if not exists "GamificationPointsReview_waiting" on public."GamificationPointsReview" ("tenantId", "status", "createdAt" desc);
create index if not exists "GamificationPointsReview_user" on public."GamificationPointsReview" ("tenantId", "userId", "createdAt" desc);
-- The same event for the same record waits once, however often it is reported.
create unique index if not exists "GamificationPointsReview_once" on public."GamificationPointsReview" ("tenantId", "userId", "gamificationRuleId", "sourceEntityType", "sourceEntityId", "triggerEvent") where "status" = 'PENDING';

-- ---- Row security and grants -----------------------------------------------------------------------------

do $$
begin
  alter table public."GamificationPointsReview" enable row level security;
  drop policy if exists tenant_scope on public."GamificationPointsReview";
  create policy tenant_scope on public."GamificationPointsReview" using ("tenantId" = nullif(current_setting('app.tenant_id', true), '')) with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  -- Every workspace reads the platform's settings; only the platform's own code writes them.
  alter table public."PlatformSettings" enable row level security;
  drop policy if exists tenant_scope on public."PlatformSettings";
  create policy tenant_scope on public."PlatformSettings" for select using (true);
  revoke all on public."GamificationPointsReview", public."PlatformSettings" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."GamificationPointsReview" to crm_app;
    grant select, insert, update on public."PlatformSettings" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."GamificationPointsReview", public."PlatformSettings" from comm_service;
  end if;
end $$;
