-- Communications P3 WP-3A: campaign foundation (docs/communications-p3/P3_PLAN.md §5 WP-3A, §6.1, §7 M3-1;
-- spec §14 campaign state machine; owner decisions P3-Q2 no legacy campaigns to migrate, P3-Q3 rights
-- "Email campaigns: Manage" / "Email campaigns: Approve" with no self-approval, P3-Q4 no approvals by
-- default, P3-Q16 no external recipients).
--
-- Additive only. Extends the existing marketing tables (P3-E1: no second campaign store):
--   "MarketingCampaign"           gains the engine flag (LEGACY = today's path, unchanged; COMM_V1 = the
--                                 Communications campaign engine), the widened status set, the P3 policy
--                                 columns, the current/approved version pointers, the submitter and an
--                                 optimistic "lockVersion". COMM_V1 rows are EMAIL BROADCAST campaigns to
--                                 CRM records only (LEAD_LIST / SAVED_VIEW; no MANUAL = no external
--                                 recipients, P3-Q16).
--   "MarketingCampaignVersion"    immutable frozen campaign content with its SHA-256 content hash.
--   "MarketingCampaignVariant"    immutable per-version variants (A..D; WP-3I fills more than A).
--   "MarketingCampaignRun"        one row per occurrence, unique (campaign, occurrenceKey) and unique
--                                 idempotency key per workspace. Nothing in WP-3A creates a run.
--   "MarketingCampaignRecipient"  gains run, address, variant, eligibility and reservation columns;
--                                 status widened; the 0159 unique key becomes legacy-only (runId null)
--                                 and engine rows are unique per (run, channel, normalised address).
--   "CommunicationOutbox"         gains nullable campaign run / variant columns (no index yet: WP-3F).
--
-- The guarded transition table below (marketing_campaign_guard) mirrors the one transition function in
-- src/lib/communication-campaigns/state-machine.ts (CAMPAIGN_TRANSITIONS); tests/comm-campaign-state.test.ts
-- compares the two. The database also refuses self-approval (author or submitter approving), on BOTH
-- engines (finding P3-F2), changes to an engine campaign's content outside DRAFT, and any change to a
-- frozen version or variant.
--
-- Row security: new tables use the 0180 `tenant_scope` policy shape (enabled, not forced). Grants: DML to
-- crm_app when that role exists (restricted-login model), nothing to comm_service, nothing to PUBLIC.
-- Timeouts as 0165-0185. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. "MarketingCampaign" additions.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaign"
  add column if not exists "engine" text not null default 'LEGACY',
  add column if not exists "category" text not null default 'MARKETING',
  add column if not exists "scheduleTimezone" text,
  add column if not exists "recurrence" jsonb,
  add column if not exists "nextOccurrenceAt" timestamptz,
  add column if not exists "missedRunPolicy" jsonb,
  add column if not exists "audiencePolicy" text,
  add column if not exists "maxRecipients" integer,
  add column if not exists "budgetCredits" bigint,
  add column if not exists "currentVersionId" text,
  add column if not exists "approvedVersionId" text,
  add column if not exists "trackingMode" text,
  add column if not exists "lockVersion" integer not null default 0,
  add column if not exists "submittedBy" text,
  add column if not exists "submittedAt" timestamptz,
  add column if not exists "approvalBasis" text,
  add column if not exists "statusReason" text;

create unique index if not exists "MarketingCampaign_tenant_id_key" on public."MarketingCampaign" ("tenantId", id);

