-- Communications P3 WP-3L: analytics, attribution and the CRM's own click/open tracking
-- (docs/communications-p3/P3_PLAN.md §5 WP-3L, §6.12, M3-7; spec §16; owner decisions P3-Q7 tracking on by
-- default for marketing, never on auth/transactional mail or unsubscribe links; P3-Q15 last eligible click
-- within 7 days, "attributed, not caused"; retention: message history 2 years, raw tracking events 90 days).
--
-- Additive only. Nothing here sends and nothing here changes how a message is sent.
--   "CommunicationMessageDimension"     one immutable dimension snapshot per COMM_SERVICE email (campaign,
--                                       version, run, variant, template, sender, domain, category, entry
--                                       point, record, owner and team AT SEND), so later owner changes never
--                                       move past counts. Rows are never updated; DELETE only for retention
--                                       or the outbox cascade.
--   "CommunicationLinkCatalogue"        APPEND-ONLY: every link of a campaign variant (or of a template used
--                                       outside a campaign) as the link policy planned it: link key, label,
--                                       sanitized URL (no query values, never a token value) and the
--                                       scheme+host+path the click redirect may lead to. The redirect
--                                       (GET /t/c/<token>) only ever goes to a URL whose scheme, host, port and
--                                       path equal the catalogued link's.
--   "CommunicationTrackingEvent"        raw click/open events from the CRM's own endpoints (90 days): link
--                                       key, time, a dedupe key (repeats within a short window from the same
--                                       client count once), the suspected-automation flag and its reasons, a
--                                       client class. No IP address, no user agent string, no address.
--   "CommunicationRollupHourly"/"Daily" cohort rollups (bucket = the message's send time; hourly in UTC,
--                                       daily in the workspace time zone), one row per dimension set and per
--                                       link, recomputed whole per dirty bucket (idempotent by construction).
--   "CommunicationRollupDirty"          buckets waiting for recompute (marked by the tracking endpoints in
--                                       their own transaction, and by the incremental job from the outbox).
--   "CommunicationAnalyticsState"       platform-level job watermarks and last-run facts (no tenant column;
--                                       row security on with no policy, so the runtime login reads nothing).
--   "CommunicationRollupReconciliation" mismatches found by the nightly reconciliation (and repaired).
--   "CommunicationMessageEvent"         (P2 WP-L, unchanged) receives a PROVIDER OPEN/CLICK row per tracking
--                                       event (inboxId = the tracking event id), in the event's transaction, so
--                                       the timeline and WP-3I's A/B results and resend audience see them.
--   "MarketingAttributionTouch"         nullable "messageId", "campaignId", "runId", "trackingEventId"
--                                       (unique per workspace: one touch per click event) and an index;
--                                       COMMUNICATION_CLICK touches are written by the click endpoint.
--
-- Row security: tenant tables use the `tenant_scope` policy (enabled AND forced, as the P2 WP-L tables).
-- Grants: crm_app when it exists (full DML on every table but the catalogue: SELECT and INSERT), nothing
-- to comm_service, nothing to PUBLIC. The catalogue is listed as append-only in scripts/db-migrate-local.js
-- APPEND_ONLY_TABLES, deploy/vps/sql/harden-db-roles.sql, check-db-roles.sql and
-- scripts/db-restricted-login-smoke.ts. Timeouts as 0165-0196. The runner applies this file in one
-- transaction. Works when run by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ---------------------------------------------------------------------------------------------
-- 1. Message dimension snapshot.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationMessageDimension" (
  "tenantId" text not null references public."Tenant"(id),
  "messageId" text not null,
  -- The cohort instant: the outbox row's createdAt (when the send intent wrote it).
  "queuedAt" timestamptz not null,
  "category" text check ("category" is null or "category" in ('AUTHENTICATION', 'SYSTEM', 'TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  "entryPoint" text check ("entryPoint" is null or char_length("entryPoint") <= 32),
  "campaignId" text,
  "campaignVersionId" text,
  "runId" text,
  "runKind" text check ("runKind" is null or char_length("runKind") <= 32),
  -- A-E: P3 WP-3I's 0200 allows a fifth variant.
  "variantKey" text check ("variantKey" is null or "variantKey" ~ '^[A-E]$'),
  -- REMAINDER / RESEND runs point at their test / original run (WP-3I); null otherwise.
  "parentRunId" text,
  "templateId" text,
  "senderIdentityId" text,
  "sendingDomainId" text,
  "entityType" text check ("entityType" is null or "entityType" in ('LEAD', 'OPPORTUNITY')),
  "entityId" text,
  -- The lead a click on this message is credited to (the opportunity's lead for an opportunity message).
  "attributionLeadId" text,
  "ownerUserId" text,
  "teamId" text,
  -- Whether the message's links / pixel went through the CRM's tracking (WP-3L redirect) when it was written.
  "clickTracking" boolean not null default false,
  "openTracking" boolean not null default false,
  "metricVersion" integer not null default 1 check ("metricVersion" between 1 and 1000),
  "snapshotAt" timestamptz not null default now(),
  constraint "CommunicationMessageDimension_pkey" primary key ("tenantId", "messageId"),
  constraint "CommunicationMessageDimension_outbox_fk" foreign key ("tenantId", "messageId")
    references public."CommunicationOutbox" ("tenantId", id) on delete cascade
);
create index if not exists "CommunicationMessageDimension_queued_idx" on public."CommunicationMessageDimension" ("tenantId", "queuedAt");
create index if not exists "CommunicationMessageDimension_campaign_idx" on public."CommunicationMessageDimension" ("tenantId", "campaignId", "queuedAt") where "campaignId" is not null;
create index if not exists "CommunicationMessageDimension_run_idx" on public."CommunicationMessageDimension" ("tenantId", "runId") where "runId" is not null;
create index if not exists "CommunicationMessageDimension_snapshot_idx" on public."CommunicationMessageDimension" ("snapshotAt");

create or replace function public.comm_message_dimension_immutable() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  raise exception 'COMM_MESSAGE_DIMENSION_IMMUTABLE' using errcode = '42501';
end $$;
revoke all on function public.comm_message_dimension_immutable() from public;
drop trigger if exists comm_message_dimension_immutable on public."CommunicationMessageDimension";
create trigger comm_message_dimension_immutable before update on public."CommunicationMessageDimension"
  for each row execute function public.comm_message_dimension_immutable();
alter table public."CommunicationMessageDimension" enable always trigger comm_message_dimension_immutable;

-- ---------------------------------------------------------------------------------------------
-- 2. Link catalogue (append-only).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationLinkCatalogue" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."Tenant"(id),
  -- CAMPAIGN_VARIANT: scopeId = campaign version id, variantKey A-D. TEMPLATE: scopeId = template id, variantKey '-'.
  "scopeKind" text not null check ("scopeKind" in ('CAMPAIGN_VARIANT', 'TEMPLATE')),
  "scopeId" text not null check (char_length("scopeId") between 1 and 64),
  "variantKey" text not null default '-' check ("variantKey" ~ '^([A-E]|-)$'),
  "templateId" text check ("templateId" is null or char_length("templateId") <= 64),
  "linkKey" text not null check ("linkKey" ~ '^link-[0-9]{1,4}$'),
  "kind" text not null check ("kind" in ('web', 'mailto', 'tel', 'unsubscribe', 'preference', 'other')),
  "label" text not null default '' check (char_length("label") <= 100),
  -- Display form: scheme://host[:port]/path plus the sorted query KEYS; never a query value or fragment.
  "sanitizedUrl" text not null check (char_length("sanitizedUrl") <= 2048),
  -- scheme://host[:port]/path the redirect may lead to (null for links that are never redirected).
  "redirectBase" text check ("redirectBase" is null or (char_length("redirectBase") <= 2048 and "redirectBase" ~ '^https?://')),
  "tracked" boolean not null,
  "decision" text not null check ("decision" in ('TRACKED', 'NOT_MARKETING', 'SYSTEM_LINK', 'NON_WEB_SCHEME', 'AUTHOR_NO_TRACK', 'TRACKING_OFF', 'NOT_TRACKABLE')),
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationLinkCatalogue_scope_key" unique ("tenantId", "scopeKind", "scopeId", "variantKey", "linkKey"),
  constraint "CommunicationLinkCatalogue_scope_shape" check (("scopeKind" = 'TEMPLATE') = ("variantKey" = '-')),
  -- Only a tracked web link has a redirect target, and every tracked link has one.
  constraint "CommunicationLinkCatalogue_tracked_shape" check ("tracked" = ("redirectBase" is not null) and ("tracked" = ("decision" = 'TRACKED')) and (not "tracked" or "kind" = 'web'))
);

create or replace function public.comm_link_catalogue_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'COMM_LINK_CATALOGUE_APPEND_ONLY' using errcode = '42501';
  end if;
  -- Deleted only when its workspace is being removed (the scope rows are themselves undeletable).
  if exists (select 1 from public."Tenant" t where t.id = old."tenantId") then
    raise exception 'COMM_LINK_CATALOGUE_APPEND_ONLY' using errcode = '42501';
  end if;
  return old;
end $$;
revoke all on function public.comm_link_catalogue_append_only() from public;
drop trigger if exists comm_link_catalogue_append_only on public."CommunicationLinkCatalogue";
create trigger comm_link_catalogue_append_only before update or delete on public."CommunicationLinkCatalogue"
  for each row execute function public.comm_link_catalogue_append_only();
alter table public."CommunicationLinkCatalogue" enable always trigger comm_link_catalogue_append_only;

-- ---------------------------------------------------------------------------------------------
-- 3. Raw tracking events (90 days).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationTrackingEvent" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."Tenant"(id),
  "messageId" text not null,
  "kind" text not null check ("kind" in ('CLICK', 'OPEN')),
  "linkKey" text check ("linkKey" is null or "linkKey" ~ '^link-[0-9]{1,4}$'),
  "occurredAt" timestamptz not null,
  -- sha256 hex of (tenant, message, kind, link, client key, time window): a repeat is one event.
  "dedupeKey" text not null check ("dedupeKey" ~ '^[0-9a-f]{64}$'),
  "suspectedAutomated" boolean not null default false,
  "automationReasons" text[] not null default '{}'::text[] check (
    cardinality("automationReasons") <= 8
    and "automationReasons" <@ array['SCANNER_USER_AGENT', 'PREFETCH', 'HEAD_REQUEST', 'NO_USER_AGENT', 'FAST_AFTER_SEND', 'LINK_BURST']::text[]),
  "clientClass" text not null default 'UNKNOWN' check ("clientClass" in ('BROWSER', 'SCANNER', 'PREFETCH', 'IMAGE_PROXY', 'UNKNOWN')),
  "secondsSinceSend" integer check ("secondsSinceSend" is null or "secondsSinceSend" >= -300),
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationTrackingEvent_dedupe_key" unique ("tenantId", "dedupeKey"),
  constraint "CommunicationTrackingEvent_link_shape" check (("kind" = 'CLICK') = ("linkKey" is not null)),
  constraint "CommunicationTrackingEvent_reasons_shape" check ("suspectedAutomated" = (cardinality("automationReasons") > 0)),
  constraint "CommunicationTrackingEvent_outbox_fk" foreign key ("tenantId", "messageId")
    references public."CommunicationOutbox" ("tenantId", id) on delete cascade
);
create index if not exists "CommunicationTrackingEvent_message_idx" on public."CommunicationTrackingEvent" ("tenantId", "messageId", "occurredAt");
create index if not exists "CommunicationTrackingEvent_created_idx" on public."CommunicationTrackingEvent" ("createdAt");

