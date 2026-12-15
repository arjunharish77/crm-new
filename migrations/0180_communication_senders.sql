-- Communications P2 WP-G: senders (docs/communications-p2/P2_PLAN.md §5 WP-G, §7.2, §8 M2-3; spec §4,
-- §11 sender governance, §14 routing; owner decision P2 Q7 = shared + opt-in personal senders).
-- Additive only: new columns and constraints on "SenderIdentity", four new tables, two trigger
-- functions and their policies. No existing grant or policy changes. No role, password or LOGIN.
--
--   "SenderIdentity" (existing)        gains the Communications sender shape. kind NULL = a legacy
--                                      sender of the B10 provider path, unchanged. kind SHARED or
--                                      PERSONAL = a Communications (SES) sender:
--                                        * bound to one of the workspace's own domains (tenant-composite
--                                          FK) and its address must be on exactly that domain;
--                                        * "isVerified" is always false (verified comes ONLY from the
--                                          domain's SES state at send time; audit F09), no legacy
--                                          provider, never the legacy per-channel default;
--                                        * PERSONAL = the owner's own login email (checked on insert);
--                                          SHARED may not use any workspace user's login email;
--                                        * kind, address, domain and owner never change; ARCHIVED is
--                                          final (the outbox keeps referring to the row).
--   "CommunicationSenderPermission"    the roles, teams, users or automations (WORKFLOW, API) allowed
--                                      to use one SHARED sender.
--   "CommunicationSenderDefault"       the tenant default sender per channel and message category
--                                      (spec §9 categories); SHARED senders only.
--   "CommunicationSenderSettings"      per workspace: the Tenant Admin's personal-sender switch and
--                                      the categories personal senders may be used for. Missing row
--                                      = personal senders OFF.
--   "CommunicationReplyToAddress"      outside mailboxes confirmed by a signed, expiring link. Only
--                                      the SHA-256 of the token is stored, and only while PENDING.
--
-- Row security: the new tables use the CRM's tenant policy shape (0143/0173 `tenant_scope`), enabled
-- but not forced, like 0173. "SenderIdentity" keeps its existing tenant policy.
-- Grants: the app login (crm_app) receives DML on the new tables through the runner's blanket grant
-- and the owner's default privileges; this file also grants it explicitly when the role exists (the
-- restricted-login model), and the comm_service role never gets anything here.
--
-- Timeouts as 0165-0179. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. "SenderIdentity" additions.
-- ---------------------------------------------------------------------------------------------
alter table public."SenderIdentity"
  add column if not exists "kind" text,
  add column if not exists "domainId" text,
  add column if not exists "ownerUserId" text,
  add column if not exists "status" text not null default 'ACTIVE',
  add column if not exists "categories" text[] not null default '{}'::text[],
  add column if not exists "replyToAddress" text,
  add column if not exists "updatedBy" text,
  add column if not exists "archivedAt" timestamptz,
  add column if not exists "archivedBy" text;

-- Composite key for the tenant-scoped foreign keys below (as 0165 did for the provider table).
create unique index if not exists "SenderIdentity_tenant_id_key" on public."SenderIdentity" ("tenantId", id);

do $$
declare
  -- RFC 5322 dot-atom local part (no quotes, spaces or control characters) @ an A-label domain.
  addr constant text := '^[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+)*@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$';
