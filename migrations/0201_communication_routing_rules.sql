-- Communications P3 WP-3J: email routing rules (docs/communications-p3/P3_PLAN.md §5 WP-3J, §6.14, §7 M3-5;
-- spec §14 "Routing"). Order at resolve time (src/lib/communication-senders/resolve.ts): an explicitly selected
-- authorised sender wins (a refused explicit choice never falls back); otherwise the FIRST active rule in
-- priority order whose categories include the message's and whose conditions match; otherwise the permitted
-- default for the category (P2 WP-G); otherwise SENDER_REQUIRED. A rule's sender passes every WP-G check at
-- resolve time (status, permission for the actor, category, verified undrifted domain, Reply-To); a refused
-- rule sender blocks the send (never a later rule, never the default).
--
--   "CommunicationRoutingRule"         one row per rule: channel, priority (unique per workspace and channel
--                                      among live rules; DEFERRABLE so a reorder can swap priorities in one
--                                      transaction; NULL once archived), categories, conditions (the CRM's
--                                      condition-builder shape, {conditions:[...], conditionLogic}), the shared
--                                      sender (tenant-composite FK), status ACTIVE / DISABLED / ARCHIVED (final),
--                                      fallbackPolicy (reserved for P5: only NONE), version.
--                                      The trigger sets version = 1 on insert and bumps it by exactly one on
--                                      every change of what the rule does; the client never chooses it.
--   "CommunicationRoutingRuleVersion"  APPEND-ONLY: the full rule as of each version, written by the trigger
--                                      in the same statement (so every version a message names exists).
--   "CommunicationOutbox"              "routingRuleId", "routingRuleVersion", "routingReason" on each message
--                                      (EXPLICIT_CHOICE, RULE_MATCHED, DEFAULT_NO_RULES, DEFAULT_NO_MATCH).
--                                      The check is NOT VALID (old rows are not scanned), like 0186/0200.
--   "MarketingCampaignVersion"         "channelStrategy" (hook for P5; only EMAIL accepted in P3).
--
-- Channel hooks: the channel column accepts EMAIL / WHATSAPP / SMS and fallbackPolicy NONE / CONFIRMED_FAILURE,
-- but two named P3 constraints keep both at EMAIL / NONE until P5 drops them (no schema rewrite needed).
--
-- Row security: both new tables enabled AND forced, the `tenant_scope` policy on app.tenant_id (as 0196).
-- Grants: PUBLIC nothing; crm_app (when it exists) SELECT, INSERT, UPDATE on the rules and SELECT, INSERT on
-- the versions; comm_service nothing. "CommunicationRoutingRuleVersion" is in the four append-only hardening
-- lists (db-migrate-local.js, harden-db-roles.sql, check-db-roles.sql, db-restricted-login-smoke.ts).
-- Release: apply 0201 before the CRM image that writes the outbox routing columns.
--
-- Additive and idempotent. No role, password or LOGIN. Timeouts as 0165-0200. The runner applies this file in
-- one transaction. Works when run by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ---------------------------------------------------------------------------------------------
-- 1. Rules.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationRoutingRule" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "channel" text not null default 'EMAIL',
  "name" text not null,
  "description" text,
  "priority" integer,
  "categories" text[] not null,
  "conditions" jsonb not null default '{"conditions": [], "conditionLogic": "AND"}'::jsonb,
  "senderId" text not null,
  "fallbackPolicy" text not null default 'NONE',
  "status" text not null default 'ACTIVE',
  "version" integer not null default 1,
  "createdBy" text,
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "archivedAt" timestamptz,
  constraint "CommunicationRoutingRule_tenant_id_key" unique ("tenantId", "id"),
  constraint "CommunicationRoutingRule_sender_fk" foreign key ("tenantId", "senderId")
    references public."SenderIdentity" ("tenantId", id),
  constraint "CommunicationRoutingRule_priority_key" unique ("tenantId", "channel", "priority") deferrable initially deferred,
  constraint "CommunicationRoutingRule_channel_values" check ("channel" in ('EMAIL', 'WHATSAPP', 'SMS')),
  constraint "CommunicationRoutingRule_fallback_values" check ("fallbackPolicy" in ('NONE', 'CONFIRMED_FAILURE')),
  constraint "CommunicationRoutingRule_status_values" check ("status" in ('ACTIVE', 'DISABLED', 'ARCHIVED')),
  constraint "CommunicationRoutingRule_name_check" check (char_length(btrim("name")) between 1 and 100 and "name" !~ '[[:cntrl:]]'),
  constraint "CommunicationRoutingRule_description_check" check ("description" is null or char_length("description") <= 500),
  constraint "CommunicationRoutingRule_priority_shape" check (("status" = 'ARCHIVED') = ("priority" is null) and ("priority" is null or "priority" between 1 and 1000000)),
  constraint "CommunicationRoutingRule_archived_shape" check (("status" = 'ARCHIVED') = ("archivedAt" is not null)),
  constraint "CommunicationRoutingRule_categories_check" check (
    cardinality("categories") between 1 and 3
    and "categories" <@ array['TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING']::text[]),
  constraint "CommunicationRoutingRule_conditions_check" check (
    jsonb_typeof("conditions") = 'object'
    and pg_column_size("conditions") <= 16384
    and jsonb_typeof("conditions"->'conditions') = 'array'
    and jsonb_array_length("conditions"->'conditions') <= 20
    and ("conditions"->>'conditionLogic') in ('AND', 'OR')),
  constraint "CommunicationRoutingRule_version_check" check ("version" >= 1)
);
-- P3: email only and no fallback (hooks for P5, which drops these two constraints).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'CommunicationRoutingRule_p3_email_only' and conrelid = 'public."CommunicationRoutingRule"'::regclass) then
    alter table public."CommunicationRoutingRule" add constraint "CommunicationRoutingRule_p3_email_only" check ("channel" = 'EMAIL');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'CommunicationRoutingRule_p3_no_fallback' and conrelid = 'public."CommunicationRoutingRule"'::regclass) then
    alter table public."CommunicationRoutingRule" add constraint "CommunicationRoutingRule_p3_no_fallback" check ("fallbackPolicy" = 'NONE');
  end if;