-- ---------------------------------------------------------------------------------------------
-- 4. Rollups (cohort = send time). Hourly in UTC, daily in the workspace's time zone.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  bucket_cols text;
begin
  foreach t in array array['CommunicationRollupHourly', 'CommunicationRollupDaily'] loop
    bucket_cols := case when t = 'CommunicationRollupHourly'
      then '"bucketStart" timestamptz not null check (date_trunc(''hour'', "bucketStart" at time zone ''UTC'') = "bucketStart" at time zone ''UTC''),'
      else '"bucketDate" date not null, "timeZone" text not null check (char_length("timeZone") between 1 and 64),' end;
    execute format($f$
      create table if not exists public.%I (
        "tenantId" text not null references public."Tenant"(id),
        %s
        "rowKind" text not null check ("rowKind" in ('MESSAGE', 'LINK')),
        "dimensionHash" text not null check ("dimensionHash" ~ '^[0-9a-f]{64}$'),
        "metricVersion" integer not null check ("metricVersion" between 1 and 1000),
        "campaignId" text, "runId" text, "variantKey" text, "templateId" text, "senderIdentityId" text,
        "sendingDomainId" text, "category" text, "entryPoint" text, "linkKey" text,
        "messages" bigint not null default 0, "accepted" bigint not null default 0, "delivered" bigint not null default 0,
        "pending" bigint not null default 0, "bounced" bigint not null default 0, "complained" bigint not null default 0,
        "rejected" bigint not null default 0, "failed" bigint not null default 0, "suppressed" bigint not null default 0,
        "cancelled" bigint not null default 0, "expired" bigint not null default 0, "unknownAcceptance" bigint not null default 0,
        "queued" bigint not null default 0,
        "deliveredClickTracked" bigint not null default 0, "deliveredOpenTracked" bigint not null default 0,
        "opensTotal" bigint not null default 0, "opensUnique" bigint not null default 0, "opensAutomated" bigint not null default 0,
        "clicksTotal" bigint not null default 0, "clicksUnique" bigint not null default 0,
        "clicksHumanTotal" bigint not null default 0, "clicksHumanUnique" bigint not null default 0, "clicksAutomated" bigint not null default 0,
        "creditsReserved" bigint not null default 0, "creditsHeld" bigint not null default 0,
        "creditsCaptured" bigint not null default 0, "creditsReleased" bigint not null default 0,
        "refreshedAt" timestamptz not null default now(),
        constraint %I check (("rowKind" = 'LINK') = ("linkKey" is not null)),
        constraint %I check (
          "messages" >= 0 and "accepted" >= 0 and "delivered" >= 0 and "accepted" <= "messages" and "delivered" <= "accepted"
          and "opensUnique" <= "opensTotal" and "clicksUnique" <= "clicksTotal" and "clicksHumanUnique" <= "clicksHumanTotal"
          and "clicksHumanTotal" <= "clicksTotal" and "clicksHumanUnique" <= "clicksUnique")
      )$f$, t, bucket_cols, t || '_kind_shape', t || '_counts');
  end loop;
