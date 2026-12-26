-- Recycle bin for deleted leads and opportunities (owner decision, 23 Dec 2026: kept for 30 days,
-- admins restore, then gone for good).
--
--   "RecycleBinItem"  one row per deleted record. "snapshot" is the record as it was, the rows the
--                     database deletes along with it (list memberships, stage history...) and the ids
--                     of the rows that only lose their link to it (activities, form entries...).
--                     The record itself is really deleted, so no list, report or send has to know
--                     about the bin. Written and read by src/lib/server/recycle-bin.ts only.
--
-- One new table, so an older image keeps working and a rollback leaves it unused. Nothing to bring
-- over: records deleted before this were not kept.
--
-- Row security: the `tenant_scope` policy, enabled but not forced (as 0210). Grants: crm_app when it
-- exists; nothing to comm_service or PUBLIC. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."RecycleBinItem" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "recordType" text not null check ("recordType" in ('LEAD', 'OPPORTUNITY')),
  "recordId" text not null,
  name text not null default '',
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  "deletedBy" text references public."User"(id) on delete set null,
  "deletedAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  unique ("tenantId", "recordType", "recordId")
);
create index if not exists "RecycleBinItem_tenant_deleted" on public."RecycleBinItem" ("tenantId", "deletedAt" desc, id);
create index if not exists "RecycleBinItem_expires" on public."RecycleBinItem" ("expiresAt");

alter table public."RecycleBinItem" enable row level security;
drop policy if exists tenant_scope on public."RecycleBinItem";
create policy tenant_scope on public."RecycleBinItem"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
revoke all on public."RecycleBinItem" from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."RecycleBinItem" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."RecycleBinItem" from comm_service;
  end if;
end $$;