-- Status: the spec §14 set. Legacy rows keep the old eight values (see the engine/status check below).
alter table public."MarketingCampaign" drop constraint if exists "MarketingCampaign_status_check";
alter table public."MarketingCampaign" add constraint "MarketingCampaign_status_check"
  check ("status" in ('DRAFT', 'VALIDATING', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SCHEDULED', 'RUNNING',
                      'COMPLETED', 'PARTIAL', 'FAILED', 'PAUSED', 'CANCELLED'));

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_engine_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_engine_check" check ("engine" in ('LEGACY', 'COMM_V1'));
  end if;
  -- The new statuses exist only on the engine; legacy campaigns keep exactly today's states.
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_engine_status_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_engine_status_check"
      check ("engine" = 'COMM_V1' or "status" in ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SCHEDULED', 'RUNNING', 'COMPLETED', 'PAUSED', 'CANCELLED'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_category_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_category_check"
      check ("category" in ('MARKETING', 'BUSINESS_COMMUNICATION', 'TRANSACTIONAL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_p3_values_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_p3_values_check" check (
      ("audiencePolicy" is null or "audiencePolicy" in ('SNAPSHOT', 'DYNAMIC'))
      and ("trackingMode" is null or "trackingMode" in ('ON', 'OFF'))
      and ("maxRecipients" is null or "maxRecipients" between 1 and 10000000)
      and ("budgetCredits" is null or "budgetCredits" between 0 and 1000000000000)
      and ("scheduleTimezone" is null or (char_length("scheduleTimezone") between 1 and 64 and "scheduleTimezone" ~ '^[A-Za-z0-9_+/-]+$'))
      and ("recurrence" is null or jsonb_typeof("recurrence") = 'object')
      and ("missedRunPolicy" is null or jsonb_typeof("missedRunPolicy") = 'object')
      and ("approvalBasis" is null or "approvalBasis" in ('NO_POLICY', 'REQUESTED', 'POLICY'))
      and ("statusReason" is null or char_length("statusReason") <= 1000)
      and "lockVersion" >= 0
    );
  end if;
  -- Engine campaigns: email broadcasts to CRM records only (no MANUAL list = no external recipients, P3-Q16).
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_comm_shape' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_comm_shape" check (
      "engine" <> 'COMM_V1' or (
        "channel" = 'EMAIL' and "campaignType" = 'BROADCAST' and "audienceType" in ('LEAD_LIST', 'SAVED_VIEW')
        and "providerConfigId" is null
      ));
  end if;
  -- Engine campaigns: a submitted state has a frozen version; approval belongs to exactly the current version.
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_comm_versions' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_comm_versions" check (
      "engine" <> 'COMM_V1' or (
        ("status" in ('DRAFT', 'CANCELLED') or "currentVersionId" is not null)
        and ("status" not in ('DRAFT', 'VALIDATING', 'PENDING_APPROVAL', 'REJECTED') or ("approvedVersionId" is null and "approvedBy" is null and "approvedAt" is null))
        and ("status" not in ('APPROVED', 'SCHEDULED', 'RUNNING', 'PAUSED', 'COMPLETED', 'PARTIAL', 'FAILED')
             or ("approvedVersionId" is not null and "approvedVersionId" = "currentVersionId" and "approvalBasis" is not null))
        and ("status" not in ('PENDING_APPROVAL') or ("submittedBy" is not null and "submittedAt" is not null))
      ));
  end if;
end $$;

-- The scheduler's partial index (WP-3E reads it; nothing in WP-3A does).
create index if not exists "MarketingCampaign_comm_next_occurrence_idx"
  on public."MarketingCampaign" ("nextOccurrenceAt")
  where "engine" = 'COMM_V1' and "status" = 'SCHEDULED' and "nextOccurrenceAt" is not null;
create index if not exists "MarketingCampaign_tenant_engine_idx"
  on public."MarketingCampaign" ("tenantId", "engine", "updatedAt" desc);

-- ---------------------------------------------------------------------------------------------
-- 2. Immutable versions and variants.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignVersion" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionNumber" integer not null check ("versionNumber" between 1 and 100000),
  "schemaVersion" integer not null default 1 check ("schemaVersion" between 1 and 1000),
  -- SHA-256 (hex) of the canonical JSON of "content" (src/lib/communication-campaigns/version.ts).
  "contentHash" text not null check ("contentHash" ~ '^[0-9a-f]{64}$'),
  "content" jsonb not null check (jsonb_typeof("content") = 'object' and pg_column_size("content") <= 262144),
  "createdBy" text not null references public."User"(id),
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignVersion_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignVersion_tenant_id_key" unique ("tenantId", id),
  constraint "MarketingCampaignVersion_number_key" unique ("campaignId", "versionNumber")
);
create index if not exists "MarketingCampaignVersion_campaign_idx"
  on public."MarketingCampaignVersion" ("tenantId", "campaignId", "versionNumber" desc);