end $$;
create index if not exists "CommunicationRoutingRule_active_idx"
  on public."CommunicationRoutingRule" ("tenantId", "channel", "priority") where "status" = 'ACTIVE';
create index if not exists "CommunicationRoutingRule_sender_idx"
  on public."CommunicationRoutingRule" ("tenantId", "senderId") where "status" <> 'ARCHIVED';

-- ---------------------------------------------------------------------------------------------
-- 2. Versions (append-only).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationRoutingRuleVersion" (
  "id" text primary key default gen_random_uuid()::text,
  -- No own FK to "Tenant": rows go only with their rule (the rule's FK cascades from the workspace).
  "tenantId" text not null,
  "ruleId" text not null,
  "version" integer not null check ("version" >= 1),
  "channel" text not null,
  "name" text not null,
  "description" text,
  "priority" integer,
  "categories" text[] not null,
  "conditions" jsonb not null,
  "senderId" text not null,
  "fallbackPolicy" text not null,
  "status" text not null,
  "changedBy" text,
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationRoutingRuleVersion_rule_fk" foreign key ("tenantId", "ruleId")
    references public."CommunicationRoutingRule" ("tenantId", id) on delete cascade,
  constraint "CommunicationRoutingRuleVersion_key" unique ("tenantId", "ruleId", "version")
);

create or replace function public.comm_routing_rule_version_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'ROUTING_RULE_VERSION_IMMUTABLE' using errcode = '42501';
  end if;
  -- Deleted only by the cascade of a workspace removal (the rule itself is never deleted, only archived).
  if exists (select 1 from public."CommunicationRoutingRule" r where r."tenantId" = old."tenantId" and r.id = old."ruleId") then
    raise exception 'ROUTING_RULE_VERSION_IMMUTABLE' using errcode = '42501';
  end if;
  return old;
