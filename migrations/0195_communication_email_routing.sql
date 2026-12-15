-- Communications P2 WP-N (docs/communications-p2/P2_PLAN.md §5 WP-N, §7.10, §8 M2-6, §9; owner decision
-- Q14 = (a)): the per-workspace email route, from the legacy B10 path (the workspace's own SMTP/HTTP email
-- connector) to the Communications (SES) intent path.
--
--   "TenantEmailRouting"  one row per workspace; a missing row means LEGACY (today's behaviour).
--     LEGACY      every email goes through the B10 worker and the workspace's email connector.
--     SES_CANARY  a configurable fraction of recipients (canaryPercent), and/or chosen users
--                 (canaryUserIds) and/or chosen legacy sources (canarySources), go through the
--                 Communications intent path (dispatcher COMM_SERVICE); everything else stays LEGACY.
--     SES         every new email goes through the intent path. The legacy email connector stays
--                 available as a rollback until legacyRollbackUntil (= sesSince + 14 days, Q14).
--     BLOCKED     on SES, rollback window over: the legacy email connector can't be used for new email
--                 (refused with LEGACY_EMAIL_CONNECTOR_BLOCKED). Final: no transition out.
--   WhatsApp and SMS connectors are never affected by any state.
--
-- The route is decided once per message when the message is written (P0 invariant 3: a message is never
-- owned by two workers). A rollback changes only new messages.
--
-- Transitions (enforced by the trigger below as well as in src/lib/communication-routing/email-routing.ts):
--   LEGACY -> SES_CANARY;  SES_CANARY -> SES | LEGACY;  SES -> LEGACY (only before legacyRollbackUntil)
--   | BLOCKED (only at or after legacyRollbackUntil);  BLOCKED -> nothing.
-- Each state change bumps "version" by exactly one. The Super Admin action and the daily expiry job are
-- audited in PlatformAuditLog (B21) in the same transaction (src/lib/server/comm-email-routing.ts).
--
-- Additive only: one new table, one trigger function, one policy and explicit grants. No existing table,
-- grant or policy changes. No role, password or LOGIN. Not append-only (state moves forward and back), so
-- it is not in the hardening append-only lists.
--
-- Row security: enabled AND forced, SELECT-only tenant policy on app.tenant_id: the restricted tenant
-- runtime login reads its own workspace's route at enqueue and can't change it. Writes happen only on the
-- owner path (BYPASSRLS app login: the Super Admin action and the daily job).
-- Grants: PUBLIC nothing; crm_app (when it exists) SELECT, INSERT, UPDATE explicitly; comm_service nothing.
--
-- Timeouts as 0165-0188. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."TenantEmailRouting" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "state" text not null default 'LEGACY' check ("state" in ('LEGACY', 'SES_CANARY', 'SES', 'BLOCKED')),
  "canaryPercent" integer not null default 0 check ("canaryPercent" between 0 and 100),
  "canaryUserIds" text[] not null default '{}'::text[] check (cardinality("canaryUserIds") <= 50),
  "canarySources" text[] not null default '{}'::text[] check ("canarySources" <@ array[
    'MANUAL', 'AI_ASSISTANT', 'CASE_MACRO', 'AUTOMATION', 'CASE_AUTO_ACK', 'CASE_AUTOMATION_RESPONSE',
    'CASE_SURVEY', 'REPORT_SCHEDULE', 'REPORT_EMAIL_DELIVERY', 'OTHER']::text[]),
  "marketingPurposeKey" text not null default 'newsletter' check ("marketingPurposeKey" ~ '^[a-z][a-z0-9_]{1,39}$'),
  "canaryStartedAt" timestamptz,
  "sesSince" timestamptz,
  "legacyRollbackUntil" timestamptz,
  "blockedAt" timestamptz,
  "lastRollbackAt" timestamptz,
  "lastChangeReason" text check ("lastChangeReason" is null or char_length("lastChangeReason") <= 1000),
  "version" integer not null default 0 check ("version" >= 0),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "TenantEmailRouting_state_shape" check (
    ("state" = 'LEGACY' and "sesSince" is null and "legacyRollbackUntil" is null and "blockedAt" is null)
    or ("state" = 'SES_CANARY' and "canaryStartedAt" is not null and "sesSince" is null and "legacyRollbackUntil" is null and "blockedAt" is null)
    or ("state" = 'SES' and "sesSince" is not null and "legacyRollbackUntil" is not null and "legacyRollbackUntil" > "sesSince" and "blockedAt" is null)
    or ("state" = 'BLOCKED' and "sesSince" is not null and "legacyRollbackUntil" is not null and "blockedAt" is not null and "blockedAt" >= "legacyRollbackUntil"))
);
create index if not exists "TenantEmailRouting_rollback_due"
  on public."TenantEmailRouting" ("legacyRollbackUntil") where "state" = 'SES';

