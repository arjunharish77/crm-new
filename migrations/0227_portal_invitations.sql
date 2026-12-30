-- Portals: the link of a portal, sent to somebody from their lead (docs/crm/PORTALS_2_PLAN.md, decision 14;
-- owner, 30 Dec 2026).
--
-- "PortalInvitation": which lead got a link to which portal, and until when it works. The link lets the person ask for
-- a sign-in code at the address the CRM has for them, without typing it. It signs nobody in, and nothing about the
-- person can be read with it. Only a hash of the link's secret part is kept.
-- One new table, no existing one is changed. An older image ignores it.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).

set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."PortalInvitation" (
  "id" text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "leadId" text not null,
  "tokenHash" text not null unique,
  "channels" text[] not null default '{}',
  "createdBy" text,
  "createdByName" text,
  "createdAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  "openedAt" timestamptz,
  "usedAt" timestamptz,
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalInvitation_lead" on public."PortalInvitation" ("tenantId", "leadId", "createdAt" desc);
create index if not exists "PortalInvitation_portal" on public."PortalInvitation" ("tenantId", "portalId");
create index if not exists "PortalInvitation_expires" on public."PortalInvitation" ("expiresAt");

do $$
begin
  alter table public."PortalInvitation" enable row level security;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'PortalInvitation' and policyname = 'tenant_scope') then
    create policy tenant_scope on public."PortalInvitation" using ("tenantId" = nullif(current_setting('app.tenant_id', true), '')) with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  end if;
  revoke all on public."PortalInvitation" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."PortalInvitation" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."PortalInvitation" from comm_service;
  end if;
end $$;
