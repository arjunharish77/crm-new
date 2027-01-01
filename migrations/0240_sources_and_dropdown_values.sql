-- Sources and dropdown options that fill themselves (owner, 1 Jan 2027; release C).
--
-- "FieldDefinition"."addNewValues": a dropdown or multi-select field takes a new value that comes from outside (API,
--   webhooks, ads, agencies, imports) into its own options. Off unless an admin switches it on.
--   "optionsFullAt": when the admins were told that the list is full.
-- "LeadSourceName": what an admin decided about a source. The list of sources itself is made from the leads, so a source
--   without a row here is simply shown. SHOWN: added by hand, offered before the first lead has it. HIDDEN: not offered.
--   JOINED: another spelling of "intoKey"; 0241 gives its leads that name.
-- "LeadSourceJoin" and "LeadSourceJoinLead": one joining of two sources and the leads it changed, so that it can be undone.
--
-- An older image works on it: it knows neither.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- First, as everything reads this table and the rest below takes a lock on "Tenant".
alter table public."FieldDefinition"
  add column if not exists "addNewValues" boolean not null default false,
  add column if not exists "optionsFullAt" timestamptz;

create table if not exists public."LeadSourceName" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- The name without outer spaces, in small letters: what makes two spellings one source.
  "key" text not null check ("key" = lower(btrim("name")) and "key" <> ''),
  "name" text not null check (length("name") <= 1000),
  "state" text not null default 'SHOWN' check ("state" in ('SHOWN', 'HIDDEN', 'JOINED')),
  "intoKey" text,
  "intoName" text check (length("intoName") <= 1000),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "key"),
  constraint "LeadSourceName_into_check" check (
    case when "state" = 'JOINED' then "intoKey" is not null and "intoName" is not null and "intoKey" = lower(btrim("intoName")) and "intoKey" <> "key"
         else "intoKey" is null and "intoName" is null end)
);
create index if not exists "LeadSourceName_into" on public."LeadSourceName" ("tenantId", "intoKey") where "intoKey" is not null;

create table if not exists public."LeadSourceJoin" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "fromKey" text not null,
  "fromName" text not null,
  "intoKey" text not null,
  "intoName" text not null,
  "leadCount" integer not null default 0,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "undoneBy" text,
  "undoneAt" timestamptz
);
create index if not exists "LeadSourceJoin_list" on public."LeadSourceJoin" ("tenantId", "createdAt" desc, id);

create table if not exists public."LeadSourceJoinLead" (
  "joinId" text not null references public."LeadSourceJoin"(id) on delete cascade,
  "leadId" text not null references public."Lead"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- As it was typed.
  "source" text not null,
  primary key ("joinId", "leadId")
);
create index if not exists "LeadSourceJoinLead_lead" on public."LeadSourceJoinLead" ("leadId");
create index if not exists "LeadSourceJoinLead_tenant" on public."LeadSourceJoinLead" ("tenantId");

do $$
declare t text;
begin
  foreach t in array array['LeadSourceName', 'LeadSourceJoin', 'LeadSourceJoinLead']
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