end $$;

create unique index if not exists "CommunicationRollupHourly_key" on public."CommunicationRollupHourly" ("tenantId", "bucketStart", "metricVersion", "rowKind", "dimensionHash");
create index if not exists "CommunicationRollupHourly_campaign_idx" on public."CommunicationRollupHourly" ("tenantId", "campaignId", "bucketStart") where "campaignId" is not null;
create index if not exists "CommunicationRollupHourly_retention_idx" on public."CommunicationRollupHourly" ("bucketStart");
create unique index if not exists "CommunicationRollupDaily_key" on public."CommunicationRollupDaily" ("tenantId", "bucketDate", "timeZone", "metricVersion", "rowKind", "dimensionHash");
create index if not exists "CommunicationRollupDaily_campaign_idx" on public."CommunicationRollupDaily" ("tenantId", "campaignId", "bucketDate") where "campaignId" is not null;
create index if not exists "CommunicationRollupDaily_retention_idx" on public."CommunicationRollupDaily" ("bucketDate");

create table if not exists public."CommunicationRollupDirty" (
  "tenantId" text not null references public."Tenant"(id),
  "bucketStart" timestamptz not null check (date_trunc('hour', "bucketStart" at time zone 'UTC') = "bucketStart" at time zone 'UTC'),
  "markedAt" timestamptz not null default now(),
  constraint "CommunicationRollupDirty_pkey" primary key ("tenantId", "bucketStart")
);
create index if not exists "CommunicationRollupDirty_marked_idx" on public."CommunicationRollupDirty" ("markedAt");

