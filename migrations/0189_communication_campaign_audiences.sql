-- Communications P3 WP-3D: campaign audiences (docs/communications-p3/P3_PLAN.md §5 WP-3D, §6.4, §6.5, §7 M3-1
-- "MarketingCampaignAudienceSnapshot"; spec §14 audiences; owner decisions P3-Q9 snapshot for one-time
-- campaigns, recurring always dynamic, consent and suppression re-checked at send; P3-Q16 existing CRM
-- records only; P3-Q14 no default frequency limit).
--
-- Additive only. Nothing here sends, writes a send intent or touches the outbox.
--   "MarketingCampaignAudienceDefinition"     APPEND-ONLY. One frozen audience definition per campaign
--                                              version: source, frozen filter AST, policy (Q9), consent
--                                              purpose, approved cap, the fields it reads and the record of
--                                              the field-permission check, with a SHA-256 hash.
--   "MarketingCampaignAudienceSnapshot"       One per version in SNAPSHOT mode: build state, keyset cursor,
--                                              lease + generation fence, member count, chained membership
--                                              hash. Built in bounded chunks by the snapshot job.
--   "MarketingCampaignAudienceSnapshotMember" APPEND-ONLY. The frozen records (entity ids, never addresses).
--   "MarketingCampaignAudienceExclusion"      APPEND-ONLY. Records of a run excluded without a recipient row
--                                              of their own (no email, invalid address, duplicate address,
--                                              field not permitted, not visible); duplicates carry the P1
--                                              address hash, never the address.
--   "MarketingCampaignRecipient"              index (runId, eligibility, id) for counts and keyset dispatch.
--   "MarketingCampaign"                       engine audience types widened to FILTER and OPPORTUNITY (CRM
--                                              records only; MANUAL stays refused on the engine, Q16).
--
-- Row security: the 0180 `tenant_scope` policy shape (enabled, not forced), as 0186. Grants: crm_app when it
-- exists (append-only tables: SELECT and INSERT only), nothing to comm_service, nothing to PUBLIC. The
-- runner (scripts/db-migrate-local.js APPEND_ONLY_TABLES) and deploy/vps/sql/harden-db-roles.sql keep the
-- three append-only tables at SELECT + INSERT for the app login; check-db-roles.sql checks it.
-- Timeouts as 0165-0188. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- 1. Engine audience types: CRM records only (lead list, saved view, lead filter, opportunity filter).
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaign" drop constraint if exists "MarketingCampaign_audienceType_check";
alter table public."MarketingCampaign" add constraint "MarketingCampaign_audienceType_check"
  check ("audienceType" in ('LEAD_LIST', 'SAVED_VIEW', 'MANUAL', 'FILTER', 'OPPORTUNITY'));
do $$
begin
  -- Legacy campaigns keep exactly their old audience types.
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_legacy_audience_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_legacy_audience_check"
      check ("engine" = 'COMM_V1' or "audienceType" in ('LEAD_LIST', 'SAVED_VIEW', 'MANUAL'));
  end if;
end $$;
-- The WP-3A engine shape, widened from (LEAD_LIST, SAVED_VIEW) to the four CRM-record sources.
alter table public."MarketingCampaign" drop constraint if exists "MarketingCampaign_comm_shape";
alter table public."MarketingCampaign" add constraint "MarketingCampaign_comm_shape" check (
  "engine" <> 'COMM_V1' or (
    "channel" = 'EMAIL' and "campaignType" = 'BROADCAST' and "audienceType" in ('LEAD_LIST', 'SAVED_VIEW', 'FILTER', 'OPPORTUNITY')
    and "providerConfigId" is null
  ));

