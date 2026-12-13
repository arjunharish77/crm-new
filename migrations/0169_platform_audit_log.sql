-- B21: durable platform-wide audit trail (docs/communications-phase-0/B21_PLATFORM_AUDIT_DESIGN.md
-- section 5, owner decisions 2026-12-13: no hash chain, keep everything, view only).
-- Additive. One append-only table written by src/lib/server/platform-audit.ts in the caller's own
-- transaction, plus a trigger that records every change to "PlatformAdmin" membership.
--
-- Append-only is enforced in the database: UPDATE, DELETE and TRUNCATE raise, and the triggers are
-- ENABLE ALWAYS so session_replication_role = replica does not skip them. The insert trigger stamps
-- the database time and the inserting role, so callers cannot backdate a row or hide which role
-- wrote it. The migration runner revokes UPDATE/DELETE/TRUNCATE from the app role after its blanket
-- grant (scripts/db-migrate-local.js). A superuser can still drop or disable the triggers until the
-- crm_app hardening release; that residual risk is recorded in the B21 contract.
--
-- No foreign keys: the audit must outlive user hard deletion and tenant offboarding.
-- All functions are SECURITY INVOKER with a fixed search_path, and EXECUTE is revoked from PUBLIC
-- (trigger firing does not need EXECUTE), so the B06 callable-definer guard is unaffected.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."PlatformAuditLog" (
  id text primary key,
  "occurredAt" timestamptz not null default clock_timestamp(),
  "actorType" text not null
    check ("actorType" in ('PLATFORM_ADMIN', 'USER', 'ANONYMOUS', 'SYSTEM', 'BOOTSTRAP', 'DATABASE')),
  "actorUserId" text,
  "actorPlatformAdminId" text,
  "actorLabel" text check (char_length("actorLabel") <= 200),
  channel text not null check (channel in ('HTTP', 'CLI', 'JOB', 'SETUP', 'SQL')),
  action text not null check (action ~ '^[A-Z][A-Z0-9_]{2,79}$'),
  outcome text not null default 'SUCCEEDED' check (outcome in ('SUCCEEDED', 'DENIED', 'FAILED')),
  "targetType" text not null check ("targetType" ~ '^[A-Z][A-Z0-9_]{1,79}$'),
  "targetId" text check (char_length("targetId") <= 200),
  "targetTenantId" text check (char_length("targetTenantId") <= 200),
  reason text check (char_length(reason) <= 2000),
  before jsonb check (before is null or pg_column_size(before) <= 16384),
  after jsonb check (after is null or pg_column_size(after) <= 16384),
  metadata jsonb check (metadata is null or pg_column_size(metadata) <= 8192),
  "requestId" text check (char_length("requestId") <= 200),
  "sourceIp" text check (char_length("sourceIp") <= 64),
  "dbRole" text not null default current_user,
  "schemaVersion" smallint not null default 1,
  -- A person actor always names the user; a non-person actor never does.
  constraint "PlatformAuditLog_actor_user_check" check (
    case when "actorType" in ('PLATFORM_ADMIN', 'USER', 'BOOTSTRAP') then "actorUserId" is not null
         else "actorUserId" is null end
  )
);

create index if not exists "PlatformAuditLog_occurred_idx" on public."PlatformAuditLog" ("occurredAt" desc, id desc);
create index if not exists "PlatformAuditLog_tenant_idx" on public."PlatformAuditLog" ("targetTenantId", "occurredAt" desc, id desc) where "targetTenantId" is not null;
create index if not exists "PlatformAuditLog_actor_idx" on public."PlatformAuditLog" ("actorUserId", "occurredAt" desc, id desc) where "actorUserId" is not null;
create index if not exists "PlatformAuditLog_action_idx" on public."PlatformAuditLog" (action, "occurredAt" desc, id desc);

-- 1. Insert stamp: the database clock and the inserting role, whatever the caller sent.
create or replace function public.platform_audit_stamp() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  new."occurredAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

-- 2. Append-only: no update, delete or truncate through any role the triggers apply to.
create or replace function public.platform_audit_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  raise exception 'PLATFORM_AUDIT_APPEND_ONLY: platform audit rows cannot be changed or removed (%)', tg_op
    using errcode = '42501';