create table if not exists public."CommunicationRollupReconciliation" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."Tenant"(id),
  "reconciliationRunId" text not null check (char_length("reconciliationRunId") between 8 and 64),
  "bucketStart" timestamptz not null,
  "rowKind" text not null check ("rowKind" in ('MESSAGE', 'LINK')),
  "dimensionHash" text not null check ("dimensionHash" ~ '^[0-9a-f]{64}$'),
  "metric" text not null check (char_length("metric") between 1 and 64),
  "expected" bigint not null,
  "actual" bigint not null,
  "repaired" boolean not null default false,
  "createdAt" timestamptz not null default now()
);
create index if not exists "CommunicationRollupReconciliation_tenant_idx" on public."CommunicationRollupReconciliation" ("tenantId", "createdAt");

-- Platform job state (no tenant column).
create table if not exists public."CommunicationAnalyticsState" (
  "key" text primary key check ("key" ~ '^[a-z0-9_.:-]{1,64}$'),
  "watermark" timestamptz,
  "details" jsonb not null default '{}'::jsonb check (jsonb_typeof("details") = 'object' and pg_column_size("details") <= 16384),
  "updatedAt" timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------
-- 5. Attribution touches: message/campaign context for COMMUNICATION_CLICK touches.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingAttributionTouch"
  add column if not exists "messageId" text,
  add column if not exists "campaignId" text,
  add column if not exists "runId" text,
  add column if not exists "trackingEventId" text;
create unique index if not exists "MarketingAttributionTouch_tracking_event_key"
  on public."MarketingAttributionTouch" ("tenantId", "trackingEventId") where "trackingEventId" is not null;
create index if not exists "MarketingAttributionTouch_comm_click_idx"
  on public."MarketingAttributionTouch" ("tenantId", "recordType", "recordId", "occurredAt" desc) where "channel" = 'COMMUNICATION_CLICK';
create index if not exists "MarketingAttributionTouch_campaign_idx"
  on public."MarketingAttributionTouch" ("tenantId", "campaignId", "occurredAt") where "campaignId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  r record;
  tables constant text[] := array['CommunicationMessageDimension', 'CommunicationLinkCatalogue', 'CommunicationTrackingEvent',
    'CommunicationRollupHourly', 'CommunicationRollupDaily', 'CommunicationRollupDirty', 'CommunicationRollupReconciliation'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      if t = 'CommunicationLinkCatalogue' then
        execute format('grant select, insert on public.%I to crm_app', t);
      else
        execute format('grant select, insert, update, delete on public.%I to crm_app', t);
      end if;
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;

  -- Platform state: row security with no policy (only BYPASSRLS logins, i.e. the app login, read it).
  alter table public."CommunicationAnalyticsState" enable row level security;
  revoke all on public."CommunicationAnalyticsState" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."CommunicationAnalyticsState" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."CommunicationAnalyticsState" from comm_service;
  end if;

  -- The catalogue stays append-only for every grantee but the owner (the hardening lists keep it so).
  for r in
    select distinct g.grantee from information_schema.role_table_grants g
     where g.table_schema = 'public' and g.table_name = 'CommunicationLinkCatalogue'
       and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee not in ('PUBLIC', current_user::text)
  loop
    execute format('revoke update, delete, truncate on public."CommunicationLinkCatalogue" from %I', r.grantee);
  end loop;
end $$;

comment on table public."CommunicationMessageDimension" is 'P3 WP-3L: immutable per-message dimension snapshot taken at send (campaign, run, variant, template, sender, domain, owner, team). Retained with the message history (2 years).';
comment on table public."CommunicationLinkCatalogue" is 'P3 WP-3L: append-only link catalogue per campaign variant / template: link key, label, sanitized URL (no query values), the only redirect target allowed.';
comment on table public."CommunicationTrackingEvent" is 'P3 WP-3L: raw click/open events from the CRM tracking endpoints (no IP, no user agent, no address); deleted after 90 days.';
comment on table public."CommunicationRollupHourly" is 'P3 WP-3L: hourly cohort rollups (UTC hour of send), recomputed whole per dirty bucket; kept 2 years.';
comment on table public."CommunicationRollupDaily" is 'P3 WP-3L: daily cohort rollups (workspace-local date of send), recomputed whole per dirty day; kept 2 years.';
comment on table public."CommunicationRollupDirty" is 'P3 WP-3L: cohort buckets waiting for recompute.';
comment on table public."CommunicationRollupReconciliation" is 'P3 WP-3L: rollup mismatches found (and repaired) by reconciliation.';
comment on table public."CommunicationAnalyticsState" is 'P3 WP-3L: analytics job watermarks and last-run facts (platform level).';
comment on column public."MarketingAttributionTouch"."trackingEventId" is 'P3 WP-3L: the CommunicationTrackingEvent a COMMUNICATION_CLICK touch came from (one touch per click event).';
comment on function public.comm_message_dimension_immutable() is 'P3 WP-3L: message dimension snapshots never change.';
comment on function public.comm_link_catalogue_append_only() is 'P3 WP-3L: link catalogue rows never change; deleted only with their workspace.';