-- ---------------------------------------------------------------------------------------------
-- 2. Frozen audience definition (append-only, one per version).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignAudienceDefinition" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionId" text not null,
  "schemaVersion" integer not null default 1 check ("schemaVersion" between 1 and 1000),
  "sourceType" text not null check ("sourceType" in ('LEAD_LIST', 'SAVED_VIEW', 'FILTER', 'OPPORTUNITY')),
  "recordModule" text not null check ("recordModule" in ('LEAD', 'OPPORTUNITY')),
  "policy" text not null check ("policy" in ('SNAPSHOT', 'DYNAMIC')),
  "policyForced" boolean not null default false,
  "purposeKey" text not null check ("purposeKey" ~ '^[a-z][a-z0-9_]{1,39}$'),
  "maxRecipients" integer check ("maxRecipients" is null or "maxRecipients" between 1 and 10000000),
  -- The canonical definition (src/lib/communication-audiences/definition.ts FrozenAudienceDefinition).
  "definition" jsonb not null check (jsonb_typeof("definition") = 'object' and pg_column_size("definition") <= 65536),
  "definitionHash" text not null check ("definitionHash" ~ '^[0-9a-f]{64}$'),
  -- Who the field-permission check ran for, when, and the fields it allowed (field keys, no record data).
  "permissionCheck" jsonb not null check (jsonb_typeof("permissionCheck") = 'object' and pg_column_size("permissionCheck") <= 16384),
  "createdBy" text not null references public."User"(id),
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignAudienceDefinition_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceDefinition_version_fk" foreign key ("tenantId", "versionId")
    references public."MarketingCampaignVersion" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceDefinition_tenant_id_key" unique ("tenantId", id),
  constraint "MarketingCampaignAudienceDefinition_version_key" unique ("tenantId", "versionId")
);
create index if not exists "MarketingCampaignAudienceDefinition_campaign_idx"
  on public."MarketingCampaignAudienceDefinition" ("tenantId", "campaignId", "createdAt" desc);

-- ---------------------------------------------------------------------------------------------
-- 3. Snapshot header (one per version, SNAPSHOT policy) and its append-only members.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignAudienceSnapshot" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "versionId" text not null,
  "definitionId" text not null,
  "status" text not null default 'PENDING' check ("status" in ('PENDING', 'BUILDING', 'READY', 'FAILED')),
  "statusReason" text check ("statusReason" is null or char_length("statusReason") <= 200),
  "recordModule" text not null check ("recordModule" in ('LEAD', 'OPPORTUNITY')),
  -- Keyset cursor (last entity id written), lease and generation fence (a taken-over lease bumps it).
  "cursor" text check ("cursor" is null or char_length("cursor") <= 128),
  "leaseOwner" text check ("leaseOwner" is null or char_length("leaseOwner") <= 200),
  "leaseUntil" timestamptz,
  "generation" integer not null default 0 check ("generation" >= 0),
  "chunkSize" integer not null default 500 check ("chunkSize" between 1 and 1000),
  "chunks" integer not null default 0 check ("chunks" >= 0),
  "memberCount" integer not null default 0 check ("memberCount" between 0 and 10000000),
  -- SHA-256 chained over the member ids chunk by chunk (h = sha256(h_prev || ids)); final when READY.
  "membershipHash" text check ("membershipHash" is null or "membershipHash" ~ '^[0-9a-f]{64}$'),
  "startedAt" timestamptz,
  "completedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "MarketingCampaignAudienceSnapshot_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceSnapshot_version_fk" foreign key ("tenantId", "versionId")
    references public."MarketingCampaignVersion" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceSnapshot_definition_fk" foreign key ("tenantId", "definitionId")
    references public."MarketingCampaignAudienceDefinition" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceSnapshot_tenant_id_key" unique ("tenantId", id),
  constraint "MarketingCampaignAudienceSnapshot_version_key" unique ("tenantId", "versionId"),
  constraint "MarketingCampaignAudienceSnapshot_ready_shape" check ("status" <> 'READY' or ("membershipHash" is not null and "completedAt" is not null))
);
create index if not exists "MarketingCampaignAudienceSnapshot_due_idx"
  on public."MarketingCampaignAudienceSnapshot" ("leaseUntil", "createdAt") where "status" in ('PENDING', 'BUILDING');

