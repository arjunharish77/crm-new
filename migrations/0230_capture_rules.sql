-- Lead sources and capture rules (docs/crm/LEAD_SOURCES_PLAN.md; owner, 31 Dec 2026).
--
-- "CaptureSetting": one row per workspace, what happens when a lead or opportunity is pushed into the CRM: a rule per
-- field, when an opportunity counts as the same one, and the answer to the sender. No row: the rules at the start.
-- "CaptureConnection": one Meta app, or one Google Ads account to read spend from, with its sealed token.
-- "CaptureSource": where leads come from: a Meta form, a Google lead form, an agency.
-- "CaptureEvent": one push, with the values that were passed and what became of each. It goes with its lead (a delete,
-- the recycle bin and a restore take it along) and is what the two activities "Lead capture" and "Opportunity capture"
-- show. A push that made no lead keeps what was sent, so that it can be tried again, until the daily clean-up. 'GONE': its
-- lead was deleted; only the ad's number for it is left, so that the lead isn't fetched again.
-- "CaptureUpload": one file of an agency; each of its rows is a "CaptureEvent". "CaptureContact" and "CaptureAccess":
-- who may open an agency's own page, and the emailed links and sign-ins (hashes only). They are no CRM users.
-- "CaptureSpend": what a source cost, per day and campaign as read from Meta or Google, or typed in for a period.
-- Eight new tables. The unique index on the CRM's own activity types is made again with the two new keys: the table
-- holds a few dozen rows per workspace, so that is instant. An older image ignores all of it.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."CaptureSetting" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "settings" jsonb not null default '{}'::jsonb,
  "version" integer not null default 1 check ("version" > 0),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

create table if not exists public."CaptureConnection" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('META', 'GOOGLE_ADS')),
  "name" text not null check (length("name") between 1 and 120),
  "isActive" boolean not null default true,
  -- What isn't secret: the app's id, the pages and ad accounts it may read, and what was last seen of them.
  "config" jsonb not null default '{}'::jsonb,
  -- Sealed by the CRM (secret-encryption.ts): tokens, the app secret, the word Meta checks the address with.
  "secrets" jsonb,
  "lastCheckedAt" timestamptz,
  "lastError" text check ("lastError" is null or length("lastError") <= 500),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id)
);
create index if not exists "CaptureConnection_tenant" on public."CaptureConnection" ("tenantId", "kind");

create table if not exists public."CaptureSource" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('META', 'GOOGLE_ADS', 'AGENCY')),
  "name" text not null check (length("name") between 1 and 120),
  "isActive" boolean not null default true,
  "connectionId" text,
  -- What it makes, the matching of its fields, its own rules, who gets the lead, the answer, what an agency sees.
  "settings" jsonb not null default '{}'::jsonb,
  -- Only a hash of the key the sender uses. The one before it still works until it expires.
  "keyHash" text,
  "keyHint" text check ("keyHint" is null or length("keyHint") <= 8),
  "previousKeyHash" text,
  "previousKeyExpiresAt" timestamptz,
  "keyChangedAt" timestamptz,
  "lastReceivedAt" timestamptz,
  -- The names of the fields the sender used, to match them with the CRM's. Never a value.
  "seenFields" text[] not null default '{}',
  -- Up to when missed leads were looked for, when that was last tried, and when spend was last read.
  "sweptAt" timestamptz,
  "sweepTriedAt" timestamptz,
  "spendReadAt" timestamptz,
  "spendErrorAt" timestamptz,
  "spendError" text check ("spendError" is null or length("spendError") <= 500),
  "lastErrorAt" timestamptz,
  "lastError" text check ("lastError" is null or length("lastError") <= 500),
  "version" integer not null default 1 check ("version" > 0),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "archivedAt" timestamptz,
  unique ("tenantId", id),
  foreign key ("tenantId", "connectionId") references public."CaptureConnection"("tenantId", id) on delete restrict
);
create index if not exists "CaptureSource_tenant" on public."CaptureSource" ("tenantId", "archivedAt");
create index if not exists "CaptureSource_connection" on public."CaptureSource" ("tenantId", "connectionId") where "connectionId" is not null;
create unique index if not exists "CaptureSource_name" on public."CaptureSource" ("tenantId", lower(btrim("name"))) where "archivedAt" is null;