end $$;
revoke all on function public.comm_routing_rule_version_append_only() from public;

drop trigger if exists comm_routing_rule_version_append_only on public."CommunicationRoutingRuleVersion";
create trigger comm_routing_rule_version_append_only before update or delete on public."CommunicationRoutingRuleVersion"
  for each row execute function public.comm_routing_rule_version_append_only();
alter table public."CommunicationRoutingRuleVersion" enable always trigger comm_routing_rule_version_append_only;

-- ---------------------------------------------------------------------------------------------
-- 3. The guarded rule row: immutable identity, ARCHIVED final, the version bump, a live SHARED sender.
-- ---------------------------------------------------------------------------------------------
create or replace function public.comm_routing_rule_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  changed boolean;
begin
  if tg_op = 'DELETE' then
    -- Rules are archived, never deleted (messages name them); only a workspace removal cascades.
    if exists (select 1 from public."Tenant" t where t.id = old."tenantId") then
      raise exception 'ROUTING_RULE_ARCHIVE_ONLY' using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    new."version" := 1;
    if new."status" = 'ARCHIVED' then
      raise exception 'ROUTING_RULE_ARCHIVED' using errcode = '23514';
    end if;
  else
    if new.id is distinct from old.id or new."tenantId" is distinct from old."tenantId" or new."channel" is distinct from old."channel"
       or new."createdAt" is distinct from old."createdAt" or new."createdBy" is distinct from old."createdBy" then
      raise exception 'ROUTING_RULE_IMMUTABLE' using errcode = '42501';
    end if;
    if old."status" = 'ARCHIVED' then
      raise exception 'ROUTING_RULE_ARCHIVED' using errcode = '42501';
    end if;
    changed := new."name" is distinct from old."name" or new."description" is distinct from old."description"
      or new."priority" is distinct from old."priority" or new."categories" is distinct from old."categories"
      or new."conditions" is distinct from old."conditions" or new."senderId" is distinct from old."senderId"
      or new."fallbackPolicy" is distinct from old."fallbackPolicy" or new."status" is distinct from old."status";
    -- The version is the database's: +1 for every change of what the rule does, unchanged otherwise.
    new."version" := case when changed then old."version" + 1 else old."version" end;
  end if;
  -- A rule chooses a live SHARED Communications sender of its own workspace (never a personal or legacy one).
  if new."status" = 'ACTIVE' and (tg_op = 'INSERT' or new."senderId" is distinct from old."senderId" or old."status" <> 'ACTIVE') then
    if not exists (select 1 from public."SenderIdentity" s
                    where s."tenantId" = new."tenantId" and s.id = new."senderId" and s."kind" = 'SHARED' and s."status" <> 'ARCHIVED') then
      raise exception 'ROUTING_SENDER_NOT_SHARED' using errcode = '23514';
    end if;
  elsif tg_op = 'INSERT' or new."senderId" is distinct from old."senderId" then
    if not exists (select 1 from public."SenderIdentity" s
                    where s."tenantId" = new."tenantId" and s.id = new."senderId" and s."kind" = 'SHARED') then
      raise exception 'ROUTING_SENDER_NOT_SHARED' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.comm_routing_rule_guard() from public;

-- Every version is recorded in the same statement that creates it.
create or replace function public.comm_routing_rule_record_version() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' or new."version" <> old."version" then
    insert into public."CommunicationRoutingRuleVersion"
      ("tenantId", "ruleId", "version", "channel", "name", "description", "priority", "categories", "conditions", "senderId", "fallbackPolicy", "status", "changedBy")
    values (new."tenantId", new.id, new."version", new."channel", new."name", new."description", new."priority", new."categories", new."conditions",
            new."senderId", new."fallbackPolicy", new."status", coalesce(new."updatedBy", new."createdBy"));
  end if;
  return null;
end $$;
revoke all on function public.comm_routing_rule_record_version() from public;

drop trigger if exists comm_routing_rule_guard on public."CommunicationRoutingRule";
create trigger comm_routing_rule_guard before insert or update or delete on public."CommunicationRoutingRule"
  for each row execute function public.comm_routing_rule_guard();