create table if not exists public."MarketingCampaignAudienceSnapshotMember" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "snapshotId" text not null,
  "entityType" text not null check ("entityType" in ('LEAD', 'OPPORTUNITY')),
  "entityId" text not null check (char_length("entityId") between 1 and 128),
  -- The lead whose email is used (the record itself for a lead; the linked lead for an opportunity).
  "leadId" text check ("leadId" is null or char_length("leadId") <= 128),
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignAudienceSnapshotMember_snapshot_fk" foreign key ("tenantId", "snapshotId")
    references public."MarketingCampaignAudienceSnapshot" ("tenantId", id) on delete cascade,
  -- One snapshot holds one record module, so the entity id alone is the keyset order and the dedupe key.
  constraint "MarketingCampaignAudienceSnapshotMember_entity_key" unique ("snapshotId", "entityId")
);

-- ---------------------------------------------------------------------------------------------
-- 4. Run exclusions without a recipient row (append-only).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."MarketingCampaignAudienceExclusion" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id),
  "campaignId" text not null,
  "runId" text not null,
  "channel" text not null default 'EMAIL' check ("channel" in ('EMAIL')),
  "entityType" text not null check ("entityType" in ('LEAD', 'OPPORTUNITY')),
  "entityId" text not null check (char_length("entityId") between 1 and 128),
  "reason" text not null check ("reason" in ('NO_EMAIL', 'INVALID_ADDRESS', 'DUPLICATE_ADDRESS', 'FIELD_NOT_PERMITTED', 'NOT_VISIBLE')),
  -- DUPLICATE_ADDRESS only: the P1 recipient hash of the shared address (never the address itself).
  "addressHash" text check ("addressHash" is null or "addressHash" ~ '^[0-9a-f]{64}$'),
  "createdAt" timestamptz not null default now(),
  constraint "MarketingCampaignAudienceExclusion_run_fk" foreign key ("tenantId", "runId")
    references public."MarketingCampaignRun" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceExclusion_campaign_fk" foreign key ("tenantId", "campaignId")
    references public."MarketingCampaign" ("tenantId", id) on delete cascade,
  constraint "MarketingCampaignAudienceExclusion_entity_key" unique ("runId", "entityType", "entityId"),
  constraint "MarketingCampaignAudienceExclusion_hash_shape" check (("reason" = 'DUPLICATE_ADDRESS') = ("addressHash" is not null))
);
create index if not exists "MarketingCampaignAudienceExclusion_reason_idx"
  on public."MarketingCampaignAudienceExclusion" ("tenantId", "runId", "reason");

-- ---------------------------------------------------------------------------------------------
-- 5. Recipient rows: counts per run and keyset reads by eligibility.
-- ---------------------------------------------------------------------------------------------
create index if not exists "MarketingCampaignRecipient_run_eligibility_idx"
  on public."MarketingCampaignRecipient" ("runId", "eligibility", id) where "runId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 6. Append-only guards. A row never changes; it is deleted only when its parent is already gone (the
--    ON DELETE CASCADE of a campaign / run / snapshot removal), never on its own.
-- ---------------------------------------------------------------------------------------------
create or replace function public.marketing_audience_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'AUDIENCE_ROW_IMMUTABLE' using errcode = '42501';
  end if;
  -- Cascades can reach a row through more than one parent in any order, so a delete is refused only
  -- while EVERY parent it hangs from still exists. One block per table: PL/pgSQL parses an expression on
  -- first use, so a column another table lacks (old."versionId") is never parsed for it.
  if tg_table_name = 'MarketingCampaignAudienceDefinition' then
    if exists (select 1 from public."MarketingCampaign" c where c."tenantId" = old."tenantId" and c.id = old."campaignId")
       and exists (select 1 from public."MarketingCampaignVersion" v where v."tenantId" = old."tenantId" and v.id = old."versionId") then
      raise exception 'AUDIENCE_ROW_IMMUTABLE' using errcode = '42501';
    end if;
  elsif tg_table_name = 'MarketingCampaignAudienceSnapshotMember' then
    if exists (select 1 from public."MarketingCampaignAudienceSnapshot" s where s."tenantId" = old."tenantId" and s.id = old."snapshotId") then
      raise exception 'AUDIENCE_ROW_IMMUTABLE' using errcode = '42501';
    end if;
  elsif tg_table_name = 'MarketingCampaignAudienceExclusion' then
    if exists (select 1 from public."MarketingCampaign" c where c."tenantId" = old."tenantId" and c.id = old."campaignId")
       and exists (select 1 from public."MarketingCampaignRun" r where r."tenantId" = old."tenantId" and r.id = old."runId") then
      raise exception 'AUDIENCE_ROW_IMMUTABLE' using errcode = '42501';
    end if;
  end if;
  return old;