create or replace function public.comm_email_routing_transition() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  if tg_op = 'INSERT' then
    if new."state" not in ('LEGACY', 'SES_CANARY') then
      raise exception 'EMAIL_ROUTING_TRANSITION_INVALID: a new route starts at LEGACY or SES_CANARY' using errcode = '23514';
    end if;
    return new;
  end if;
  if new."tenantId" is distinct from old."tenantId" then
    raise exception 'EMAIL_ROUTING_TRANSITION_INVALID: the workspace never changes' using errcode = '23514';
  end if;
  if new."state" is distinct from old."state" then
    if not (
      (old."state" = 'LEGACY' and new."state" = 'SES_CANARY')
      or (old."state" = 'SES_CANARY' and new."state" in ('SES', 'LEGACY'))
      or (old."state" = 'SES' and new."state" = 'LEGACY' and now() < old."legacyRollbackUntil")
      or (old."state" = 'SES' and new."state" = 'BLOCKED' and now() >= old."legacyRollbackUntil")
    ) then
      raise exception 'EMAIL_ROUTING_TRANSITION_INVALID: % -> % is not allowed', old."state", new."state" using errcode = '23514';
    end if;
    if new."version" <> old."version" + 1 then
      raise exception 'EMAIL_ROUTING_VERSION_INVALID: a state change bumps the version by one' using errcode = '23514';
    end if;
  elsif old."state" = 'BLOCKED' and (new."sesSince", new."legacyRollbackUntil", new."blockedAt") is distinct from (old."sesSince", old."legacyRollbackUntil", old."blockedAt") then
    raise exception 'EMAIL_ROUTING_TRANSITION_INVALID: a blocked route is final' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function public.comm_email_routing_transition() from public;

drop trigger if exists comm_email_routing_transition on public."TenantEmailRouting";
create trigger comm_email_routing_transition before insert or update on public."TenantEmailRouting"
  for each row execute function public.comm_email_routing_transition();
alter table public."TenantEmailRouting" enable always trigger comm_email_routing_transition;

-- Row security (forced): the tenant runtime login may read its own workspace's route, nothing else.
alter table public."TenantEmailRouting" enable row level security;
alter table public."TenantEmailRouting" force row level security;
drop policy if exists tenant_select on public."TenantEmailRouting";
create policy tenant_select on public."TenantEmailRouting" for select
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

-- Explicit grants.
revoke all on table public."TenantEmailRouting" from public;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'crm_app') then
    execute 'grant select, insert, update on table public."TenantEmailRouting" to crm_app';
  end if;
end $$;

comment on table public."TenantEmailRouting" is 'P2 WP-N: per-workspace email route (LEGACY -> SES_CANARY -> SES -> BLOCKED after the 14-day legacy rollback window, Q14). Missing row = LEGACY. WhatsApp/SMS never affected. Changed only by a Super Admin (audited) or the daily rollback-expiry job.';