create table if not exists public."CaptureContact" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "sourceId" text not null references public."CaptureSource"(id) on delete cascade,
  "email" text not null check (length("email") between 3 and 254 and "email" = lower("email")),
  "name" text check ("name" is null or length("name") <= 120),
  "isActive" boolean not null default true,
  "lastSeenAt" timestamptz,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  unique ("sourceId", "email")
);
create index if not exists "CaptureContact_tenant" on public."CaptureContact" ("tenantId");

create table if not exists public."CaptureAccess" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "contactId" text not null references public."CaptureContact"(id) on delete cascade,
  "kind" text not null check ("kind" in ('LINK', 'SESSION')),
  "tokenHash" text not null unique,
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  "createdAt" timestamptz not null default now()
);
create index if not exists "CaptureAccess_contact" on public."CaptureAccess" ("contactId");
create index if not exists "CaptureAccess_tenant" on public."CaptureAccess" ("tenantId");
create index if not exists "CaptureAccess_expires" on public."CaptureAccess" ("expiresAt");

create table if not exists public."CaptureUpload" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "sourceId" text not null references public."CaptureSource"(id) on delete cascade,
  "fileName" text not null check (length("fileName") between 1 and 200),
  "columns" text[] not null default '{}',
  "status" text not null default 'RECEIVING' check ("status" in ('RECEIVING', 'WORKING', 'DONE')),
  "total" integer not null check ("total" between 1 and 10000),
  -- Who sent it: somebody of the agency, or a user of the CRM.
  "contactId" text references public."CaptureContact"(id) on delete set null,
  "userId" text,
  "createdAt" timestamptz not null default now(),
  "finishedAt" timestamptz
);
create index if not exists "CaptureUpload_source" on public."CaptureUpload" ("sourceId", "createdAt" desc);
create index if not exists "CaptureUpload_tenant" on public."CaptureUpload" ("tenantId", "createdAt" desc);

create table if not exists public."CaptureSpend" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "sourceId" text not null references public."CaptureSource"(id) on delete cascade,
  "origin" text not null check ("origin" in ('TYPED', 'META', 'GOOGLE_ADS')),
  "fromDay" date not null,
  "toDay" date not null,
  "amount" numeric(14, 2) not null check ("amount" >= 0),
  "campaignId" text not null default '',
  "campaignName" text check ("campaignName" is null or length("campaignName") <= 300),
  "clicks" bigint check ("clicks" >= 0),
  "impressions" bigint check ("impressions" >= 0),
  "note" text check ("note" is null or length("note") <= 300),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check ("toDay" >= "fromDay" and "toDay" - "fromDay" <= 366)
);
create index if not exists "CaptureSpend_tenant" on public."CaptureSpend" ("tenantId", "fromDay");
create unique index if not exists "CaptureSpend_read" on public."CaptureSpend" ("sourceId", "origin", "fromDay", "campaignId") where "origin" <> 'TYPED';
create index if not exists "CaptureSpend_source" on public."CaptureSpend" ("sourceId", "fromDay");

