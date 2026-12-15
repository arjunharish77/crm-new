-- Communications P1 WP-2 (docs/communications-p1/P1_PLAN.md §6 M-A and M-B; p1-1 task P1-1.4;
-- owner-approved G2 design docs/communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md §3, §4.1, §8).
-- Additive only; no existing table, grant or policy changes.
--
-- M-A  Schema `comm`, owned by the migration login (crm_app before the restricted-login release,
--      crm_owner after it). It holds only what the communications service writes: append-only
--      attempts, attempt results and provider events, plus its heartbeat. Every table has FORCE row
--      security; the policies allow SELECT and INSERT only (and UPDATE of a heartbeat row), so not
--      even the owner can change or delete an attempt, a result or an event. Triggers refuse
--      UPDATE/DELETE/TRUNCATE on the intake tables too and are ENABLE ALWAYS (session_replication_role
--      = replica does not skip them). The insert triggers stamp the database time and inserting role.
--
--      THE `comm_service` ROLE IS NOT CREATED HERE (owner decision: migrations run as crm_owner after
--      the restricted-login release, which has no CREATEROLE). It is created by the reviewed ops SQL
--      deploy/vps/sql/comm-service-role.sql, run as crm_admin (deploy/vps/scripts/comm-service-role.sh).
--      Its grants live in ONE place, public.comm_admin_grant_service_role(text), so the two orders
--      both converge to the same state:
--        * role created first  -> this migration (and any later migration that adds a `comm` table)
--                                 applies the grants when it runs;
--        * migration first     -> the ops SQL calls the same function after creating the role.
--      The function refuses a role with any elevated attribute, INHERIT, or a membership. A group role
--      was rejected: the service role is NOINHERIT (G2 §3), so it could not use a group's privileges
--      without SET ROLE, and creating the group would need CREATEROLE as well.
--      The CRM app login gets USAGE on `comm` and SELECT on its tables through
--      public.comm_admin_grant_crm_reader(text) (applied here to crm_app when that role exists; the
--      ops SQL re-applies it after the restricted-login release, which creates a new crm_app).
--      Foreign keys to the public intent tables are checked as the referenced table's owner, so the
--      service needs no right in schema public.
-- M-B  public."CommServiceNonce": the durable replay store for signed service requests (G2 §8). CRM
--      only; row security on with no policy.
--
-- Timeouts as 0165-0170. The runner applies this file in one transaction.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create schema if not exists comm;
revoke all on schema comm from public;
comment on schema comm is 'Communications service intake (P1 WP-2). Append-only; written by the comm_service role only through the grants in public.comm_admin_grant_service_role(text).';

