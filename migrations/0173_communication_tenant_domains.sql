-- Communications P2 domain-setup slice (docs/communications-p2/P2_PLAN.md §6; p2-1-tenant-domains.md
-- §3, tasks 1.2, 1.3 and 1.6; owner decisions P2 Q1-Q6, LEDGER 2026-12-13). Migration M2-1 without
-- configuration sets (not in the slice) plus the WP-A feature key and limit (M2-2 subset).
-- Additive only: new tables, functions, triggers and policies. No existing table, grant or policy
-- changes. No role, password or LOGIN appears here.
--
--   "CommunicationDomainSettings"   per workspace: the Super Admin's switch (default OFF; a missing
--                                   row means OFF) and the domain limit (Q4; default 3, owner input I2).
--   "CommunicationSesTenant"        one SES tenant per workspace, named unnatify-prod-tenant-<opaque>;
--                                   the opaque id is random and never the CRM tenant id or slug (E2).
--   "CommunicationDomain"           desired and observed state of each client From domain (Q5), the
--                                   DKIM tokens SES returned and the verification schedule (E5).
--   "CommunicationDomainOwnership"  PLATFORM table: one owner per AWS account + region + domain,
--                                   with PLATFORM rows for unnatify.com and its mail subdomains. A
--                                   trigger refuses exact and parent/child overlaps with another
--                                   workspace or the platform (an audited Super Admin exception may
--                                   allow an overlap; never at or under a PLATFORM row).
--   "CommunicationProvisioningJob"  the durable work list the provisioner claims through the signed
--                                   CRM operations: lease + claim generation fence (as 0171).
--   "CommunicationDomainCheck"      append-only history: every provisioner report and manual
--                                   re-check, with the state change it caused.
--
-- Row security: the tenant tables use the CRM's tenant policy shape (0143 `tenant_scope`), enabled
-- but not forced, like the other CRM tenant tables, so owner-path workers (the provisioning claim,
-- the Super Admin list) keep working on the owner pool. The ownership registry is a platform table:
-- row security on with no policy (only the owner path, as 0171's platform tables).
--
-- Sending stays impossible: "CommunicationDomain".state has no ACTIVE value (P2 WP-G adds it), and
-- nothing here touches "SenderIdentity".
--
-- Timeouts as 0165-0172. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- Feature switch and limit (WP-A subset): missing row = disabled.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationDomainSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "enabled" boolean not null default false,
  "domainLimit" integer not null default 3 check ("domainLimit" between 0 and 50),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- SES tenant per workspace.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSesTenant" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "awsAccountId" text not null check ("awsAccountId" ~ '^[0-9]{12}$'),
  "region" text not null check ("region" = 'ap-south-1'),
  "opaqueId" text not null check ("opaqueId" ~ '^[a-z0-9]{12}$'),
  "sesTenantName" text not null,
  "sesTenantArn" text check ("sesTenantArn" is null or "sesTenantArn" ~ '^arn:aws:ses:ap-south-1:[0-9]{12}:tenant/'),
  "state" text not null default 'PENDING' check ("state" in ('PENDING', 'ACTIVE', 'REVIEW_REQUIRED', 'FAILED')),
  "sendingStatus" text check ("sendingStatus" is null or "sendingStatus" ~ '^[A-Z_]{1,32}$'),
  "lastReconciledAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationSesTenant_name_matches_opaque" check ("sesTenantName" = 'unnatify-prod-tenant-' || "opaqueId"),
  constraint "CommunicationSesTenant_tenant_account_region_key" unique ("tenantId", "awsAccountId", "region"),
  constraint "CommunicationSesTenant_account_region_name_key" unique ("awsAccountId", "region", "sesTenantName"),
  constraint "CommunicationSesTenant_opaque_key" unique ("opaqueId"),
  constraint "CommunicationSesTenant_tenant_id_key" unique ("tenantId", "id")
);