create table if not exists public."MarketingCampaignVariant" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionId" text not null,
  "variantKey" text not null check ("variantKey" ~ '^[A-D]$'),
  "weight" integer not null check ("weight" between 1 and 100),
  "subject" text check ("subject" is null or char_length("subject") <= 998),
  "templateId" text,
  "senderIdentityId" text,
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignVariant_version_fk" foreign key ("tenantId", "versionId")
    references public."MarketingCampaignVersion" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignVariant_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignVariant_key" unique ("versionId", "variantKey")
);

-- Version pointers on the campaign (tenant-composite, so a pointer can't reach another workspace).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_current_version_fk' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_current_version_fk"
      foreign key ("tenantId", "currentVersionId") references public."MarketingCampaignVersion" ("tenantId", id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_approved_version_fk' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_approved_version_fk"
      foreign key ("tenantId", "approvedVersionId") references public."MarketingCampaignVersion" ("tenantId", id);
  end if;
end $$;

-- A frozen version (and its variants) never changes. Deleting is allowed only when the campaign row
-- itself is already gone (the ON DELETE CASCADE of a workspace data wipe), never on its own.
create or replace function public.marketing_campaign_version_immutable() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'CAMPAIGN_VERSION_IMMUTABLE' using errcode = '42501';
  end if;
  if exists (select 1 from public."MarketingCampaign" c where c."tenantId" = old."tenantId" and c.id = old."campaignId") then
    raise exception 'CAMPAIGN_VERSION_IMMUTABLE' using errcode = '42501';
  end if;
  return old;
end $$;
revoke all on function public.marketing_campaign_version_immutable() from public;

drop trigger if exists marketing_campaign_version_immutable on public."MarketingCampaignVersion";
create trigger marketing_campaign_version_immutable before update or delete on public."MarketingCampaignVersion"
  for each row execute function public.marketing_campaign_version_immutable();
alter table public."MarketingCampaignVersion" enable always trigger marketing_campaign_version_immutable;
drop trigger if exists marketing_campaign_variant_immutable on public."MarketingCampaignVariant";
create trigger marketing_campaign_variant_immutable before update or delete on public."MarketingCampaignVariant"
  for each row execute function public.marketing_campaign_version_immutable();
alter table public."MarketingCampaignVariant" enable always trigger marketing_campaign_variant_immutable;

-- ---------------------------------------------------------------------------------------------
-- 3. The guarded campaign row: transition table, self-approval, frozen content, lockVersion.
-- ---------------------------------------------------------------------------------------------
create or replace function public.marketing_campaign_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  version_author text;
begin
  if tg_op = 'INSERT' then
    -- An engine campaign starts as a DRAFT with nothing frozen or approved.
    if new."engine" = 'COMM_V1' and (new."status" <> 'DRAFT' or new."currentVersionId" is not null or new."approvedVersionId" is not null
                                     or new."approvedBy" is not null or new."lockVersion" <> 0) then
      raise exception 'CAMPAIGN_INVALID_INITIAL_STATE' using errcode = '23514';
    end if;
    return new;
  end if;

  if new."engine" is distinct from old."engine" then
    raise exception 'CAMPAIGN_ENGINE_IMMUTABLE' using errcode = '42501';
  end if;
  if new."tenantId" is distinct from old."tenantId" or new."createdBy" is distinct from old."createdBy" then
    raise exception 'CAMPAIGN_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;

  -- No self-approval, on both engines (P3-Q3; finding P3-F2): the campaign's author and the person who
  -- asked for approval may not approve it. Engine campaigns also check the frozen version's author.
  if new."status" = 'APPROVED' and old."status" = 'PENDING_APPROVAL' then
    if new."approvedBy" is null then
      raise exception 'CAMPAIGN_APPROVER_REQUIRED' using errcode = '23514';
    end if;
    if new."approvedBy" = old."createdBy" or new."approvedBy" = old."submittedBy" then
      raise exception 'CAMPAIGN_SELF_APPROVAL' using errcode = '42501';
    end if;
    if new."engine" = 'COMM_V1' then
      select v."createdBy" into version_author from public."MarketingCampaignVersion" v
       where v."tenantId" = new."tenantId" and v.id = new."approvedVersionId";
      if version_author is null or version_author = new."approvedBy" then
        raise exception 'CAMPAIGN_SELF_APPROVAL' using errcode = '42501';
      end if;
    end if;
  end if;

  if new."engine" <> 'COMM_V1' then
    return new;
  end if;

  -- Every change to an engine campaign moves its optimistic version on (system paths too).
  new."lockVersion" := old."lockVersion" + 1;

  -- BEGIN CAMPAIGN_TRANSITIONS (kept equal to src/lib/communication-campaigns/state-machine.ts)
  if new."status" is distinct from old."status" and not exists (
    select 1 from (values
      ('DRAFT', 'VALIDATING'), ('DRAFT', 'CANCELLED'),
      ('VALIDATING', 'DRAFT'), ('VALIDATING', 'PENDING_APPROVAL'), ('VALIDATING', 'APPROVED'),
      ('PENDING_APPROVAL', 'APPROVED'), ('PENDING_APPROVAL', 'REJECTED'), ('PENDING_APPROVAL', 'DRAFT'),
      ('REJECTED', 'DRAFT'),
      ('APPROVED', 'SCHEDULED'), ('APPROVED', 'RUNNING'), ('APPROVED', 'DRAFT'), ('APPROVED', 'CANCELLED'),
      ('SCHEDULED', 'RUNNING'), ('SCHEDULED', 'PAUSED'), ('SCHEDULED', 'CANCELLED'), ('SCHEDULED', 'DRAFT'),
      ('RUNNING', 'SCHEDULED'), ('RUNNING', 'COMPLETED'), ('RUNNING', 'PARTIAL'), ('RUNNING', 'FAILED'),
      ('RUNNING', 'PAUSED'), ('RUNNING', 'CANCELLED'),
      ('PAUSED', 'RUNNING'), ('PAUSED', 'SCHEDULED'), ('PAUSED', 'CANCELLED')
    ) as t(from_status, to_status)
    where t.from_status = old."status" and t.to_status = new."status"
  ) then
    raise exception 'CAMPAIGN_INVALID_TRANSITION' using errcode = '23514';
  end if;
  -- END CAMPAIGN_TRANSITIONS

  -- What an engine campaign sends changes only while it is a DRAFT (a material edit of a submitted
  -- campaign first goes back to DRAFT through the transition function, which drops the approval).
  -- Name and description are not material and may change in any state.
  if new."status" <> 'DRAFT' and (
       new."channel" is distinct from old."channel" or new."campaignType" is distinct from old."campaignType"
    or new."category" is distinct from old."category"
    or new."audienceType" is distinct from old."audienceType" or new."audienceConfig" is distinct from old."audienceConfig"
    or new."templateId" is distinct from old."templateId" or new."senderIdentityId" is distinct from old."senderIdentityId"
    or new."subject" is distinct from old."subject" or new."body" is distinct from old."body"
    or new."tokens" is distinct from old."tokens" or new."utmDefaults" is distinct from old."utmDefaults"
    or new."quietHours" is distinct from old."quietHours" or new."throttlePerMinute" is distinct from old."throttlePerMinute"
    or new."scheduledAt" is distinct from old."scheduledAt" or new."scheduleTimezone" is distinct from old."scheduleTimezone"
    or new."recurrence" is distinct from old."recurrence" or new."missedRunPolicy" is distinct from old."missedRunPolicy"
    or new."audiencePolicy" is distinct from old."audiencePolicy" or new."maxRecipients" is distinct from old."maxRecipients"
    or new."budgetCredits" is distinct from old."budgetCredits" or new."trackingMode" is distinct from old."trackingMode"
  ) then
    raise exception 'CAMPAIGN_CONTENT_LOCKED' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.marketing_campaign_guard() from public;

drop trigger if exists marketing_campaign_guard on public."MarketingCampaign";
create trigger marketing_campaign_guard before insert or update on public."MarketingCampaign"
  for each row execute function public.marketing_campaign_guard();
alter table public."MarketingCampaign" enable always trigger marketing_campaign_guard;

-- ---------------------------------------------------------------------------------------------
-- 4. Runs: one per occurrence, unique occurrence and idempotency keys.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignRun" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionId" text not null,
  "kind" text not null default 'ONE_TIME' check ("kind" in ('ONE_TIME', 'RECURRING', 'RESEND', 'REMAINDER')),
  "parentRunId" text,
  -- The scheduled UTC instant (ISO 8601) for scheduled occurrences (P3-E5), or another stable key.
  "occurrenceKey" text not null check (char_length("occurrenceKey") between 1 and 128),
  "idempotencyKey" text not null check (char_length("idempotencyKey") between 1 and 200),
  "scheduledFor" timestamptz,
  "status" text not null default 'PENDING' check ("status" in ('PENDING', 'EXPANDING', 'DISPATCHING', 'COMPLETED', 'PARTIAL',
                                                                 'FAILED', 'PAUSED', 'CANCELLED', 'HELD', 'SKIPPED')),
  "statusReason" text check ("statusReason" is null or char_length("statusReason") <= 200),
  "executionOwnerId" text references public."User"(id),
  "cursor" jsonb,
  "leaseOwner" text,
  "leaseUntil" timestamptz,
  "generation" integer not null default 0 check ("generation" >= 0),
  "counts" jsonb not null default '{}'::jsonb check (jsonb_typeof("counts") = 'object'),
  "reasons" jsonb not null default '{}'::jsonb check (jsonb_typeof("reasons") = 'object'),
  "startedAt" timestamptz,
  "finishedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "MarketingCampaignRun_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignRun_version_fk" foreign key ("tenantId", "versionId")
    references public."MarketingCampaignVersion" ("tenantId", id),
  constraint "MarketingCampaignRun_tenant_id_key" unique ("tenantId", id),
  constraint "MarketingCampaignRun_occurrence_key" unique ("campaignId", "occurrenceKey"),
  constraint "MarketingCampaignRun_idempotency_key" unique ("tenantId", "idempotencyKey"),
  constraint "MarketingCampaignRun_parent_shape" check (("kind" in ('RESEND', 'REMAINDER')) = ("parentRunId" is not null))
);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRun_parent_fk' and conrelid = 'public."MarketingCampaignRun"'::regclass) then
    alter table public."MarketingCampaignRun" add constraint "MarketingCampaignRun_parent_fk"
      foreign key ("tenantId", "parentRunId") references public."MarketingCampaignRun" ("tenantId", id);
  end if;
end $$;
create index if not exists "MarketingCampaignRun_campaign_idx" on public."MarketingCampaignRun" ("tenantId", "campaignId", "createdAt" desc);
create index if not exists "MarketingCampaignRun_active_idx" on public."MarketingCampaignRun" ("leaseUntil")
  where "status" in ('PENDING', 'EXPANDING', 'DISPATCHING');

-- ---------------------------------------------------------------------------------------------
-- 5. "MarketingCampaignRecipient" extension.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaignRecipient"
  add column if not exists "runId" text,
  add column if not exists "channel" text,
  add column if not exists "recipientId" text,
  add column if not exists "normalizedAddress" text,
  add column if not exists "variantKey" text,
  add column if not exists "bucket" integer,
  add column if not exists "eligibility" text,
  add column if not exists "exclusionReason" text,
  add column if not exists "reservationId" text;

alter table public."MarketingCampaignRecipient" drop constraint if exists "MarketingCampaignRecipient_status_check";
alter table public."MarketingCampaignRecipient" add constraint "MarketingCampaignRecipient_status_check"
  check ("status" in ('PENDING', 'QUEUED', 'SENT', 'FAILED', 'SUPPRESSED', 'READY', 'EXCLUDED', 'HELD', 'CANCELLED'));

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRecipient_p3_values_check' and conrelid = 'public."MarketingCampaignRecipient"'::regclass) then
    alter table public."MarketingCampaignRecipient" add constraint "MarketingCampaignRecipient_p3_values_check" check (
      ("channel" is null or "channel" in ('EMAIL', 'WHATSAPP', 'SMS'))
      and ("variantKey" is null or "variantKey" ~ '^[A-D]$')
      and ("bucket" is null or "bucket" between 0 and 9999)
      and ("eligibility" is null or "eligibility" in ('ELIGIBLE', 'EXCLUDED', 'HELD'))
      and ("exclusionReason" is null or char_length("exclusionReason") <= 64)
      and ("normalizedAddress" is null or char_length("normalizedAddress") <= 320)
      -- An engine recipient row always knows its run, channel and normalised address.
      and ("runId" is null or ("channel" is not null and "normalizedAddress" is not null))
    );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRecipient_run_fk' and conrelid = 'public."MarketingCampaignRecipient"'::regclass) then
    alter table public."MarketingCampaignRecipient" add constraint "MarketingCampaignRecipient_run_fk"
      foreign key ("tenantId", "runId") references public."MarketingCampaignRun" ("tenantId", id) on delete cascade;
  end if;
end $$;

-- The 0159 key stays for legacy rows only; engine rows are deduplicated per run, channel and address
-- (spec §14; audit F14). Legacy inserts name the predicate in ON CONFLICT (marketing-communications.ts).
create unique index if not exists "MarketingCampaignRecipient_legacy_entity_step_key"
  on public."MarketingCampaignRecipient" ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null;
drop index if exists public."MarketingCampaignRecipient_campaign_entity_step_key";
create unique index if not exists "MarketingCampaignRecipient_run_address_key"
  on public."MarketingCampaignRecipient" ("runId", "channel", "normalizedAddress") where "runId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. "CommunicationOutbox": campaign run and variant on each message (filled by WP-3F).
-- ---------------------------------------------------------------------------------------------
alter table public."CommunicationOutbox"
  add column if not exists "campaignRunId" text,
  add column if not exists "campaignVariantKey" text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'CommunicationOutbox_campaign_variant_check' and conrelid = 'public."CommunicationOutbox"'::regclass) then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_campaign_variant_check"
      check ("campaignVariantKey" is null or "campaignVariantKey" ~ '^[A-D]$') not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'CommunicationOutbox_campaign_run_fk' and conrelid = 'public."CommunicationOutbox"'::regclass) then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_campaign_run_fk"
      foreign key ("tenantId", "campaignRunId") references public."MarketingCampaignRun" ("tenantId", id) not valid;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 7. Row security and grants on the new tables.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  tables constant text[] := array['MarketingCampaignVersion', 'MarketingCampaignVariant', 'MarketingCampaignRun'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      -- Versions and variants are append-only for the app (the trigger refuses UPDATE/DELETE anyway; the
      -- runner and harden-db-roles.sql keep them in their append-only lists).
      if t = 'MarketingCampaignRun' then
        execute format('grant select, insert, update, delete on public.%I to crm_app', t);
      else
        execute format('grant select, insert on public.%I to crm_app', t);
      end if;
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 8. The campaigns feature key (0179) is now built: switchable per workspace, still off by default
--    (no entitlement row is written; missing row = off, src/lib/module-availability.ts).
-- ---------------------------------------------------------------------------------------------
update public."PlatformModule"
   set description = 'Email campaigns on the Communications engine: drafts, frozen versions, review and scheduling. Sending campaigns is not available yet.'
 where key = 'COMMUNICATIONS_EMAIL_CAMPAIGNS'
   and description is distinct from 'Email campaigns on the Communications engine: drafts, frozen versions, review and scheduling. Sending campaigns is not available yet.';

comment on column public."MarketingCampaign"."engine" is 'P3 WP-3A: LEGACY (B10 path, unchanged) or COMM_V1 (Communications campaign engine). Immutable.';
comment on column public."MarketingCampaign"."lockVersion" is 'P3 WP-3A: optimistic concurrency for engine campaigns; the guard trigger bumps it on every change.';
comment on table public."MarketingCampaignVersion" is 'P3 WP-3A: immutable frozen campaign content (material fields only) with its SHA-256 content hash.';
comment on table public."MarketingCampaignVariant" is 'P3 WP-3A: immutable per-version variants (A..D).';
comment on table public."MarketingCampaignRun" is 'P3 WP-3A: one row per campaign occurrence; unique occurrence and idempotency keys. Created by WP-3E/3F only.';