-- ---------------------------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------------------------
-- One row BEFORE every provider call (P0 §2 invariant 4). Exactly one target: a tenant message
-- (composite key, so the tenant can't be mislabelled) or a platform intent.
create table if not exists comm.attempt (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  scope text not null check (scope in ('TENANT', 'PLATFORM')),
  "tenantId" text check (char_length("tenantId") <= 64),
  "outboxId" text check (char_length("outboxId") <= 64),
  "platformIntentId" text references public."PlatformMessageIntent"(id),
  "claimId" text not null check ("claimId" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "claimGeneration" integer not null check ("claimGeneration" >= 1),
  "attemptNumber" integer not null check ("attemptNumber" between 1 and 100),
  provider text not null default 'SES' check (provider ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  "providerAccount" text not null check ("providerAccount" ~ '^[A-Za-z0-9._:-]{1,64}$'),
  "providerRegion" text not null check ("providerRegion" ~ '^[a-z0-9-]{2,32}$'),
  "configurationSet" text check ("configurationSet" ~ '^[A-Za-z0-9_-]{1,64}$'),
  "correlationId" text not null check ("correlationId" ~ '^[A-Za-z0-9._:-]{8,128}$'),
  "startedAt" timestamptz not null,
  "recordedAt" timestamptz not null default clock_timestamp(),
  "dbRole" text not null default current_user,
  constraint attempt_target_check check (
    (scope = 'TENANT' and "tenantId" is not null and "outboxId" is not null and "platformIntentId" is null)
    or (scope = 'PLATFORM' and "tenantId" is null and "outboxId" is null and "platformIntentId" is not null)
  ),
  constraint attempt_outbox_fkey foreign key ("tenantId", "outboxId") references public."CommunicationOutbox"("tenantId", id),
  constraint attempt_claim_number_key unique ("claimId", "claimGeneration", "attemptNumber"),
  constraint attempt_correlation_key unique ("correlationId")
);
create index if not exists attempt_outbox_idx on comm.attempt ("outboxId") where "outboxId" is not null;
create index if not exists attempt_platform_intent_idx on comm.attempt ("platformIntentId") where "platformIntentId" is not null;

-- One row AFTER the provider call, before the CRM is told (E5). The CRM trusts this row, not the
-- HTTP body of the outcome report.
create table if not exists comm.attempt_result (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  "attemptId" text not null unique references comm.attempt(id),
  outcome text not null check (outcome in ('ACCEPTED', 'REJECTED', 'TRANSIENT', 'UNKNOWN_ACCEPTANCE')),
  "providerMessageId" text check ("providerMessageId" ~ '^[A-Za-z0-9._@<>=+-]{1,200}$'),
  "errorCode" text check ("errorCode" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  "retryAfterSeconds" integer check ("retryAfterSeconds" between 0 and 86400),
  "finishedAt" timestamptz not null,
  "recordedAt" timestamptz not null default clock_timestamp(),
  "dbRole" text not null default current_user,
  -- Acceptance always names the provider message; nothing else claims one.
  constraint attempt_result_acceptance_check check ((outcome = 'ACCEPTED') = ("providerMessageId" is not null)),
  constraint attempt_result_error_check check ((outcome = 'ACCEPTED') = ("errorCode" is null)),
  constraint attempt_result_retry_check check ("retryAfterSeconds" is null or outcome = 'TRANSIENT')
);
create index if not exists attempt_result_provider_message_idx on comm.attempt_result ("providerMessageId") where "providerMessageId" is not null;

-- Verified, normalized, redacted provider events (SES via SNS -> SQS). Committed before the SQS
-- message is deleted; transport redelivery (same SNS MessageId) and duplicate publishes (same
-- canonical fingerprint) are unique violations, so a replay is a no-op. Never a plaintext address.
create table if not exists comm.provider_event_inbox (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  source text not null check (source in ('SES_SQS')),
  "transportKey" text not null check (char_length("transportKey") between 1 and 200),
  "eventFingerprint" text not null check ("eventFingerprint" ~ '^[a-f0-9]{64}$'),
  "providerAccount" text not null check ("providerAccount" ~ '^[A-Za-z0-9._:-]{1,64}$'),
  "providerRegion" text not null check ("providerRegion" ~ '^[a-z0-9-]{2,32}$'),
  "configurationSet" text check ("configurationSet" ~ '^[A-Za-z0-9_-]{1,64}$'),
  "providerMessageId" text not null check ("providerMessageId" ~ '^[A-Za-z0-9._@<>=+-]{1,200}$'),
  "eventType" text not null check ("eventType" in ('SEND', 'DELIVERY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'DELIVERY_DELAY', 'RENDERING_FAILURE')),
  "bounceType" text check ("bounceType" in ('PERMANENT', 'TRANSIENT', 'UNDETERMINED')),
  "occurredAt" timestamptz not null,
  "receivedAt" timestamptz not null,
  "recipientHash" text not null check ("recipientHash" ~ '^[a-f0-9]{64}$'),
  "recipientDomain" text not null check ("recipientDomain" ~ '^[a-z0-9.-]{1,253}$'),
  -- Simulator traffic is identified by the database, not trusted from the writer (D09, T06).
  "isSimulator" boolean not null,
  tags jsonb not null default '{}'::jsonb check (jsonb_typeof(tags) = 'object' and pg_column_size(tags) <= 4096),
  "redactedPayload" jsonb not null check (jsonb_typeof("redactedPayload") = 'object' and pg_column_size("redactedPayload") <= 16384),
  "schemaVersion" smallint not null default 1 check ("schemaVersion" between 1 and 100),
  "recordedAt" timestamptz not null default clock_timestamp(),
  "dbRole" text not null default current_user,
  constraint provider_event_bounce_check check (("eventType" = 'BOUNCE') = ("bounceType" is not null)),
  constraint provider_event_simulator_check check ("isSimulator" = ("recipientDomain" = 'simulator.amazonses.com')),
  constraint provider_event_transport_key unique (source, "transportKey"),
  constraint provider_event_fingerprint_key unique (source, "eventFingerprint")
);
create index if not exists provider_event_message_idx on comm.provider_event_inbox ("providerMessageId");
create index if not exists provider_event_recorded_idx on comm.provider_event_inbox ("recordedAt", id);

-- One row per service worker; upserted.
create table if not exists comm.service_heartbeat (
  worker text primary key check (worker ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  "seenAt" timestamptz not null default clock_timestamp(),
  "queueAgesMs" jsonb not null default '{}'::jsonb check (jsonb_typeof("queueAgesMs") = 'object' and pg_column_size("queueAgesMs") <= 4096),
  version text check (char_length(version) <= 64),
  "dbRole" text not null default current_user
);

-- ---------------------------------------------------------------------------------------------
-- Triggers: database time and role on every insert; intake rows are never changed or removed.
-- SECURITY INVOKER with a fixed search_path; EXECUTE revoked from PUBLIC (firing needs none).
-- ---------------------------------------------------------------------------------------------
create or replace function comm.stamp_recorded() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  new."recordedAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

create or replace function comm.stamp_heartbeat() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.worker is distinct from old.worker then
    raise exception 'COMM_HEARTBEAT_WORKER_IMMUTABLE' using errcode = '42501';
  end if;
  new."seenAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

create or replace function comm.append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'COMM_APPEND_ONLY: % rows cannot be changed or removed (%)', tg_table_name, tg_op
    using errcode = '42501';
end $$;

do $$
declare
  t text;
begin
  foreach t in array array['attempt', 'attempt_result', 'provider_event_inbox'] loop
    execute format('drop trigger if exists comm_stamp on comm.%I', t);
    execute format('create trigger comm_stamp before insert on comm.%I for each row execute function comm.stamp_recorded()', t);
    execute format('drop trigger if exists comm_no_change on comm.%I', t);
    execute format('create trigger comm_no_change before update or delete on comm.%I for each row execute function comm.append_only()', t);
    execute format('drop trigger if exists comm_no_truncate on comm.%I', t);
    execute format('create trigger comm_no_truncate before truncate on comm.%I for each statement execute function comm.append_only()', t);
    execute format('alter table comm.%I enable always trigger comm_stamp', t);
    execute format('alter table comm.%I enable always trigger comm_no_change', t);
    execute format('alter table comm.%I enable always trigger comm_no_truncate', t);
  end loop;
end $$;
drop trigger if exists comm_stamp on comm.service_heartbeat;
create trigger comm_stamp before insert or update on comm.service_heartbeat
  for each row execute function comm.stamp_heartbeat();
alter table comm.service_heartbeat enable always trigger comm_stamp;

revoke all on function comm.stamp_recorded() from public;
revoke all on function comm.stamp_heartbeat() from public;
revoke all on function comm.append_only() from public;

-- ---------------------------------------------------------------------------------------------
-- Row security: FORCE (applies to the owner too), SELECT/INSERT only; UPDATE only on heartbeats.
-- The policies are for PUBLIC: table privileges decide who may use them, and with no UPDATE or
-- DELETE policy nobody subject to row security can change intake rows even if granted.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['attempt', 'attempt_result', 'provider_event_inbox', 'service_heartbeat'] loop
    execute format('alter table comm.%I enable row level security', t);
    execute format('alter table comm.%I force row level security', t);
    execute format('drop policy if exists comm_read on comm.%I', t);
    execute format('create policy comm_read on comm.%I for select using (true)', t);
    execute format('drop policy if exists comm_append on comm.%I', t);
    execute format('create policy comm_append on comm.%I for insert with check (true)', t);
  end loop;
end $$;
drop policy if exists comm_heartbeat_update on comm.service_heartbeat;
create policy comm_heartbeat_update on comm.service_heartbeat for update using (true) with check (true);

-- ---------------------------------------------------------------------------------------------
-- Foreign keys from the WP-4 public tables to the inbox (0171 left them out: `comm` didn't exist).
-- ---------------------------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationEventProjection"'::regclass and conname = 'CommunicationEventProjection_inbox_fkey') then
    alter table public."CommunicationEventProjection" add constraint "CommunicationEventProjection_inbox_fkey"
      foreign key ("inboxId") references comm.provider_event_inbox(id);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public."PlatformEmailSuppression"'::regclass and conname = 'PlatformEmailSuppression_source_inbox_fkey') then
    alter table public."PlatformEmailSuppression" add constraint "PlatformEmailSuppression_source_inbox_fkey"
      foreign key ("sourceInboxId") references comm.provider_event_inbox(id);
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- M-B. Durable nonce store for signed service requests (formats as comm-service-signature.ts).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommServiceNonce" (
  "keyId" text not null check ("keyId" ~ '^[A-Za-z0-9_-]{1,32}$'),
  nonce text not null check (nonce ~ '^[A-Za-z0-9_-]{16,64}$'),
  "expiresAt" timestamptz not null,
  "createdAt" timestamptz not null default now(),
  primary key ("keyId", nonce)
);
create index if not exists "CommServiceNonce_expires_idx" on public."CommServiceNonce" ("expiresAt");
alter table public."CommServiceNonce" enable row level security;

-- ---------------------------------------------------------------------------------------------
-- The single source of the `comm` grants. Called by this migration (when the roles exist) and by
-- deploy/vps/sql/comm-service-role.sql. A later migration that adds a `comm` table replaces these
-- functions with the extended list and calls them again the same way. Both converge: they revoke
-- everything the role holds in `comm` and grant exactly the list.
-- ---------------------------------------------------------------------------------------------
create or replace function public.comm_admin_grant_service_role(service_role text) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  r record;
begin
  if service_role is null or service_role !~ '^[a-z_][a-z0-9_]{0,62}$' then
    raise exception 'COMM_SERVICE_ROLE_INVALID: the service role name must be a lower-case identifier';
  end if;
  if service_role in (current_user::text, session_user::text, 'crm_app', 'crm_owner', 'crm_admin', 'crm_bootstrap', 'postgres', 'public') then
    raise exception 'COMM_SERVICE_ROLE_INVALID: % is not a communications service role', service_role;
  end if;
  select oid, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication, rolinherit into r
  from pg_roles where rolname = service_role;
  if not found then
    raise exception 'COMM_SERVICE_ROLE_MISSING: create % with deploy/vps/sql/comm-service-role.sql first', service_role;
  end if;
  -- G2 §3: NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT, no memberships.
  if r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolbypassrls or r.rolreplication or r.rolinherit then
    raise exception 'COMM_SERVICE_ROLE_UNSAFE: % must be NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT', service_role;
  end if;
  if exists (select 1 from pg_auth_members where member = r.oid or roleid = r.oid) then
    raise exception 'COMM_SERVICE_ROLE_UNSAFE: % must have no role memberships and no members', service_role;
  end if;
  if exists (select 1 from pg_shdepend where refobjid = r.oid and deptype = 'o'
             and dbid in (0, (select oid from pg_database where datname = current_database()))) then
    raise exception 'COMM_SERVICE_ROLE_UNSAFE: % must own nothing', service_role;
  end if;
  execute format('grant connect on database %I to %I', current_database(), service_role);
  execute format('revoke all on schema comm from %I', service_role);
  execute format('revoke all on all tables in schema comm from %I', service_role);
  execute format('revoke all on all sequences in schema comm from %I', service_role);
  execute format('revoke all on all functions in schema comm from %I', service_role);
  execute format('grant usage on schema comm to %I', service_role);
  execute format('grant select, insert on comm.attempt, comm.attempt_result, comm.provider_event_inbox to %I', service_role);
  execute format('grant select, insert on comm.service_heartbeat to %I', service_role);
  execute format('grant update ("seenAt", "queueAgesMs", version) on comm.service_heartbeat to %I', service_role);
end $$;

create or replace function public.comm_admin_grant_crm_reader(reader_role text) returns void
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
declare
  r record;
begin
  if reader_role is null or reader_role !~ '^[a-z_][a-z0-9_]{0,62}$' then
    raise exception 'COMM_READER_ROLE_INVALID: the CRM role name must be a lower-case identifier';
  end if;
  select oid, rolsuper into r from pg_roles where rolname = reader_role;
  if not found then
    raise exception 'COMM_READER_ROLE_MISSING: % does not exist', reader_role;
  end if;
  -- A superuser or the schema owner already reads everything; nothing to grant.
  if r.rolsuper or (select nspowner from pg_namespace where nspname = 'comm') = r.oid then
    return;
  end if;
  execute format('grant usage on schema comm to %I', reader_role);
  execute format('grant select on all tables in schema comm to %I', reader_role);
end $$;

revoke all on function public.comm_admin_grant_service_role(text) from public;
revoke all on function public.comm_admin_grant_crm_reader(text) from public;

-- Apply now when the roles already exist. A refused (unsafe) service role is reported and skipped,
-- never granted; deploy/vps/scripts/comm-service-role.sh --check shows it. Lock and other errors
-- still fail the migration.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    begin
      perform public.comm_admin_grant_service_role('comm_service');
    exception when raise_exception then
      raise warning 'comm_service grants skipped: %', sqlerrm;
    end;
  end if;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    perform public.comm_admin_grant_crm_reader('crm_app');
  end if;
end $$;
