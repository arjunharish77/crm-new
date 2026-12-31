-- Alerts on a phone or in the browser when the CRM isn't open (docs/crm/FIRST_CONTACT_PLAN.md, decision 10; owner,
-- 31 Dec 2026).
--
-- "PushKey": the key pair the CRM signs its alerts with, made by the CRM itself on first use. One row for the whole
-- installation; the private half is sealed (secret-encryption.ts). No workspace can read it: only the CRM as the system.
-- "PushDevice": a browser where somebody switched alerts on: the address of its push service, its keys (sealed), and
-- which kinds of news it gets. The address is the browser maker's own; only a hash of it is searched for.
-- Two new tables, no existing one is changed. An older image ignores them.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."PushKey" (
  id text primary key check (id = 'web'),
  "publicKey" text not null,
  "privateKey" jsonb not null,
  "createdAt" timestamptz not null default now()
);
alter table public."PushKey" enable row level security;
revoke all on public."PushKey" from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_app') then revoke all on public."PushKey" from crm_app; end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then revoke all on public."PushKey" from comm_service; end if;
end $$;

create table if not exists public."PushDevice" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "endpointHash" text not null unique,
  "subscription" jsonb not null,
  -- "Chrome on Android", for the person's own list.
  "name" text not null check (length("name") between 1 and 80),
  "kinds" text[] not null default '{}',
  "lastSentAt" timestamptz,
  "failures" integer not null default 0 check ("failures" >= 0),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create index if not exists "PushDevice_user" on public."PushDevice" ("tenantId", "userId");

do $$
declare t text;
begin
  foreach t in array array['PushDevice']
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