begin
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_kind_check' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_comm_kind_check"
      check ("kind" is null or "kind" in ('SHARED', 'PERSONAL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_status_check' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_comm_status_check"
      check ("status" in ('ACTIVE', 'DISABLED', 'ARCHIVED') and (("status" = 'ARCHIVED') = ("archivedAt" is not null)));
  end if;
  -- Legacy rows (kind NULL) carry none of the new fields.
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_legacy_shape' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_comm_legacy_shape"
      check ("kind" is not null or ("domainId" is null and "ownerUserId" is null and "replyToAddress" is null and "categories" = '{}'::text[]));
  end if;
  -- Communications senders: email only, bound to a domain, never "verified" by a stored flag, no
  -- legacy provider and never the legacy per-channel default; PERSONAL <=> an owner user.
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_shape' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_comm_shape"
      check ("kind" is null or (
        channel = 'EMAIL' and "domainId" is not null and "providerConfigId" is null
        and "isVerified" = false and "isDefault" = false
        and (("kind" = 'PERSONAL') = ("ownerUserId" is not null))
        and cardinality("categories") between 1 and 3
        and "categories" <@ array['TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING']::text[]));
  end if;
  -- From name: 1-100 characters, no control characters (CR/LF header injection), no angle
  -- brackets, quotes, backslash or @ (display-name spoofing), no bidirectional overrides.
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_name' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_comm_name"
      check ("kind" is null or (char_length(btrim(name)) between 1 and 100 and name !~ '[[:cntrl:]<>"\\@]'
        and name !~ '[‪-‮⁦-⁩‎‏]'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_address' and conrelid = 'public."SenderIdentity"'::regclass) then
    execute format('alter table public."SenderIdentity" add constraint "SenderIdentity_comm_address" check ("kind" is null or (char_length(address) <= 254 and char_length(split_part(address, ''@'', 1)) <= 64 and address ~ %L))', addr);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_comm_reply_to' and conrelid = 'public."SenderIdentity"'::regclass) then
    execute format('alter table public."SenderIdentity" add constraint "SenderIdentity_comm_reply_to" check ("replyToAddress" is null or (char_length("replyToAddress") <= 254 and char_length(split_part("replyToAddress", ''@'', 1)) <= 64 and "replyToAddress" ~ %L))', addr);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_domain_fk' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_domain_fk"
      foreign key ("tenantId", "domainId") references public."CommunicationDomain" ("tenantId", id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'SenderIdentity_owner_user_fk' and conrelid = 'public."SenderIdentity"'::regclass) then
    alter table public."SenderIdentity" add constraint "SenderIdentity_owner_user_fk"
      foreign key ("ownerUserId") references public."User" (id);
  end if;
end $$;

-- One live Communications sender per address per workspace, and one live personal sender per user.
create unique index if not exists "SenderIdentity_comm_address_live"
  on public."SenderIdentity" ("tenantId", lower(address)) where "kind" is not null and "status" <> 'ARCHIVED';
create unique index if not exists "SenderIdentity_comm_personal_live"
  on public."SenderIdentity" ("tenantId", "ownerUserId") where "kind" = 'PERSONAL' and "status" <> 'ARCHIVED';
create index if not exists "SenderIdentity_comm_domain"
  on public."SenderIdentity" ("tenantId", "domainId") where "kind" is not null;

-- Guard: the address is on the bound domain; a personal sender is its owner's own login email; a
-- shared sender is never a workspace user's login email; the identity fields never change and
-- ARCHIVED is final. Codes are stable. SECURITY INVOKER: under the restricted runtime login the
-- lookups see only the current workspace's rows, which is exactly the scope checked.
create or replace function public.comm_sender_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  bound_domain text;
begin
  if tg_op = 'UPDATE' then
    if old."kind" is null and new."kind" is null then
      return new; -- legacy senders: unchanged behaviour
    end if;
    if (new."kind", new."tenantId", new.channel, new.address, new."domainId", new."ownerUserId")
       is distinct from (old."kind", old."tenantId", old.channel, old.address, old."domainId", old."ownerUserId") then
      raise exception 'SENDER_IDENTITY_IMMUTABLE' using errcode = '42501';
    end if;
    if old."status" = 'ARCHIVED' and new."status" <> 'ARCHIVED' then
      raise exception 'SENDER_ARCHIVED' using errcode = '42501';
    end if;
    return new;
  end if;
  if new."kind" is null then
    return new;
  end if;
  select d.domain into bound_domain from public."CommunicationDomain" d
   where d."tenantId" = new."tenantId" and d.id = new."domainId";
  if bound_domain is null or pg_catalog.split_part(new.address, '@', 2) <> bound_domain then
    raise exception 'SENDER_DOMAIN_MISMATCH' using errcode = '23514';
  end if;
  if new."kind" = 'PERSONAL' then
    if not exists (select 1 from public."User" u
                    where u.id = new."ownerUserId" and u."tenantId" = new."tenantId" and u."deletedAt" is null
                      and pg_catalog.lower(u.email) = pg_catalog.lower(new.address)) then
      raise exception 'SENDER_NOT_OWN_ADDRESS' using errcode = '42501';
    end if;
  elsif exists (select 1 from public."User" u
                 where u."tenantId" = new."tenantId" and u."deletedAt" is null
                   and pg_catalog.lower(u.email) = pg_catalog.lower(new.address)) then
    raise exception 'SENDER_ADDRESS_BELONGS_TO_USER' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.comm_sender_guard() from public;

drop trigger if exists comm_sender_guard on public."SenderIdentity";
create trigger comm_sender_guard before insert or update on public."SenderIdentity"
  for each row execute function public.comm_sender_guard();
alter table public."SenderIdentity" enable always trigger comm_sender_guard;

-- ---------------------------------------------------------------------------------------------
-- 2. Who may use a shared sender.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSenderPermission" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "senderId" text not null,
  "principalType" text not null check ("principalType" in ('ROLE', 'TEAM', 'USER', 'AUTOMATION')),
  "principalId" text not null check (char_length("principalId") between 1 and 64),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationSenderPermission_automation" check ("principalType" <> 'AUTOMATION' or "principalId" in ('WORKFLOW', 'API')),
  constraint "CommunicationSenderPermission_sender_fk" foreign key ("tenantId", "senderId")
    references public."SenderIdentity" ("tenantId", id) on delete cascade,
  constraint "CommunicationSenderPermission_key" unique ("tenantId", "senderId", "principalType", "principalId")
);
create index if not exists "CommunicationSenderPermission_principal"
  on public."CommunicationSenderPermission" ("tenantId", "principalType", "principalId");

-- ---------------------------------------------------------------------------------------------
-- 3. Defaults per channel and category (spec §14: the permitted configured default).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSenderDefault" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "channel" text not null check ("channel" = 'EMAIL'),
  "category" text not null check ("category" in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  "senderId" text not null,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "channel", "category"),
  constraint "CommunicationSenderDefault_sender_fk" foreign key ("tenantId", "senderId")
    references public."SenderIdentity" ("tenantId", id) on delete cascade
);

-- Permissions and defaults point only at a live SHARED sender (a personal sender is never shared
-- and never a workspace default; nobody sends as another user).
create or replace function public.comm_sender_shared_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public."SenderIdentity" s
                  where s."tenantId" = new."tenantId" and s.id = new."senderId"
                    and s."kind" = 'SHARED' and s."status" <> 'ARCHIVED') then
    raise exception 'SENDER_NOT_SHARED' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function public.comm_sender_shared_only() from public;

drop trigger if exists comm_sender_permission_shared_only on public."CommunicationSenderPermission";
create trigger comm_sender_permission_shared_only before insert or update on public."CommunicationSenderPermission"
  for each row execute function public.comm_sender_shared_only();
alter table public."CommunicationSenderPermission" enable always trigger comm_sender_permission_shared_only;
drop trigger if exists comm_sender_default_shared_only on public."CommunicationSenderDefault";
create trigger comm_sender_default_shared_only before insert or update on public."CommunicationSenderDefault"
  for each row execute function public.comm_sender_shared_only();
alter table public."CommunicationSenderDefault" enable always trigger comm_sender_default_shared_only;

-- ---------------------------------------------------------------------------------------------
-- 4. Personal-sender switch (missing row = OFF).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSenderSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "personalSendersEnabled" boolean not null default false,
  "personalSenderCategories" text[] not null default array['TRANSACTIONAL', 'BUSINESS_COMMUNICATION']::text[]
    check (cardinality("personalSenderCategories") between 1 and 3
           and "personalSenderCategories" <@ array['TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING']::text[]),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- 5. Reply-To mailboxes outside the workspace's verified domains.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationReplyToAddress" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "address" text not null check (char_length("address") <= 254 and "address" ~ '^[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&''*+/=?^_`{|}~-]+)*@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  "state" text not null default 'PENDING' check ("state" in ('PENDING', 'CONFIRMED', 'EXPIRED', 'REVOKED')),
  -- SHA-256 (hex) of the confirmation token while PENDING; the token itself is never stored.
  "tokenHash" text check ("tokenHash" is null or "tokenHash" ~ '^[0-9a-f]{64}$'),
  "tokenExpiresAt" timestamptz,
  "requestCount" integer not null default 1 check ("requestCount" between 1 and 1000),
  "lastRequestedAt" timestamptz not null default now(),
  "requestedBy" text not null,
  "confirmedAt" timestamptz,
  "revokedAt" timestamptz,
  "revokedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationReplyToAddress_pending_has_token" check ("state" <> 'PENDING' or ("tokenHash" is not null and "tokenExpiresAt" is not null)),
  constraint "CommunicationReplyToAddress_token_only_pending" check ("state" = 'PENDING' or "tokenHash" is null),
  constraint "CommunicationReplyToAddress_confirmed_has_time" check ("state" <> 'CONFIRMED' or "confirmedAt" is not null),
  constraint "CommunicationReplyToAddress_revoked_has_time" check (("state" = 'REVOKED') = ("revokedAt" is not null)),
  constraint "CommunicationReplyToAddress_tenant_id_key" unique ("tenantId", "id")
);
create unique index if not exists "CommunicationReplyToAddress_live"
  on public."CommunicationReplyToAddress" ("tenantId", lower("address")) where "state" in ('PENDING', 'CONFIRMED');
create unique index if not exists "CommunicationReplyToAddress_token"
  on public."CommunicationReplyToAddress" ("tokenHash") where "tokenHash" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  tables constant text[] := array['CommunicationSenderPermission', 'CommunicationSenderDefault',
                                  'CommunicationSenderSettings', 'CommunicationReplyToAddress'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

comment on table public."CommunicationSenderPermission" is 'P2 WP-G: roles, teams, users or automations (WORKFLOW, API) allowed to use one SHARED Communications sender.';
comment on table public."CommunicationSenderDefault" is 'P2 WP-G: the tenant default SHARED sender per channel and message category (spec §14).';
comment on table public."CommunicationSenderSettings" is 'P2 WP-G: personal-sender switch per workspace (owner decision Q7). Missing row = OFF.';
comment on table public."CommunicationReplyToAddress" is 'P2 WP-G: outside Reply-To mailboxes confirmed by a signed, expiring link. Only the token hash is stored, only while PENDING.';
