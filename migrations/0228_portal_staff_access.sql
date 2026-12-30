-- Portals: what staff do on somebody's part of a portal (docs/crm/PORTALS_2_PLAN.md, decisions 14 to 16;
-- owner, 30 Dec 2026).
--
-- "PortalAccess": one row per link an admin makes for somebody to sign in without a code (SIGN_IN), and per time a
-- staff member looks at the portal as that person (VIEW) or fills in one submission for them (FILL). Only hashes of
-- the tokens are kept. A staff session lives here and never in "PortalSession", so it can't be taken for the person's.
-- "PortalSession"."origin" and "PortalConsent"."origin": that a sign-in, and what was agreed to in it, began with such
-- a link and who made it, or that staff gave it. Empty: the person signed in with a code, as every row until now.
-- "PortalSubmission"."staffAnswers": which answers staff filled in, by question: who and when, never the answer.
-- One new table; the new columns change no existing row. An older image ignores all of it.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."PortalAccess" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "isTest" boolean not null default false,
  "kind" text not null check ("kind" in ('SIGN_IN', 'VIEW', 'FILL')),
  -- FILL: the only one this session may touch. VIEW: the one it was opened from.
  "submissionId" text,
  -- The token in the address. Works once.
  "tokenHash" text not null unique,
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  "revokedAt" timestamptz,
  -- The staff session that began with it.
  "sessionHash" text unique,
  "sessionExpiresAt" timestamptz,
  "sessionEndedAt" timestamptz,
  "createdBy" text not null,
  "createdByName" text not null default '',
  "createdAt" timestamptz not null default now(),
  check ("kind" <> 'FILL' or "submissionId" is not null),
  check ("kind" <> 'SIGN_IN' or "sessionHash" is null),
  check (("sessionHash" is null) = ("sessionExpiresAt" is null)),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id) on delete cascade
);
-- One sign-in link at a time, also when two admins make one in the same moment.
create unique index if not exists "PortalAccess_one_link" on public."PortalAccess" ("accountId") where "kind" = 'SIGN_IN' and "usedAt" is null and "revokedAt" is null;
create index if not exists "PortalAccess_account" on public."PortalAccess" ("tenantId", "accountId", "createdAt" desc);
create index if not exists "PortalAccess_submission" on public."PortalAccess" ("tenantId", "submissionId") where "submissionId" is not null;
create index if not exists "PortalAccess_portal" on public."PortalAccess" ("tenantId", "portalId");
create index if not exists "PortalAccess_expiry" on public."PortalAccess" ("expiresAt");

-- { "kind": "LINK" | "STAFF", "id": the row above, "userId", "userName" }
alter table public."PortalSession" add column if not exists "origin" jsonb;
alter table public."PortalConsent" add column if not exists "origin" jsonb;
-- { question: { "id": user, "name", "at" } }
alter table public."PortalSubmission" add column if not exists "staffAnswers" jsonb not null default '{}'::jsonb;

do $$
begin
  alter table public."PortalAccess" enable row level security;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'PortalAccess' and policyname = 'tenant_scope') then
    create policy tenant_scope on public."PortalAccess" using ("tenantId" = nullif(current_setting('app.tenant_id', true), '')) with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  end if;
  revoke all on public."PortalAccess" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."PortalAccess" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."PortalAccess" from comm_service;
  end if;
end $$;
