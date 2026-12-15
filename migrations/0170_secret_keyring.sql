-- G5: credential storage and rotation (docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md
-- §3.3 and §3.5; owner decisions Q1 = A, Q2 = C, Q5 = A). Additive: two platform tables.
--
-- "SecretKeyCheck" is the key-check canary: one sealed copy of a fixed, public constant per
-- master-key id (v2 seal, purpose key_check, platform scope; the reserved id 'legacyv1' holds a v1
-- seal under the legacy key). Web and worker create the row for a key the first time they start
-- with it and refuse to start in production when a key no longer opens its row, so a mistyped or
-- regenerated key is caught before anything is written under it. The weekly restore test opens it
-- from the restored database to prove the live keyring matches the backup. It holds no secret.
-- Rows are never changed (a replaced canary would defeat it); removing a retired key's row is allowed.
--
-- "SecretAccess" is the secret access log: reveals, service lookups, decrypt failures and hourly
-- counts of in-process use. Rows never hold a secret, a ciphertext or a header value. Append-only
-- in the database like "PlatformAuditLog" (0169): UPDATE, DELETE and TRUNCATE raise, the triggers
-- are ENABLE ALWAYS so session_replication_role = replica does not skip them, and the insert
-- trigger stamps the database time and the inserting role. The migration runner must revoke
-- UPDATE/DELETE/TRUNCATE on it from the app role after its blanket grant (scripts/db-migrate-local.js).
--
-- No foreign keys: the log must outlive tenant offboarding and user deletion (as 0169).
-- All functions are SECURITY INVOKER with a fixed search_path and EXECUTE revoked from PUBLIC.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."SecretKeyCheck" (
  "keyId" text primary key check ("keyId" ~ '^[a-z0-9]{2,16}$'),
  ciphertext text not null check (ciphertext ~ '^v[12]:' and char_length(ciphertext) <= 1000),
  "createdAt" timestamptz not null default clock_timestamp()
);

create table if not exists public."SecretAccess" (
  id text primary key,
  "recordedAt" timestamptz not null default clock_timestamp(),
  -- null = platform scope (a platform account's TOTP seed, the canary)
  "tenantId" text check (char_length("tenantId") <= 200),
  "credentialRef" text check ("credentialRef" ~ '^credref:[a-z_]+:[A-Za-z0-9._-]{1,160}$'),
  purpose text not null check (purpose ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$' and char_length(purpose) <= 80),
  "keyId" text check ("keyId" ~ '^[a-z0-9]{2,16}$'),
  "principalKind" text not null check ("principalKind" in ('user', 'web', 'worker', 'comm_service', 'job')),
  "principalId" text check (char_length("principalId") <= 200 and "principalId" !~ '^v[0-9]+:'),
  action text not null check (action in ('REVEAL', 'RESOLVE', 'DECRYPT_USE', 'DECRYPT_FAILED')),
  "errorCode" text check ("errorCode" in ('SECRET_DECRYPT_FAILED', 'SECRET_KEY_RETIRED')),
  count integer not null default 1 check (count > 0),
  "firstAt" timestamptz not null,
  "lastAt" timestamptz not null,
  -- DECRYPT_USE only: the hour the counts belong to (sum the rows of one hour for its total).
  "periodStart" timestamptz,
  "requestId" text check (char_length("requestId") <= 200 and "requestId" !~ '^v[0-9]+:'),
  "claimId" text check (char_length("claimId") <= 200),
  "dbRole" text not null default current_user,
  constraint "SecretAccess_window_check" check ("lastAt" >= "firstAt"),
  constraint "SecretAccess_failure_code_check" check ((action = 'DECRYPT_FAILED') = ("errorCode" is not null)),
  constraint "SecretAccess_period_check" check ((action = 'DECRYPT_USE') = ("periodStart" is not null)),
  constraint "SecretAccess_user_check" check (action <> 'REVEAL' or ("principalKind" = 'user' and "principalId" is not null))
);

create index if not exists "SecretAccess_recorded_idx" on public."SecretAccess" ("recordedAt" desc, id desc);
create index if not exists "SecretAccess_tenant_idx" on public."SecretAccess" ("tenantId", "recordedAt" desc, id desc) where "tenantId" is not null;
create index if not exists "SecretAccess_ref_idx" on public."SecretAccess" ("credentialRef", "recordedAt" desc) where "credentialRef" is not null;
create index if not exists "SecretAccess_action_idx" on public."SecretAccess" (action, "recordedAt" desc);

-- 1. Insert stamp: the database clock and the inserting role, whatever the caller sent.
create or replace function public.secret_access_stamp() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  new."recordedAt" := clock_timestamp();
  new."dbRole" := current_user;
  return new;
end $$;

-- 2. Append-only log.
create or replace function public.secret_access_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  raise exception 'SECRET_ACCESS_APPEND_ONLY: secret access rows cannot be changed or removed (%)', tg_op
    using errcode = '42501';
end $$;

-- 3. The canary is never rewritten.
create or replace function public.secret_key_check_immutable() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  raise exception 'SECRET_KEY_CHECK_IMMUTABLE: a key-check row cannot be changed (%)', tg_op
    using errcode = '42501';
end $$;

drop trigger if exists secret_access_stamp on public."SecretAccess";
create trigger secret_access_stamp before insert on public."SecretAccess"
  for each row execute function public.secret_access_stamp();
drop trigger if exists secret_access_no_change on public."SecretAccess";
create trigger secret_access_no_change before update or delete on public."SecretAccess"
  for each row execute function public.secret_access_append_only();
drop trigger if exists secret_access_no_truncate on public."SecretAccess";
create trigger secret_access_no_truncate before truncate on public."SecretAccess"
  for each statement execute function public.secret_access_append_only();
alter table public."SecretAccess" enable always trigger secret_access_stamp;
alter table public."SecretAccess" enable always trigger secret_access_no_change;
alter table public."SecretAccess" enable always trigger secret_access_no_truncate;

drop trigger if exists secret_key_check_no_update on public."SecretKeyCheck";
create trigger secret_key_check_no_update before update on public."SecretKeyCheck"
  for each row execute function public.secret_key_check_immutable();
alter table public."SecretKeyCheck" enable always trigger secret_key_check_no_update;

revoke all on function public.secret_access_stamp() from public;
revoke all on function public.secret_access_append_only() from public;
revoke all on function public.secret_key_check_immutable() from public;

-- Row security: enabled, not forced, so the owner path (the crypto module's flush, platform
-- admins) writes and reads every row. A restricted tenant runtime role may read only its current
-- workspace's rows and may insert only a person's REVEAL row for that workspace (a reveal written
-- inside the caller's own transaction). It gets no UPDATE/DELETE grant, and the triggers refuse
-- them anyway. "SecretKeyCheck" has no policy: only the owner path reads or writes it.
alter table public."SecretAccess" enable row level security;
drop policy if exists secret_access_tenant_read on public."SecretAccess";
create policy secret_access_tenant_read on public."SecretAccess" for select
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
drop policy if exists secret_access_tenant_reveal on public."SecretAccess";
create policy secret_access_tenant_reveal on public."SecretAccess" for insert
  with check (
    "tenantId" = nullif(current_setting('app.tenant_id', true), '')
    and action = 'REVEAL' and "principalKind" = 'user'
  );
alter table public."SecretKeyCheck" enable row level security;
