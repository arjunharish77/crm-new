-- Communications P3 WP-3H: campaign approvals (docs/communications-p3/P3_PLAN.md §5 WP-3H, §6.9; spec §14;
-- owner decisions P3-Q3 rights "Email campaigns: Manage/Approve" with no self-approval, P3-Q4 no approvals
-- by default and no platform review).
--
-- Additive only:
--   "CommunicationApprovalPolicy"   per-workspace approval rules, OFF by default (a missing or disabled
--                                   policy means "no approval"; P3-Q4). Conditions (purpose, recipient
--                                   count, budget, recurring) and 1-2 levels, each with an approver rule.
--                                   "version" moves on every change so a request records exactly the rule
--                                   that applied. Changes are audited by the app ("AuditLog").
--   "CommunicationApprovalRequest"  one row per approval level of a submitted engine campaign, BOUND to the
--                                   campaign version and its SHA-256 content hash (MarketingCampaignVersion).
--                                   Level 2 exists only after level 1 is approved. An approval is final; a
--                                   later material change marks it invalidated (never edited away).
--   marketing_campaign_policy_approval   an engine campaign approved under a policy (basis POLICY) must
--                                   have every level approved for the approved version, the last by the
--                                   campaign's approver.
--   marketing_campaign_guard (0186) redefined with one more system transition, SCHEDULED -> FAILED
--                                   (a one-time campaign's only occurrence skipped; coordinator ruling),
--                                   and "purposeKey" added to the content frozen outside DRAFT.
--   "MarketingCampaign"."purposeKey" the campaign's chosen consent purpose (WP-3D report §7).
--
-- The request guard refuses self-decisions in the database too: the campaign's author, its submitter, the
-- author of the bound version and the person who opened the request can't approve or reject a level, and
-- the same person can't approve two levels of one version.
--
-- Row security: the 0180 `tenant_scope` policy shape (enabled, not forced). Grants: full DML to crm_app
-- when that role exists (check-db-roles.sql check 14; the triggers refuse what the app must not do), nothing
-- to comm_service, nothing to PUBLIC. Neither table is append-only, so the hardening lists are unchanged.
-- Timeouts as 0165-0186. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Policies (off by default).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationApprovalPolicy" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "name" text not null check (char_length(btrim("name")) between 1 and 120),
  "enabled" boolean not null default false,
  "priority" integer not null default 100 check ("priority" between 0 and 1000),
  "version" integer not null default 1 check ("version" >= 1),
  "conditions" jsonb not null default '{}'::jsonb check (jsonb_typeof("conditions") = 'object' and pg_column_size("conditions") <= 16384),
  "levels" jsonb not null check (jsonb_typeof("levels") = 'array' and jsonb_array_length("levels") between 1 and 2 and pg_column_size("levels") <= 16384),
  "archivedAt" timestamptz,
  "createdBy" text not null references public."User"(id),
  "updatedBy" text references public."User"(id),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationApprovalPolicy_tenant_id_key" unique ("tenantId", id),
  constraint "CommunicationApprovalPolicy_archived_disabled" check ("archivedAt" is null or "enabled" = false)
);
create index if not exists "CommunicationApprovalPolicy_active_idx"
  on public."CommunicationApprovalPolicy" ("tenantId", "priority") where "archivedAt" is null;

create or replace function public.communication_approval_policy_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new."version" <> 1 or new."archivedAt" is not null then
      raise exception 'APPROVAL_POLICY_INVALID_INITIAL_STATE' using errcode = '23514';
    end if;
    return new;
  end if;
  if new."tenantId" is distinct from old."tenantId" or new."createdBy" is distinct from old."createdBy" or new."createdAt" is distinct from old."createdAt" then
    raise exception 'APPROVAL_POLICY_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;
  -- Archived policies are final (requests keep a snapshot of the rule that applied).
  if old."archivedAt" is not null then
    raise exception 'APPROVAL_POLICY_ARCHIVED' using errcode = '42501';
  end if;
  -- Every change moves the version on, so a request can name the exact rule it was evaluated under.
  if (new."name", new."enabled", new."priority", new."conditions", new."levels", new."archivedAt")
     is distinct from (old."name", old."enabled", old."priority", old."conditions", old."levels", old."archivedAt") then
    new."version" := old."version" + 1;
  else
    new."version" := old."version";
  end if;
  return new;
end $$;
revoke all on function public.communication_approval_policy_guard() from public;