-- ---------------------------------------------------------------------------------------------
-- Domains.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationDomain" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "sesTenantId" text not null,
  "awsAccountId" text not null check ("awsAccountId" ~ '^[0-9]{12}$'),
  "region" text not null check ("region" = 'ap-south-1'),
  -- A-label, lowercase, no trailing dot (normalize.ts); the Unicode form is for display only.
  "domain" text not null check ("domain" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' and length("domain") <= 253),
  "displayDomain" text not null check (length("displayDomain") between 1 and 253),
  "mailFromDomain" text not null,
  "state" text not null default 'REQUESTED' check ("state" in (
    'REQUESTED', 'PROVISIONING', 'AWAITING_DNS', 'VERIFIED', 'VERIFICATION_TIMED_OUT', 'FAILED',
    'REVIEW_REQUIRED', 'DRIFTED', 'REMOVAL_REQUESTED', 'REMOVED')),
  "identityArn" text check ("identityArn" is null or "identityArn" ~ '^arn:aws:ses:ap-south-1:[0-9]{12}:identity/'),
  "dkimStatus" text check ("dkimStatus" is null or "dkimStatus" in ('PENDING', 'SUCCESS', 'FAILED', 'TEMPORARY_FAILURE', 'NOT_STARTED')),
  "dkimTokens" jsonb not null default '[]'::jsonb check (jsonb_typeof("dkimTokens") = 'array' and jsonb_array_length("dkimTokens") <= 5),
  "dkimSigningHostedZone" text check ("dkimSigningHostedZone" is null or "dkimSigningHostedZone" ~ '^[a-z0-9.-]{1,253}$'),
  "dkimSigningKeyLength" text,
  "mailFromStatus" text check ("mailFromStatus" is null or "mailFromStatus" in ('PENDING', 'SUCCESS', 'FAILED', 'TEMPORARY_FAILURE')),
  "mailFromBehavior" text,
  "associationPresent" boolean,
  "verifiedForSending" boolean not null default false,
  "driftCodes" text[] not null default '{}'::text[],
  "dnsAdvisory" jsonb,
  "dnsAdvisoryAt" timestamptz,
  "lastObservedAt" timestamptz,
  "lastCheckedAt" timestamptz,
  "lastManualCheckAt" timestamptz,
  "nextCheckAt" timestamptz,
  "checkCount" integer not null default 0 check ("checkCount" >= 0),
  "lastErrorCode" text check ("lastErrorCode" is null or "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "verificationStartedAt" timestamptz,
  "verifiedAt" timestamptz,
  "createdBy" text not null,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "removalRequestedAt" timestamptz,
  "removalRequestedBy" text,
  "removedAt" timestamptz,
  constraint "CommunicationDomain_ses_tenant_fk" foreign key ("tenantId", "sesTenantId")
    references public."CommunicationSesTenant" ("tenantId", "id") on delete cascade,
  -- MAIL FROM is a subdomain of the From domain (Q5: never the apex).
  constraint "CommunicationDomain_mail_from_subdomain" check (
    right("mailFromDomain", length("domain") + 1) = '.' || "domain"
    and "mailFromDomain" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.'
    and length("mailFromDomain") <= 253),
  constraint "CommunicationDomain_verified_has_time" check ("state" <> 'VERIFIED' or ("verifiedAt" is not null and "verifiedForSending")),
  constraint "CommunicationDomain_removal_has_time" check ("state" not in ('REMOVAL_REQUESTED', 'REMOVED') or "removalRequestedAt" is not null),
  constraint "CommunicationDomain_removed_has_time" check (("state" = 'REMOVED') = ("removedAt" is not null)),
  constraint "CommunicationDomain_tenant_id_key" unique ("tenantId", "id")
);

-- One live row per workspace and domain; a REMOVED tombstone stays for history.
create unique index if not exists "CommunicationDomain_tenant_domain_live"
  on public."CommunicationDomain" ("tenantId", "domain") where "state" <> 'REMOVED';
create index if not exists "CommunicationDomain_tenant_created"
  on public."CommunicationDomain" ("tenantId", "createdAt" desc);

-- ---------------------------------------------------------------------------------------------
-- Ownership registry (platform scope).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationDomainOwnership" (
  "awsAccountId" text not null check ("awsAccountId" ~ '^[0-9]{12}$'),
  "region" text not null check ("region" = 'ap-south-1'),
  "domain" text not null check ("domain" ~ '^[a-z0-9.-]{3,253}$'),
  "scope" text not null check ("scope" in ('TENANT', 'PLATFORM')),
  "tenantId" text references public."Tenant"(id) on delete restrict,
  "domainId" text,
  "exceptionReason" text check ("exceptionReason" is null or length(btrim("exceptionReason")) between 5 and 500),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  primary key ("awsAccountId", "region", "domain"),
  constraint "CommunicationDomainOwnership_scope_tenant" check (
    ("scope" = 'TENANT' and "tenantId" is not null and "domainId" is not null)
    or ("scope" = 'PLATFORM' and "tenantId" is null and "domainId" is null)),
  constraint "CommunicationDomainOwnership_domain_fk" foreign key ("tenantId", "domainId")
    references public."CommunicationDomain" ("tenantId", "id") on delete restrict
);
create index if not exists "CommunicationDomainOwnership_tenant"
  on public."CommunicationDomainOwnership" ("tenantId") where "tenantId" is not null;

