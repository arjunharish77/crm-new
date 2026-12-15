-- Communications P2 WP-K: sent-content snapshot metadata (docs/communications-p2/P2_PLAN.md §5 WP-K,
-- §7.7, §8 M2-6 snapshot part; spec §17; owner decisions Q13 and input I7, LEDGER 2026-12-13).
-- Additive only: one new table, two trigger functions, one policy and explicit grants. No existing
-- table, grant or policy changes. No role, password or LOGIN appears here.
--
--   "CommunicationSentSnapshot"   one row per sent message (tenant "CommunicationOutbox".id in
--                                 "messageRef"): where the exact rendered message is stored (private
--                                 app-files storage, key tenants/<tenantId>/comm-snapshots/<yyyy>/<mm>/<id>.enc),
--                                 the SHA-256 and size of the PLAINTEXT canonical document, the G5 key id
--                                 it is sealed under, and its lifecycle. The content itself is never in
--                                 PostgreSQL.
--
-- Encryption (owner decision 13 Dec): every object is sealed in the CRM before upload with the G5
-- keyring, format v2 (envelope: fresh data key per object, wrapped by the current master key), purpose
-- comm_snapshot.content, AAD bound to the workspace and the message id. "contentEncryption" = 'G5_V2' is
-- the only allowed value (nothing plaintext reaches storage); SSE-S3 stays underneath as the bucket
-- default. "contentKeyId" is the master-key id in use; the G5 rewrap job moves it (it is the only
-- stored fact allowed to change).
--
-- Lifecycle: PENDING (row written, upload not yet confirmed) -> STORED -> DELETING (retention claim)
-- -> DELETED (object deleted; row kept as the record of what was sent and when it was purged).
-- "expiresAt" = creation + 2 years (input I7); it may only move earlier (a workspace erase).
--
-- No foreign key to "Tenant" on purpose: a row must outlive workspace removal so the retention job
-- still deletes the object; a cascade would orphan private content in storage. A row can be deleted
-- only once its object is gone (state DELETED), so deleting rows never orphans an object either.
--
-- The stored facts (key, hash, size, owner, message, category, record link) never change after
-- insert; a trigger refuses it. State only moves forward. Attachments: the count is pinned to 0
-- until the group 5 scanner and quarantine exist (spec §17).
--
-- Row security: enabled AND forced, tenant policy on app.tenant_id (0143 shape). The restricted
-- tenant runtime login (NOBYPASSRLS) sees and writes only its workspace's rows. The retention job and
-- other cross-tenant system paths run on the owner pool, whose login has BYPASSRLS (phase B D5).
-- FORCE makes the migration owner subject to the policy too (it never reads this table at runtime).
--
-- Grants: PUBLIC gets nothing. The app login (crm_app, when it exists) gets SELECT, INSERT, UPDATE
-- explicitly; the runner's blanket grant also gives DELETE, which the trigger limits to DELETED rows.
-- The communications service role (comm_service) gets nothing: it receives content through the
-- signed claim payload, never by reading this table.
--
-- Timeouts as 0165-0179. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."CommunicationSentSnapshot" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "tenantId" text not null check ("tenantId" ~ '^[A-Za-z0-9._:-]{1,200}$'),
  "messageRef" text not null check ("messageRef" ~ '^[A-Za-z0-9._:-]{1,200}$'),
  "channel" text not null default 'EMAIL' check ("channel" = 'EMAIL'),
  -- AUTHENTICATION content is never snapshotted (spec §9, §17).
  "category" text not null check ("category" in ('SYSTEM', 'TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  "entityType" text check ("entityType" is null or "entityType" in ('LEAD', 'OPPORTUNITY')),
  "entityId" text check ("entityId" is null or "entityId" ~ '^[A-Za-z0-9._:-]{1,200}$'),
  "storageKey" text not null,
  "storageDriver" text not null check ("storageDriver" in ('local', 's3')),
  "sha256" text not null check ("sha256" ~ '^[0-9a-f]{64}$'),
  "byteSize" integer not null check ("byteSize" between 1 and 2097152),
  "formatVersion" smallint not null default 1 check ("formatVersion" = 1),
  "contentEncryption" text not null default 'G5_V2' check ("contentEncryption" = 'G5_V2'),
  "contentKeyId" text not null check ("contentKeyId" ~ '^[a-z0-9]{2,16}$'),
  "attachmentCount" integer not null default 0 check ("attachmentCount" = 0),
  "state" text not null default 'PENDING' check ("state" in ('PENDING', 'STORED', 'DELETING', 'DELETED')),
  "createdBy" text check ("createdBy" is null or char_length("createdBy") <= 200),
  "createdAt" timestamptz not null default now(),
  "storedAt" timestamptz,
  "expiresAt" timestamptz not null,
  "deleteClaimedAt" timestamptz,
  "deleteAttempts" integer not null default 0 check ("deleteAttempts" >= 0),
  "deletedAt" timestamptz,
  "lastErrorCode" text check ("lastErrorCode" is null or "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationSentSnapshot_tenant_message_key" unique ("tenantId", "messageRef"),
  constraint "CommunicationSentSnapshot_tenant_id_key" unique ("tenantId", "id"),
  constraint "CommunicationSentSnapshot_storage_key_key" unique ("storageKey"),
  constraint "CommunicationSentSnapshot_record_pair" check (("entityType" is null) = ("entityId" is null)),
  -- The key is always under the owner's own prefix and named after the row.
  constraint "CommunicationSentSnapshot_key_layout" check (
    "storageKey" ~ '^tenants/[A-Za-z0-9._:-]{1,200}/comm-snapshots/[0-9]{4}/[0-9]{2}/[A-Za-z0-9_-]{16,64}\.enc$'
    and left("storageKey", length('tenants/' || "tenantId" || '/comm-snapshots/')) = 'tenants/' || "tenantId" || '/comm-snapshots/'
    and right("storageKey", length("id") + 5) = '/' || "id" || '.enc'),
  constraint "CommunicationSentSnapshot_expiry_order" check ("expiresAt" >= "createdAt"),
  constraint "CommunicationSentSnapshot_stored_has_time" check ("state" <> 'STORED' or "storedAt" is not null),
  constraint "CommunicationSentSnapshot_deleting_has_claim" check ("state" <> 'DELETING' or "deleteClaimedAt" is not null),
  constraint "CommunicationSentSnapshot_deleted_has_time" check (("state" = 'DELETED') = ("deletedAt" is not null))
);

-- Retention scans (all cross-tenant, owner pool): due STORED rows, abandoned PENDING rows, stale claims.
create index if not exists "CommunicationSentSnapshot_due"
  on public."CommunicationSentSnapshot" ("expiresAt") where "state" = 'STORED';
create index if not exists "CommunicationSentSnapshot_pending"
  on public."CommunicationSentSnapshot" ("createdAt") where "state" = 'PENDING';
create index if not exists "CommunicationSentSnapshot_deleting"
  on public."CommunicationSentSnapshot" ("deleteClaimedAt") where "state" = 'DELETING';

-- Stored facts never change ("contentKeyId" may, for the G5 rewrap); state only moves forward; expiry
-- only moves earlier.
create or replace function public.comm_sent_snapshot_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old."state" = 'DELETED' then
      return old;
    end if;
    raise exception 'COMM_SNAPSHOT_DELETE_REFUSED: only rows whose object was deleted can be removed'
      using errcode = '42501';
  end if;
  if (new."id", new."tenantId", new."messageRef", new."channel", new."category", new."entityType", new."entityId",
      new."storageKey", new."storageDriver", new."sha256", new."byteSize", new."formatVersion",
      new."contentEncryption", new."attachmentCount", new."createdAt", new."createdBy")
     is distinct from
     (old."id", old."tenantId", old."messageRef", old."channel", old."category", old."entityType", old."entityId",
      old."storageKey", old."storageDriver", old."sha256", old."byteSize", old."formatVersion",
      old."contentEncryption", old."attachmentCount", old."createdAt", old."createdBy") then
    raise exception 'COMM_SNAPSHOT_IMMUTABLE' using errcode = '42501';
  end if;
  if new."expiresAt" > old."expiresAt" then
    raise exception 'COMM_SNAPSHOT_EXPIRY_EXTENDED' using errcode = '42501';
  end if;
  if new."state" is distinct from old."state" and not (
       (old."state" = 'PENDING' and new."state" in ('STORED', 'DELETING'))
    or (old."state" = 'STORED' and new."state" = 'DELETING')
    or (old."state" = 'DELETING' and new."state" = 'DELETED')) then
    raise exception 'COMM_SNAPSHOT_STATE_REFUSED' using errcode = '42501';
  end if;
  new."updatedAt" := clock_timestamp();
  return new;
end $$;
revoke all on function public.comm_sent_snapshot_guard() from public;

drop trigger if exists comm_sent_snapshot_guard on public."CommunicationSentSnapshot";
create trigger comm_sent_snapshot_guard before update or delete on public."CommunicationSentSnapshot"
  for each row execute function public.comm_sent_snapshot_guard();
alter table public."CommunicationSentSnapshot" enable always trigger comm_sent_snapshot_guard;

-- Truncate would drop rows whose objects still exist.
create or replace function public.comm_sent_snapshot_no_truncate() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'COMM_SNAPSHOT_TRUNCATE_REFUSED' using errcode = '42501';
end $$;
revoke all on function public.comm_sent_snapshot_no_truncate() from public;

drop trigger if exists comm_sent_snapshot_no_truncate on public."CommunicationSentSnapshot";
create trigger comm_sent_snapshot_no_truncate before truncate on public."CommunicationSentSnapshot"
  for each statement execute function public.comm_sent_snapshot_no_truncate();
alter table public."CommunicationSentSnapshot" enable always trigger comm_sent_snapshot_no_truncate;

-- Row security (forced).
alter table public."CommunicationSentSnapshot" enable row level security;
alter table public."CommunicationSentSnapshot" force row level security;
drop policy if exists tenant_scope on public."CommunicationSentSnapshot";
create policy tenant_scope on public."CommunicationSentSnapshot"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

-- Explicit grants.
revoke all on table public."CommunicationSentSnapshot" from public;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'crm_app') then
    execute 'grant select, insert, update on table public."CommunicationSentSnapshot" to crm_app';
  end if;
end $$;

comment on table public."CommunicationSentSnapshot" is 'P2 WP-K sent-content snapshot metadata: storage key, plaintext SHA-256 and size, G5 key id and lifecycle of the exact rendered message (content sealed with G5 v2 in private app-files storage, never here). Kept 2 years (input I7); deleted by the CRM retention job.';