create table if not exists public."CaptureEvent" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- Which way it came in, and what exactly it was (the form, the key, the portal), as in an activity's source.
  "way" text not null check ("way" in ('API', 'WEBHOOK', 'FORM', 'PORTAL', 'WHATSAPP', 'VOICE_BOT', 'AI_APP', 'APP', 'META', 'GOOGLE_ADS', 'AGENCY')),
  "origin" jsonb,
  "sourceId" text references public."CaptureSource"(id) on delete set null,
  -- The row of an agency's file it was.
  "uploadId" text references public."CaptureUpload"(id) on delete set null,
  "rowNumber" integer check ("rowNumber" > 0),
  -- The sender's own number for it, when there is one.
  "externalId" text check ("externalId" is null or length("externalId") <= 300),
  "status" text not null check ("status" in ('WAITING', 'DONE', 'REFUSED', 'FAILED', 'TEST', 'GONE')),
  "reason" text check ("reason" is null or length("reason") <= 500),
  "leadId" text references public."Lead"(id) on delete cascade,
  "leadResult" text check ("leadResult" in ('CREATED', 'UPDATED', 'UNCHANGED')),
  "leadActivityId" text,
  "leadFields" jsonb,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  "opportunityTypeId" text,
  "opportunityResult" text check ("opportunityResult" in ('CREATED', 'UPDATED', 'REOPENED', 'UNCHANGED')),
  "opportunityActivityId" text,
  "opportunityFields" jsonb,
  -- The campaign, the ad, the page: never anything about the person.
  "campaign" jsonb,
  -- Only without a lead: what was sent, and the email and phone in it so that a privacy delete finds it.
  "payload" jsonb,
  "personKeys" text[] not null default '{}',
  "attempts" integer not null default 0 check ("attempts" >= 0),
  "nextAttemptAt" timestamptz,
  "leaseUntil" timestamptz,
  "createdAt" timestamptz not null default now(),
  "finishedAt" timestamptz
);
create index if not exists "CaptureEvent_tenant" on public."CaptureEvent" ("tenantId", "createdAt" desc);
create index if not exists "CaptureEvent_source" on public."CaptureEvent" ("sourceId", "createdAt" desc) where "sourceId" is not null;
-- The same lead sent twice by a source is one.
create unique index if not exists "CaptureEvent_external" on public."CaptureEvent" ("sourceId", "externalId") where "sourceId" is not null and "externalId" is not null;
create index if not exists "CaptureEvent_upload" on public."CaptureEvent" ("uploadId", "rowNumber") where "uploadId" is not null;
create index if not exists "CaptureEvent_lead" on public."CaptureEvent" ("leadId", "createdAt") where "leadId" is not null;
create index if not exists "CaptureEvent_opportunity" on public."CaptureEvent" ("opportunityId") where "opportunityId" is not null;
create index if not exists "CaptureEvent_lead_activity" on public."CaptureEvent" ("leadActivityId") where "leadActivityId" is not null;
create index if not exists "CaptureEvent_opportunity_activity" on public."CaptureEvent" ("opportunityActivityId") where "opportunityActivityId" is not null;
create index if not exists "CaptureEvent_due" on public."CaptureEvent" ("nextAttemptAt") where "status" = 'WAITING';
create index if not exists "CaptureEvent_person" on public."CaptureEvent" using gin ("personKeys") where "leadId" is null;

do $$
declare t text;
begin
  foreach t in array array['CaptureSetting', 'CaptureConnection', 'CaptureSource', 'CaptureContact', 'CaptureAccess', 'CaptureUpload', 'CaptureSpend', 'CaptureEvent']
  loop
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'tenant_scope') then
      execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    end if;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

-- One activity type of each kind the CRM makes itself, also when two are made at once. Quick: a few dozen rows a workspace.
drop index if exists public."ActivityType_tenant_systemKey_key";
-- migration-lint: allow index-on-existing-table: a few dozen rows per workspace, built at once, as in 0157 and 0206.
create unique index if not exists "ActivityType_tenant_systemKey_key" on public."ActivityType" ("tenantId", "systemKey")
  where "systemKey" in ('CALL', 'EMAIL', 'WHATSAPP', 'SMS', 'PAGE_VISIT', 'FORM_SUBMISSION', 'CALL_DISPOSITION', 'LEAD_CAPTURE', 'OPPORTUNITY_CAPTURE');