-- Overlap guard: one global advisory lock (domain adds are rare) makes the read-then-insert check
-- race-free. Codes are stable; messages never name the other owner.
create or replace function public.comm_domain_ownership_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  conflict record;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('comm-domain-ownership'));
  if tg_op = 'UPDATE' and (new."awsAccountId", new."region", new."domain", new."scope") is distinct from
                         (old."awsAccountId", old."region", old."domain", old."scope") then
    raise exception 'DOMAIN_OWNERSHIP_IMMUTABLE' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new."tenantId" is distinct from old."tenantId" then
    raise exception 'DOMAIN_OWNERSHIP_IMMUTABLE' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    return new;
  end if;
  for conflict in
    select o."scope", o."tenantId", o."domain"
    from public."CommunicationDomainOwnership" o
    where o."awsAccountId" = new."awsAccountId" and o."region" = new."region"
      and (o."domain" = new."domain"
           or right(new."domain", length(o."domain") + 1) = '.' || o."domain"
           or right(o."domain", length(new."domain") + 1) = '.' || new."domain")
  loop
    if new."scope" = 'PLATFORM' then
      if conflict."scope" = 'TENANT' then
        raise exception 'DOMAIN_OVERLAP_ELSEWHERE' using errcode = '23514';
      end if;
      continue;
    end if;
    if conflict."scope" = 'PLATFORM' then
      -- At or under a platform domain: never, not even with an exception. A platform child of a
      -- client name (e.g. a client claiming "com") is refused by normalize.ts before it gets here.
      raise exception 'DOMAIN_PLATFORM_RESERVED' using errcode = '23514';
    end if;
    if conflict."tenantId" = new."tenantId" then
      continue; -- the same workspace may hold a parent and its child
    end if;
    if conflict."domain" = new."domain" then
      raise exception 'DOMAIN_OWNED_ELSEWHERE' using errcode = '23514';
    end if;
    if new."exceptionReason" is null then
      raise exception 'DOMAIN_OVERLAP_ELSEWHERE' using errcode = '23514';
    end if;
  end loop;
  return new;
end $$;
revoke all on function public.comm_domain_ownership_guard() from public;

drop trigger if exists comm_domain_ownership_guard on public."CommunicationDomainOwnership";
create trigger comm_domain_ownership_guard before insert or update on public."CommunicationDomainOwnership"
  for each row execute function public.comm_domain_ownership_guard();
alter table public."CommunicationDomainOwnership" enable always trigger comm_domain_ownership_guard;

-- Platform exception rows (p2-1 §3) for account 433464105528, ap-south-1 (P1 ledger AWS facts).
insert into public."CommunicationDomainOwnership" ("awsAccountId", "region", "domain", "scope", "createdBy")
values
  ('433464105528', 'ap-south-1', 'unnatify.com', 'PLATFORM', 'migration-0173'),
  ('433464105528', 'ap-south-1', 'auth.unnatify.com', 'PLATFORM', 'migration-0173'),
  ('433464105528', 'ap-south-1', 'notify.unnatify.com', 'PLATFORM', 'migration-0173'),
  ('433464105528', 'ap-south-1', 'bounce.auth.unnatify.com', 'PLATFORM', 'migration-0173'),
  ('433464105528', 'ap-south-1', 'bounce.notify.unnatify.com', 'PLATFORM', 'migration-0173')
on conflict ("awsAccountId", "region", "domain") do nothing;