drop trigger if exists communication_approval_policy_guard on public."CommunicationApprovalPolicy";
create trigger communication_approval_policy_guard before insert or update on public."CommunicationApprovalPolicy"
  for each row execute function public.communication_approval_policy_guard();
alter table public."CommunicationApprovalPolicy" enable always trigger communication_approval_policy_guard;

-- ---------------------------------------------------------------------------------------------
-- 2. Approval requests bound to (version, content hash, policy version, level).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationApprovalRequest" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionId" text not null,
  "contentHash" text not null check ("contentHash" ~ '^[0-9a-f]{64}$'),
  "basis" text not null check ("basis" in ('POLICY', 'REQUESTED')),
  "policyId" text,
  "policyVersion" integer check ("policyVersion" is null or "policyVersion" >= 1),
  "policySnapshot" jsonb check ("policySnapshot" is null or (jsonb_typeof("policySnapshot") = 'object' and pg_column_size("policySnapshot") <= 32768)),
  "level" integer not null check ("level" between 1 and 2),
  "levelCount" integer not null check ("levelCount" between 1 and 2),
  "approverRule" jsonb not null check (jsonb_typeof("approverRule") = 'object' and pg_column_size("approverRule") <= 8192),
  "status" text not null default 'PENDING' check ("status" in ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  "requestedBy" text not null references public."User"(id),
  "decidedBy" text references public."User"(id),
  "decidedAt" timestamptz,
  "reason" text check ("reason" is null or char_length("reason") <= 1000),
  "invalidatedAt" timestamptz,
  "invalidationReason" text check ("invalidationReason" is null or char_length("invalidationReason") <= 200),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationApprovalRequest_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "CommunicationApprovalRequest_version_fk" foreign key ("tenantId", "versionId")
    references public."MarketingCampaignVersion" ("tenantId", id) on delete cascade,
  constraint "CommunicationApprovalRequest_tenant_id_key" unique ("tenantId", id),
  constraint "CommunicationApprovalRequest_level_order" check ("level" <= "levelCount"),
  constraint "CommunicationApprovalRequest_policy_shape" check (("basis" = 'POLICY') = ("policyId" is not null and "policyVersion" is not null and "policySnapshot" is not null)),
  constraint "CommunicationApprovalRequest_decided_shape" check (("status" in ('APPROVED', 'REJECTED')) = ("decidedBy" is not null and "decidedAt" is not null)),
  constraint "CommunicationApprovalRequest_reject_reason" check ("status" <> 'REJECTED' or char_length(btrim(coalesce("reason", ''))) > 0),
  constraint "CommunicationApprovalRequest_invalidation_shape" check (("invalidatedAt" is null) = ("invalidationReason" is null) and ("invalidatedAt" is null or "status" = 'APPROVED'))
);
-- At most one open level per campaign, and one live decision per (version, level).
create unique index if not exists "CommunicationApprovalRequest_one_pending_key"
  on public."CommunicationApprovalRequest" ("campaignId") where "status" = 'PENDING';
create unique index if not exists "CommunicationApprovalRequest_version_level_key"
  on public."CommunicationApprovalRequest" ("versionId", "level") where "status" in ('PENDING', 'APPROVED') and "invalidatedAt" is null;
create index if not exists "CommunicationApprovalRequest_inbox_idx"
  on public."CommunicationApprovalRequest" ("tenantId", "createdAt") where "status" = 'PENDING';
create index if not exists "CommunicationApprovalRequest_campaign_idx"
  on public."CommunicationApprovalRequest" ("tenantId", "campaignId", "createdAt");

create or replace function public.communication_approval_request_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  version_hash text;
  version_campaign text;
  version_author text;
  campaign_engine text;
  campaign_author text;
  campaign_submitter text;
  campaign_version text;
