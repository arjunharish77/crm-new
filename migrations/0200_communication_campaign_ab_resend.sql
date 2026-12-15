-- Communications P3 WP-3I: A/B tests and resends (docs/communications-p3/P3_PLAN.md §5 WP-3I, §6.10; spec §14;
-- owner decisions P3-Q7 tracking on by default, P3-Q10 the author picks the winner (an optional rule is
-- labelled "not proof"), P3-Q11 unlimited resends with the tracking caveat, P3-Q14 no default frequency
-- limit, P3-12 the budget cap applies per run and resends share their original run's budget).
-- Numbered 0200: 0198 is the tenant branding work and 0199 is WP-3L's analytics. This migration does not
-- depend on 0199 (it touches only the campaign, run, recipient, variant, run-history and outbox tables).
--
-- Additive and idempotent. The previous CRM image keeps working: it never reads the new column, never writes
-- variant E, and never writes the new run-history kinds.
--
--   "MarketingCampaign"."abTest"   the draft's A/B settings and variants B-E (variant A stays in the
--                                  campaign's own subject / template / sender columns). Frozen outside DRAFT
--                                  like the rest of an engine campaign's content (own trigger, so the 0193
--                                  guard function is not redefined again). Frozen into the version content.
--   Variant keys A-E               the variant, recipient and outbox checks allow a fifth variant (spec:
--                                  2-5 variants). The send intent's own campaign.variantKey pattern (A-D) is
--                                  unchanged here; submit refuses E until it accepts it (WP-3I report).
--   "MarketingCampaignRunEvent"    new kinds VARIANTS_ASSIGNED, AWAITING_WINNER, WINNER_SELECTED,
--                                  MATERIALIZED (counts and reason codes only, still append-only).
--   "MarketingCampaignRun"         at most one REMAINDER run per test run (unique partial index).
--   "MarketingCampaignRecipient"   an index for reading a run's dispatched / held rows in id order (the
--                                  source of remainder and resend runs).
--
-- No new table, so the append-only hardening lists are unchanged; MarketingCampaignRunEvent stays in all four.
-- Row security and grants are unchanged (no new table). Timeouts as 0165-0196. The runner applies this file
-- in one transaction. Works when run by the non-superuser migration owner (no CREATEROLE, no BYPASSRLS).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ---------------------------------------------------------------------------------------------
-- 1. The draft's A/B settings.
-- ---------------------------------------------------------------------------------------------
alter table public."MarketingCampaign" add column if not exists "abTest" jsonb;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaign_ab_test_check' and conrelid = 'public."MarketingCampaign"'::regclass) then
    alter table public."MarketingCampaign" add constraint "MarketingCampaign_ab_test_check" check (
      "abTest" is null or (
        jsonb_typeof("abTest") = 'object'
        and pg_column_size("abTest") <= 16384
        and jsonb_typeof("abTest"->'variants') = 'array'
        and jsonb_array_length("abTest"->'variants') between 1 and 4
        and ("engine" = 'COMM_V1')
      ));
  end if;
end $$;

-- What an engine campaign sends changes only while it is a DRAFT (0186/0193 guard); the A/B settings too.
create or replace function public.marketing_campaign_ab_frozen() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  if new."engine" = 'COMM_V1' and new."status" <> 'DRAFT' and new."abTest" is distinct from old."abTest" then
    raise exception 'CAMPAIGN_CONTENT_LOCKED' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.marketing_campaign_ab_frozen() from public;

drop trigger if exists marketing_campaign_ab_frozen on public."MarketingCampaign";
create trigger marketing_campaign_ab_frozen before update of "abTest", "status" on public."MarketingCampaign"
  for each row execute function public.marketing_campaign_ab_frozen();
alter table public."MarketingCampaign" enable always trigger marketing_campaign_ab_frozen;

-- ---------------------------------------------------------------------------------------------
-- 2. Variant keys A-E.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  c record;
begin
  -- The 0186 inline check on the variant table ("variantKey" ~ '^[A-D]$'), whatever it was named.
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public."MarketingCampaignVariant"'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) like '%variantKey%' and pg_get_constraintdef(con.oid) like '%A-D%'
  loop
    execute format('alter table public."MarketingCampaignVariant" drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignVariant_key_range' and conrelid = 'public."MarketingCampaignVariant"'::regclass) then
    alter table public."MarketingCampaignVariant" add constraint "MarketingCampaignVariant_key_range" check ("variantKey" ~ '^[A-E]$');
  end if;
end $$;