alter table public."CommunicationRoutingRule" enable always trigger comm_routing_rule_guard;
drop trigger if exists comm_routing_rule_record_version on public."CommunicationRoutingRule";
create trigger comm_routing_rule_record_version after insert or update on public."CommunicationRoutingRule"
  for each row execute function public.comm_routing_rule_record_version();
alter table public."CommunicationRoutingRule" enable always trigger comm_routing_rule_record_version;

-- ---------------------------------------------------------------------------------------------
-- 4. The routing decision on each message.
-- ---------------------------------------------------------------------------------------------
alter table public."CommunicationOutbox"
  add column if not exists "routingRuleId" text,
  add column if not exists "routingRuleVersion" integer,
  add column if not exists "routingReason" text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'CommunicationOutbox_routing_check' and conrelid = 'public."CommunicationOutbox"'::regclass) then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_routing_check" check (
      ("routingReason" is null or "routingReason" in ('EXPLICIT_CHOICE', 'RULE_MATCHED', 'DEFAULT_NO_RULES', 'DEFAULT_NO_MATCH'))
      and (("routingRuleId" is null) = ("routingRuleVersion" is null))
      and (("routingRuleId" is not null) = ("routingReason" is not distinct from 'RULE_MATCHED'))
      and ("routingRuleId" is null or char_length("routingRuleId") <= 128)
      and ("routingRuleVersion" is null or "routingRuleVersion" >= 1)
    ) not valid;
  end if;
end $$;
create index if not exists "CommunicationOutbox_routing_rule_idx"
  on public."CommunicationOutbox" ("tenantId", "routingRuleId", "routingRuleVersion") where "routingRuleId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 5. Campaign versions: the channel strategy hook (P5); EMAIL only in P3. A constant default adds no rewrite.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaignVersion" add column if not exists "channelStrategy" text not null default 'EMAIL';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignVersion_channel_strategy_values' and conrelid = 'public."MarketingCampaignVersion"'::regclass) then
    alter table public."MarketingCampaignVersion" add constraint "MarketingCampaignVersion_channel_strategy_values"
      check ("channelStrategy" in ('EMAIL', 'WHATSAPP', 'ALL_ELIGIBLE', 'PREFERRED_CHANNEL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignVersion_channel_strategy_p3' and conrelid = 'public."MarketingCampaignVersion"'::regclass) then
    alter table public."MarketingCampaignVersion" add constraint "MarketingCampaignVersion_channel_strategy_p3" check ("channelStrategy" = 'EMAIL');
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 6. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  r record;
  tables constant text[] := array['CommunicationRoutingRule', 'CommunicationRoutingRuleVersion'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      if t = 'CommunicationRoutingRule' then
        execute format('grant select, insert, update on public.%I to crm_app', t);
      else
        execute format('grant select, insert on public.%I to crm_app', t);
      end if;
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
  -- The version history stays append-only for every grantee but the owner (the hardening lists keep it so).
  for r in
    select distinct g.grantee from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'CommunicationRoutingRuleVersion'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."CommunicationRoutingRuleVersion" from %I', r.grantee);
  end loop;
end $$;

comment on table public."CommunicationRoutingRule" is 'P3 WP-3J: ordered tenant email routing rules (first match wins after an explicit authorised choice; then the permitted default; else SENDER_REQUIRED). Version bumped by the trigger; archived, never deleted.';
comment on table public."CommunicationRoutingRuleVersion" is 'P3 WP-3J: append-only history of every routing rule version (written by the rule trigger).';
comment on column public."CommunicationOutbox"."routingReason" is 'P3 WP-3J: why this sender: EXPLICIT_CHOICE, RULE_MATCHED (with routingRuleId/routingRuleVersion), DEFAULT_NO_RULES or DEFAULT_NO_MATCH.';
comment on column public."MarketingCampaignVersion"."channelStrategy" is 'P3 WP-3J: channel strategy hook (P5); only EMAIL is accepted in P3.';