begin
  if tg_op = 'DELETE' then
    -- Requests are history: gone only with their campaign (ON DELETE CASCADE of a data wipe).
    if exists (select 1 from public."MarketingCampaign" c where c."tenantId" = old."tenantId" and c.id = old."campaignId") then
      raise exception 'APPROVAL_REQUEST_IMMUTABLE' using errcode = '42501';
    end if;
    return old;
  end if;

  select v."contentHash", v."campaignId", v."createdBy" into version_hash, version_campaign, version_author
    from public."MarketingCampaignVersion" v where v."tenantId" = new."tenantId" and v.id = new."versionId";
  select c.engine, c."createdBy", c."submittedBy", c."currentVersionId" into campaign_engine, campaign_author, campaign_submitter, campaign_version
    from public."MarketingCampaign" c where c."tenantId" = new."tenantId" and c.id = new."campaignId";

  if tg_op = 'INSERT' then
    if new."status" <> 'PENDING' or new."decidedBy" is not null or new."decidedAt" is not null or new."invalidatedAt" is not null then
      raise exception 'APPROVAL_REQUEST_INVALID_INITIAL_STATE' using errcode = '23514';
    end if;
    if campaign_engine is distinct from 'COMM_V1' then
      raise exception 'APPROVAL_REQUEST_ENGINE_ONLY' using errcode = '23514';
    end if;
    -- Bound to the version's real hash, of this campaign.
    if version_campaign is distinct from new."campaignId" or version_hash is distinct from new."contentHash" then
      raise exception 'APPROVAL_REQUEST_HASH_MISMATCH' using errcode = '23514';
    end if;
    -- Level 2 opens only after level 1 of the same version is approved (and still valid).
    if new."level" > 1 and not exists (
      select 1 from public."CommunicationApprovalRequest" r
       where r."tenantId" = new."tenantId" and r."versionId" = new."versionId" and r."level" = new."level" - 1
         and r."levelCount" = new."levelCount" and r."status" = 'APPROVED' and r."invalidatedAt" is null) then
      raise exception 'APPROVAL_REQUEST_LEVEL_ORDER' using errcode = '23514';
    end if;
    return new;
  end if;

  -- UPDATE: only the decision, then (for an approval) the invalidation, may change.
  if (new."tenantId", new."campaignId", new."versionId", new."contentHash", new."basis", new."policyId", new."policyVersion",
      new."policySnapshot", new."level", new."levelCount", new."approverRule", new."requestedBy", new."createdAt")
     is distinct from
     (old."tenantId", old."campaignId", old."versionId", old."contentHash", old."basis", old."policyId", old."policyVersion",
      old."policySnapshot", old."level", old."levelCount", old."approverRule", old."requestedBy", old."createdAt") then
    raise exception 'APPROVAL_REQUEST_IMMUTABLE' using errcode = '42501';
  end if;
  if old."status" <> 'PENDING' and (new."status", new."decidedBy", new."decidedAt", new."reason")
     is distinct from (old."status", old."decidedBy", old."decidedAt", old."reason") then
    raise exception 'APPROVAL_REQUEST_DECIDED' using errcode = '42501';
  end if;
  if old."invalidatedAt" is not null and (new."invalidatedAt", new."invalidationReason") is distinct from (old."invalidatedAt", old."invalidationReason") then
    raise exception 'APPROVAL_REQUEST_DECIDED' using errcode = '42501';
  end if;
  if old."status" = 'PENDING' and new."status" in ('APPROVED', 'REJECTED') then
    -- No self-decision (P3-Q3): author, submitter, version author, the requester.
    if new."decidedBy" = campaign_author or new."decidedBy" = campaign_submitter or new."decidedBy" = version_author
       or new."decidedBy" = new."requestedBy" then
      raise exception 'APPROVAL_SELF_DECISION' using errcode = '42501';
    end if;
    -- A request decides only the campaign's current version (bound hash = that version's hash).
    if campaign_version is distinct from new."versionId" or version_hash is distinct from new."contentHash" then
      raise exception 'APPROVAL_REQUEST_HASH_MISMATCH' using errcode = '23514';
    end if;
    if new."status" = 'APPROVED' and exists (
      select 1 from public."CommunicationApprovalRequest" r
       where r."tenantId" = new."tenantId" and r."versionId" = new."versionId" and r.id <> new.id
         and r."status" = 'APPROVED' and r."invalidatedAt" is null and r."decidedBy" = new."decidedBy") then
      raise exception 'APPROVAL_SAME_APPROVER' using errcode = '42501';
    end if;
  end if;
  new."updatedAt" := now();
  return new;
end $$;
revoke all on function public.communication_approval_request_guard() from public;

drop trigger if exists communication_approval_request_guard on public."CommunicationApprovalRequest";
create trigger communication_approval_request_guard before insert or update or delete on public."CommunicationApprovalRequest"
  for each row execute function public.communication_approval_request_guard();
alter table public."CommunicationApprovalRequest" enable always trigger communication_approval_request_guard;