-- The recipient check (0186) is redefined with the wider key range; everything else in it is unchanged.
-- Added NOT VALID then validated, so the scan runs without blocking writers.
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'MarketingCampaignRecipient_p3_values_check'
              and conrelid = 'public."MarketingCampaignRecipient"'::regclass
              and pg_get_constraintdef(oid) like '%A-D%') then
    alter table public."MarketingCampaignRecipient" drop constraint "MarketingCampaignRecipient_p3_values_check";
  end if;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRecipient_p3_values_check' and conrelid = 'public."MarketingCampaignRecipient"'::regclass) then
    alter table public."MarketingCampaignRecipient" add constraint "MarketingCampaignRecipient_p3_values_check" check (
      ("channel" is null or "channel" in ('EMAIL', 'WHATSAPP', 'SMS'))
      and ("variantKey" is null or "variantKey" ~ '^[A-E]$')
      and ("bucket" is null or "bucket" between 0 and 9999)
      and ("eligibility" is null or "eligibility" in ('ELIGIBLE', 'EXCLUDED', 'HELD'))
      and ("exclusionReason" is null or char_length("exclusionReason") <= 64)
      and ("normalizedAddress" is null or char_length("normalizedAddress") <= 320)
      and ("runId" is null or ("channel" is not null and "normalizedAddress" is not null))
    ) not valid;
    alter table public."MarketingCampaignRecipient" validate constraint "MarketingCampaignRecipient_p3_values_check";
  end if;
end $$;

-- The outbox check stays NOT VALID (as 0186 left it: old rows are not scanned), with the wider range.
do $$
begin
  if exists (select 1 from pg_constraint where conname = 'CommunicationOutbox_campaign_variant_check'
              and conrelid = 'public."CommunicationOutbox"'::regclass
              and pg_get_constraintdef(oid) like '%A-D%') then
    alter table public."CommunicationOutbox" drop constraint "CommunicationOutbox_campaign_variant_check";
  end if;
  if not exists (select 1 from pg_constraint where conname = 'CommunicationOutbox_campaign_variant_check' and conrelid = 'public."CommunicationOutbox"'::regclass) then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_campaign_variant_check"
      check ("campaignVariantKey" is null or "campaignVariantKey" ~ '^[A-E]$') not valid;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 3. Run history: the A/B and follow-up kinds (still append-only; the 0196 trigger is unchanged).
-- ---------------------------------------------------------------------------------------------
do $$
declare
  c record;
begin
  for c in
    select con.conname from pg_constraint con
     where con.conrelid = 'public."MarketingCampaignRunEvent"'::regclass and con.contype = 'c'
       and pg_get_constraintdef(con.oid) like '%kind%' and pg_get_constraintdef(con.oid) like '%RELEASED%'
       and pg_get_constraintdef(con.oid) not like '%WINNER_SELECTED%'
  loop
    execute format('alter table public."MarketingCampaignRunEvent" drop constraint %I', c.conname);
  end loop;
  if not exists (select 1 from pg_constraint where conname = 'MarketingCampaignRunEvent_kind_range' and conrelid = 'public."MarketingCampaignRunEvent"'::regclass) then
    alter table public."MarketingCampaignRunEvent" add constraint "MarketingCampaignRunEvent_kind_range" check ("kind" in (
      'STARTED', 'HELD', 'DISPATCHING', 'CHUNK', 'CHUNK_REFUSED', 'WAITING', 'PAUSED', 'RESUMED',
      'CANCELLED', 'STALLED', 'COMPLETED', 'PARTIAL', 'FAILED', 'SKIPPED', 'RECOVERED', 'RELEASED',
      'VARIANTS_ASSIGNED', 'AWAITING_WINNER', 'WINNER_SELECTED', 'MATERIALIZED'));
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. Follow-up runs.
-- ---------------------------------------------------------------------------------------------
-- One remainder per test run (created when the test run completes; a concurrent completion can't add a second).
create unique index if not exists "MarketingCampaignRun_one_remainder_key"
  on public."MarketingCampaignRun" ("parentRunId") where "kind" = 'REMAINDER';
-- Resends of a run, newest first (the family's latest send and the "one active resend" check).
create index if not exists "MarketingCampaignRun_parent_idx"
  on public."MarketingCampaignRun" ("tenantId", "parentRunId", "createdAt" desc) where "parentRunId" is not null;
-- A run's dispatched and held rows in id order: the source of its remainder and resend runs.
create index if not exists "MarketingCampaignRecipient_followup_source_idx"
  on public."MarketingCampaignRecipient" ("runId", id) where "runId" is not null and "status" in ('QUEUED', 'HELD');

comment on column public."MarketingCampaign"."abTest" is 'P3 WP-3I: draft A/B settings (variants B-E, test share, metric, window, winner rule, seed). Frozen outside DRAFT; copied into the version content.';
comment on function public.marketing_campaign_ab_frozen() is 'P3 WP-3I: an engine campaign''s A/B settings change only while it is a DRAFT.';
comment on index public."MarketingCampaignRun_one_remainder_key" is 'P3 WP-3I: at most one remainder run per A/B test run.';