end $$;

drop trigger if exists platform_audit_stamp on public."PlatformAuditLog";
create trigger platform_audit_stamp before insert on public."PlatformAuditLog"
  for each row execute function public.platform_audit_stamp();
drop trigger if exists platform_audit_no_change on public."PlatformAuditLog";
create trigger platform_audit_no_change before update or delete on public."PlatformAuditLog"
  for each row execute function public.platform_audit_append_only();
drop trigger if exists platform_audit_no_truncate on public."PlatformAuditLog";
create trigger platform_audit_no_truncate before truncate on public."PlatformAuditLog"
  for each statement execute function public.platform_audit_append_only();
alter table public."PlatformAuditLog" enable always trigger platform_audit_stamp;
alter table public."PlatformAuditLog" enable always trigger platform_audit_no_change;
alter table public."PlatformAuditLog" enable always trigger platform_audit_no_truncate;

-- 3. Platform membership changes, including direct SQL and scripts/ensure-platform-admin.js.
-- Only the first-admin setup is attributed to a person: it sets app.audit_actor_type = BOOTSTRAP
-- and app.user_id to the new admin, inside its own transaction. Everything else is DATABASE / SQL
-- with the session user as label. Updates that change none of the audited columns are skipped.
create or replace function public.platform_admin_membership_audit() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  claimed_type text := nullif(current_setting('app.audit_actor_type', true), '');
  claimed_user text := nullif(current_setting('app.user_id', true), '');
  subject_user text := case when tg_op = 'DELETE' then old."userId" else new."userId" end;
  is_bootstrap boolean;
begin
  if tg_op = 'UPDATE' and (old."userId", old."isActive", old."canImpersonate", old.permissions)
     is not distinct from (new."userId", new."isActive", new."canImpersonate", new.permissions) then
    return null;
  end if;
  is_bootstrap := tg_op = 'INSERT' and claimed_type = 'BOOTSTRAP' and claimed_user is not null and claimed_user = subject_user;
  insert into public."PlatformAuditLog"
    (id, "actorType", "actorUserId", "actorLabel", channel, action, "targetType", "targetId", before, after, metadata)
  values (
    gen_random_uuid()::text,
    case when is_bootstrap then 'BOOTSTRAP' else 'DATABASE' end,
    case when is_bootstrap then claimed_user end,
    case when is_bootstrap then null else left(session_user::text, 200) end,
    case when is_bootstrap then 'SETUP' else 'SQL' end,
    'PLATFORM_ADMIN_MEMBERSHIP_CHANGED',
    'PLATFORM_ADMIN',
    case when tg_op = 'DELETE' then old.id else new.id end,
    case when tg_op = 'INSERT' then null else jsonb_build_object('userId', old."userId", 'isActive', old."isActive", 'canImpersonate', old."canImpersonate", 'permissions', old.permissions) end,
    case when tg_op = 'DELETE' then null else jsonb_build_object('userId', new."userId", 'isActive', new."isActive", 'canImpersonate', new."canImpersonate", 'permissions', new.permissions) end,
    jsonb_build_object('operation', tg_op)
  );
  return null;
end $$;

drop trigger if exists platform_admin_membership_audit on public."PlatformAdmin";
create trigger platform_admin_membership_audit after insert or update or delete on public."PlatformAdmin"
  for each row execute function public.platform_admin_membership_audit();
alter table public."PlatformAdmin" enable always trigger platform_admin_membership_audit;

revoke all on function public.platform_audit_stamp() from public;
revoke all on function public.platform_audit_append_only() from public;
revoke all on function public.platform_admin_membership_audit() from public;

-- Row security: enabled, not forced, so the owner/legacy path writes global rows. The restricted
-- tenant runtime role (INSERT grant only, given explicitly at the hardening release) may insert
-- only a platform-admin row about its own current target workspace and can never read the table.
alter table public."PlatformAuditLog" enable row level security;
drop policy if exists platform_audit_tenant_insert on public."PlatformAuditLog";
create policy platform_audit_tenant_insert on public."PlatformAuditLog" for insert
  with check (
    "targetTenantId" = nullif(current_setting('app.tenant_id', true), '')
    and "actorType" = 'PLATFORM_ADMIN'
  );