-- ---------------------------------------------------------------------------------------------
-- 3. A campaign approved under a policy has every level approved for that version.
-- ---------------------------------------------------------------------------------------------
create or replace function public.marketing_campaign_policy_approval() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
declare
  levels integer;
  approved integer;
  last_approver text;
begin
  if new."engine" = 'COMM_V1' and old."status" = 'PENDING_APPROVAL' and new."status" = 'APPROVED' and new."approvalBasis" = 'POLICY' then
    select max(r."levelCount"), count(distinct r."level"), max(r."decidedBy") filter (where r."level" = r."levelCount")
      into levels, approved, last_approver
      from public."CommunicationApprovalRequest" r
      join public."MarketingCampaignVersion" v on v."tenantId" = r."tenantId" and v.id = r."versionId"
     where r."tenantId" = new."tenantId" and r."campaignId" = new.id and r."versionId" = new."approvedVersionId"
       and r."contentHash" = v."contentHash" and r."status" = 'APPROVED' and r."invalidatedAt" is null;
    if levels is null or approved <> levels or last_approver is distinct from new."approvedBy" then
      raise exception 'CAMPAIGN_POLICY_APPROVAL_INCOMPLETE' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.marketing_campaign_policy_approval() from public;

drop trigger if exists marketing_campaign_policy_approval on public."MarketingCampaign";
create trigger marketing_campaign_policy_approval before update on public."MarketingCampaign"
  for each row execute function public.marketing_campaign_policy_approval();
alter table public."MarketingCampaign" enable always trigger marketing_campaign_policy_approval;

-- The campaign's chosen consent purpose (WP-3D/WP-3H): frozen into the version content and used when the
-- audience is frozen (default when null: the workspace's first active marketing purpose). Material, so the
-- guard below freezes it outside DRAFT.
alter table public."MarketingCampaign" add column if not exists "purposeKey" text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_purpose_key_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_purpose_key_check"
      check ("purposeKey" is null or "purposeKey" ~ '^[a-z][a-z0-9_]{1,39}$');
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. The campaign guard (0186) gains one system transition: SCHEDULED -> FAILED, for a one-time campaign
--    whose only occurrence was skipped (coordinator ruling, 14 Dec 2026: reason OCCURRENCE_MISSED, used by
--    the WP-3E materializer; the app never offers it to a person). The function is redefined whole
--    (create or replace: idempotent); the trigger from 0186 keeps pointing at it. It also freezes the new
--    "purposeKey" column outside DRAFT. Everything else is unchanged from 0186.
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

  -- BEGIN CAMPAIGN_TRANSITIONS (kept equal to src/lib/communication-campaigns/state-machine.ts; supersedes 0186's copy)
  if new."status" is distinct from old."status" and not exists (
    select 1 from (values
      ('DRAFT', 'VALIDATING'), ('DRAFT', 'CANCELLED'),
      ('VALIDATING', 'DRAFT'), ('VALIDATING', 'PENDING_APPROVAL'), ('VALIDATING', 'APPROVED'),
      ('PENDING_APPROVAL', 'APPROVED'), ('PENDING_APPROVAL', 'REJECTED'), ('PENDING_APPROVAL', 'DRAFT'),
      ('REJECTED', 'DRAFT'),
      ('APPROVED', 'SCHEDULED'), ('APPROVED', 'RUNNING'), ('APPROVED', 'DRAFT'), ('APPROVED', 'CANCELLED'),
      ('SCHEDULED', 'RUNNING'), ('SCHEDULED', 'PAUSED'), ('SCHEDULED', 'CANCELLED'), ('SCHEDULED', 'DRAFT'), ('SCHEDULED', 'FAILED'),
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
    or new."purposeKey" is distinct from old."purposeKey"
  ) then
    raise exception 'CAMPAIGN_CONTENT_LOCKED' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.marketing_campaign_guard() from public;

-- ---------------------------------------------------------------------------------------------
-- 5. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  tables constant text[] := array['CommunicationApprovalPolicy', 'CommunicationApprovalRequest'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

comment on table public."CommunicationApprovalPolicy" is 'P3 WP-3H: per-workspace campaign approval rules; off by default (P3-Q4). version moves on every change.';
comment on table public."CommunicationApprovalRequest" is 'P3 WP-3H: one row per approval level, bound to (campaign version, content hash, policy version). Decisions are final; invalidation is recorded, never edited away.';