end $$;
revoke all on function public.marketing_audience_append_only() from public;

do $$
declare
  t text;
  trig text;
begin
  foreach t in array array['MarketingCampaignAudienceDefinition', 'MarketingCampaignAudienceSnapshotMember', 'MarketingCampaignAudienceExclusion'] loop
    trig := 'marketing_audience_append_only';
    execute format('drop trigger if exists %I on public.%I', trig, t);
    execute format('create trigger %I before update or delete on public.%I for each row execute function public.marketing_audience_append_only()', trig, t);
    execute format('alter table public.%I enable always trigger %I', t, trig);
  end loop;
end $$;

-- A snapshot that is READY is frozen: its members, count and hash can't change afterwards.
create or replace function public.marketing_audience_snapshot_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if new."tenantId" is distinct from old."tenantId" or new."versionId" is distinct from old."versionId"
     or new."campaignId" is distinct from old."campaignId" or new."definitionId" is distinct from old."definitionId" then
    raise exception 'AUDIENCE_SNAPSHOT_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;
  if old."status" = 'READY' and (new."status" is distinct from old."status" or new."memberCount" is distinct from old."memberCount"
     or new."membershipHash" is distinct from old."membershipHash" or new."cursor" is distinct from old."cursor") then
    raise exception 'AUDIENCE_SNAPSHOT_FROZEN' using errcode = '42501';
  end if;
  new."updatedAt" := now();
  return new;
end $$;
revoke all on function public.marketing_audience_snapshot_guard() from public;
drop trigger if exists marketing_audience_snapshot_guard on public."MarketingCampaignAudienceSnapshot";
create trigger marketing_audience_snapshot_guard before update on public."MarketingCampaignAudienceSnapshot"
  for each row execute function public.marketing_audience_snapshot_guard();
alter table public."MarketingCampaignAudienceSnapshot" enable always trigger marketing_audience_snapshot_guard;

-- Members are added only while their snapshot is being built.
create or replace function public.marketing_audience_member_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public."MarketingCampaignAudienceSnapshot" s
                 where s."tenantId" = new."tenantId" and s.id = new."snapshotId" and s."status" in ('PENDING', 'BUILDING')) then
    raise exception 'AUDIENCE_SNAPSHOT_NOT_BUILDING' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.marketing_audience_member_guard() from public;
drop trigger if exists marketing_audience_member_guard on public."MarketingCampaignAudienceSnapshotMember";
create trigger marketing_audience_member_guard before insert on public."MarketingCampaignAudienceSnapshotMember"
  for each row execute function public.marketing_audience_member_guard();
alter table public."MarketingCampaignAudienceSnapshotMember" enable always trigger marketing_audience_member_guard;

-- ---------------------------------------------------------------------------------------------
-- 7. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  tables constant text[] := array['MarketingCampaignAudienceDefinition', 'MarketingCampaignAudienceSnapshot',
                                  'MarketingCampaignAudienceSnapshotMember', 'MarketingCampaignAudienceExclusion'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      if t = 'MarketingCampaignAudienceSnapshot' then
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

comment on table public."MarketingCampaignAudienceDefinition" is 'P3 WP-3D: append-only frozen audience definition per campaign version (source, frozen filters, policy, purpose, cap, field-permission check, hash).';
comment on table public."MarketingCampaignAudienceSnapshot" is 'P3 WP-3D: snapshot build state per version (SNAPSHOT policy); chunked keyset build under a lease with a generation fence. READY is frozen.';
comment on table public."MarketingCampaignAudienceSnapshotMember" is 'P3 WP-3D: append-only snapshot members (record ids only, never addresses).';
comment on table public."MarketingCampaignAudienceExclusion" is 'P3 WP-3D: append-only run exclusions without a recipient row (no email, invalid, duplicate, field not permitted, not visible).';