-- ---------------------------------------------------------------------------------------------
-- Provisioning jobs (durable work list; lease + generation fence).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationProvisioningJob" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "domainId" text not null,
  "kind" text not null check ("kind" in ('PROVISION', 'CHECK', 'REPAIR')),
  "state" text not null default 'PENDING' check ("state" in ('PENDING', 'CLAIMED', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  "repairs" text[] not null default '{}'::text[] check ("repairs" <@ array['REASSOCIATE', 'REPUT_MAIL_FROM']::text[]),
  "attempt" integer not null default 0 check ("attempt" >= 0),
  "maxAttempts" integer not null default 8 check ("maxAttempts" between 1 and 50),
  "nextRunAt" timestamptz not null default now(),
  "claimId" text check ("claimId" is null or "claimId" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "claimGeneration" integer not null default 0 check ("claimGeneration" >= 0),
  "leaseExpiresAt" timestamptz,
  "idempotencyKey" text not null check ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{8,200}$'),
  "lastErrorCode" text check ("lastErrorCode" is null or "lastErrorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "finishedAt" timestamptz,
  constraint "CommunicationProvisioningJob_domain_fk" foreign key ("tenantId", "domainId")
    references public."CommunicationDomain" ("tenantId", "id") on delete cascade,
  constraint "CommunicationProvisioningJob_claimed_has_lease" check ("state" <> 'CLAIMED' or ("claimId" is not null and "leaseExpiresAt" is not null and "claimGeneration" >= 1)),
  constraint "CommunicationProvisioningJob_finished_has_time" check (("state" in ('SUCCEEDED', 'FAILED', 'CANCELLED')) = ("finishedAt" is not null)),
  constraint "CommunicationProvisioningJob_tenant_key" unique ("tenantId", "idempotencyKey"),
  constraint "CommunicationProvisioningJob_tenant_id_key" unique ("tenantId", "id")
);
-- Never two open jobs for one domain: a provision and a check can't race, and "Check now" moves
-- the open job forward instead of starting a parallel one.
create unique index if not exists "CommunicationProvisioningJob_one_open_per_domain"
  on public."CommunicationProvisioningJob" ("domainId") where "state" in ('PENDING', 'CLAIMED');
create index if not exists "CommunicationProvisioningJob_due"
  on public."CommunicationProvisioningJob" ("nextRunAt") where "state" = 'PENDING';
create index if not exists "CommunicationProvisioningJob_lease"
  on public."CommunicationProvisioningJob" ("leaseExpiresAt") where "state" = 'CLAIMED';

-- ---------------------------------------------------------------------------------------------
-- Append-only check history.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationDomainCheck" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "domainId" text not null,
  "jobId" text,
  "kind" text not null check ("kind" in ('PROVISION', 'CHECK', 'REPAIR', 'MANUAL_RECHECK')),
  "outcome" text not null check ("outcome" in ('SUCCEEDED', 'TRANSIENT', 'FAILED', 'REVIEW_REQUIRED', 'REQUESTED', 'IGNORED_STALE')),
  "errorCode" text check ("errorCode" is null or "errorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "fromState" text,
  "toState" text,
  "observed" jsonb not null default '{}'::jsonb check (jsonb_typeof("observed") = 'object' and pg_column_size("observed") <= 16384),
  "observedAt" timestamptz,
  "actorUserId" text,
  "recordedAt" timestamptz not null default now(),
  constraint "CommunicationDomainCheck_domain_fk" foreign key ("tenantId", "domainId")
    references public."CommunicationDomain" ("tenantId", "id") on delete cascade
);
create index if not exists "CommunicationDomainCheck_domain_recorded"
  on public."CommunicationDomainCheck" ("tenantId", "domainId", "recordedAt" desc);
create index if not exists "CommunicationDomainCheck_manual"
  on public."CommunicationDomainCheck" ("tenantId", "recordedAt") where "kind" = 'MANUAL_RECHECK';

create or replace function public.comm_domain_check_stamp() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  new."recordedAt" := clock_timestamp();
  return new;
end $$;

-- Rows never change. A DELETE is allowed only when it cascades from removing the workspace or the
-- domain row (pg_trigger_depth() > 1: fired from the foreign key's own trigger), so tenant removal
-- keeps working; a direct DELETE, UPDATE or TRUNCATE is refused.
create or replace function public.comm_domain_check_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'COMM_APPEND_ONLY: % rows cannot be changed or removed (%)', tg_table_name, tg_op
    using errcode = '42501';
end $$;
revoke all on function public.comm_domain_check_stamp() from public;
revoke all on function public.comm_domain_check_append_only() from public;

drop trigger if exists comm_domain_check_stamp on public."CommunicationDomainCheck";
create trigger comm_domain_check_stamp before insert on public."CommunicationDomainCheck"
  for each row execute function public.comm_domain_check_stamp();
drop trigger if exists comm_domain_check_no_change on public."CommunicationDomainCheck";
create trigger comm_domain_check_no_change before update or delete on public."CommunicationDomainCheck"
  for each row execute function public.comm_domain_check_append_only();
drop trigger if exists comm_domain_check_no_truncate on public."CommunicationDomainCheck";
create trigger comm_domain_check_no_truncate before truncate on public."CommunicationDomainCheck"
  for each statement execute function public.comm_domain_check_append_only();
alter table public."CommunicationDomainCheck" enable always trigger comm_domain_check_stamp;
alter table public."CommunicationDomainCheck" enable always trigger comm_domain_check_no_change;
alter table public."CommunicationDomainCheck" enable always trigger comm_domain_check_no_truncate;

-- ---------------------------------------------------------------------------------------------
-- Row security.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['CommunicationDomainSettings', 'CommunicationSesTenant', 'CommunicationDomain',
                           'CommunicationProvisioningJob', 'CommunicationDomainCheck'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
  end loop;
end $$;
-- Platform table: no policy, so only the owner path (and BYPASSRLS logins) can read or write it.
alter table public."CommunicationDomainOwnership" enable row level security;

comment on table public."CommunicationDomainOwnership" is 'P2 domain ownership registry (platform scope). One owner per AWS account + region + domain; PLATFORM rows reserve unnatify.com. Written only by the CRM owner path.';
comment on table public."CommunicationDomainCheck" is 'P2 append-only domain check history (provisioner reports and manual re-checks).';
