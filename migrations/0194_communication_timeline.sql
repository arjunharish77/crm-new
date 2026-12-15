-- Communications P2 WP-L (P2_PLAN §5 WP-L, §7.8, §8 M2-7; spec §5, §10; D13, D14; T07, T09, T10, T27):
-- the timeline of a client-domain email (CommunicationOutbox, dispatcher COMM_SERVICE).
--
-- Additive and idempotent. The previous CRM image keeps working: it never reads the new columns or
-- tables, and the legacy B10 message activities (createMessageActivity) are untouched.
--
--   "Activity"."latestEventAt" / "latestEventType"  the latest ELIGIBLE event of a message activity
--        (spec §10 "Latest activity: Click at 12:30 AM"); provider occurrence time, never ingestion.
--   "Activity"."activitySortAt"  max(original activity time, latest eligible event time). NULL for
--        every other activity: the feed orders by coalesce("activitySortAt", "createdAt"), so no
--        backfill is needed (engineering choice E12 said "backfill in batches"; the expression index
--        makes the backfill unnecessary and avoids rewriting every activity row). It only moves forward
--        (src/lib/server/comm-timeline.ts); the check below keeps it at or after the activity time.
--   Feed indexes  (tenantId, leadId | opportunityId, coalesce(activitySortAt, createdAt) DESC, id DESC),
--        the spec §5 activity index. On a large production "Activity" table they can be built
--        beforehand, out of band, with CREATE INDEX CONCURRENTLY under the same names (the
--        statements are in the WP-L report); "if not exists" then skips them here.
--   "CommunicationMessageEvent"  the nested history of one message: LIFECYCLE rows (one per status
--        the message reached: QUEUED, SENT, FAILED, ...) and PROVIDER rows (one per projected provider
--        event, keyed by the comm.provider_event_inbox id, so genuine repeats are kept and a replay
--        adds nothing). Tenant-scoped, FORCE row security. Rows are immutable (UPDATE refused); DELETE
--        stays possible for the 2-year retention (input I7) and the outbox cascade, so this is NOT an
--        append-only table in the hardening lists.
--   "CommunicationNotificationSetting"  per-workspace notification rules (spec §10 defaults: bounce,
--        complaint and failure on a user's own send notify that user; low credits notify the
--        workspace admins below a threshold) and the low-credit alert state. Missing row = defaults.
--   Outbox indexes  per-message activity lookup, and the timeline sync job's recent-change scan over
--        COMM_SERVICE rows only.
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ---------------------------------------------------------------------------------------------
-- Activity: latest event and sort key.
-- ---------------------------------------------------------------------------------------------
alter table public."Activity"
  add column if not exists "latestEventAt" timestamptz,
  add column if not exists "latestEventType" text,
  add column if not exists "activitySortAt" timestamptz;

do $$
begin
  -- NOT VALID: existing rows hold NULLs (always valid); new and updated rows are checked. No scan.
  if not exists (select 1 from pg_constraint where conrelid = 'public."Activity"'::regclass and conname = 'Activity_message_timeline_check') then
    alter table public."Activity" add constraint "Activity_message_timeline_check" check (
      (("latestEventType" is null) = ("latestEventAt" is null))
      and ("latestEventType" is null or "latestEventType" in (
        'DELIVERY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'RENDERING_FAILURE', 'OPEN', 'CLICK', 'FAILED'))
      and ("activitySortAt" is null or "activitySortAt" >= "createdAt")
    ) not valid;
  end if;
end $$;

create index if not exists "Activity_lead_feed_sort_idx"
  on public."Activity" ("tenantId", "leadId", (coalesce("activitySortAt", "createdAt")) desc, id desc)
  where "leadId" is not null;
create index if not exists "Activity_opportunity_feed_sort_idx"
  on public."Activity" ("tenantId", "opportunityId", (coalesce("activitySortAt", "createdAt")) desc, id desc)
  where "opportunityId" is not null;

-- ---------------------------------------------------------------------------------------------
-- CommunicationOutbox: lookups for the timeline.
-- ---------------------------------------------------------------------------------------------
create index if not exists "CommunicationOutbox_tenant_activity_idx"
  on public."CommunicationOutbox" ("tenantId", "activityId") where "activityId" is not null;
create index if not exists "CommunicationOutbox_comm_updated_idx"
  on public."CommunicationOutbox" ("updatedAt", id) where dispatcher = 'COMM_SERVICE';

-- ---------------------------------------------------------------------------------------------
-- CommunicationMessageEvent: nested history of one tenant message.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationMessageEvent" (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,64}$'),
  "tenantId" text not null check (char_length("tenantId") between 1 and 128),
  "outboxId" text not null check (char_length("outboxId") between 1 and 128),
  source text not null check (source in ('LIFECYCLE', 'PROVIDER')),
  "eventType" text not null,
  "bounceType" text check ("bounceType" in ('PERMANENT', 'TRANSIENT', 'UNDETERMINED')),
  -- A stable code (the outbox error code for FAILED/CANCELLED/SUPPRESSED/EXPIRED); never free text.
  "detailCode" text check ("detailCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "occurredAt" timestamptz not null,
  -- The provider inbox row (comm.provider_event_inbox.id) a PROVIDER row came from.
  "inboxId" text check ("inboxId" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "isSimulator" boolean not null default false,
  "recordedAt" timestamptz not null default now(),
  constraint "CommunicationMessageEvent_type_check" check (
    (source = 'LIFECYCLE' and "eventType" in ('QUEUED', 'SENT', 'FAILED', 'SUPPRESSED', 'CANCELLED', 'EXPIRED', 'UNKNOWN_ACCEPTANCE')
      and "inboxId" is null and "bounceType" is null and not "isSimulator")
    or (source = 'PROVIDER' and "eventType" in ('SEND', 'DELIVERY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'DELIVERY_DELAY', 'RENDERING_FAILURE', 'OPEN', 'CLICK')
      and "inboxId" is not null and (("eventType" = 'BOUNCE') = ("bounceType" is not null)))
  ),
  -- The message must be in the same workspace (0171 "CommunicationOutbox_tenant_id_key").
  constraint "CommunicationMessageEvent_outbox_fk" foreign key ("tenantId", "outboxId")
    references public."CommunicationOutbox" ("tenantId", id) on delete cascade
);

-- One row per status a message reached, one row per provider event (a replay inserts nothing).
create unique index if not exists "CommunicationMessageEvent_lifecycle_key"
  on public."CommunicationMessageEvent" ("tenantId", "outboxId", "eventType") where source = 'LIFECYCLE';
create unique index if not exists "CommunicationMessageEvent_inbox_key"
  on public."CommunicationMessageEvent" ("inboxId") where "inboxId" is not null;
create index if not exists "CommunicationMessageEvent_message_idx"
  on public."CommunicationMessageEvent" ("tenantId", "outboxId", "occurredAt", id);
create index if not exists "CommunicationMessageEvent_retention_idx"
  on public."CommunicationMessageEvent" ("recordedAt");

create or replace function public.comm_message_event_immutable() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'COMM_MESSAGE_EVENT_IMMUTABLE: message history rows cannot be changed' using errcode = '42501';
end $$;
revoke all on function public.comm_message_event_immutable() from public;
drop trigger if exists comm_message_event_immutable on public."CommunicationMessageEvent";
create trigger comm_message_event_immutable before update on public."CommunicationMessageEvent"
  for each row execute function public.comm_message_event_immutable();
alter table public."CommunicationMessageEvent" enable always trigger comm_message_event_immutable;

alter table public."CommunicationMessageEvent" enable row level security;
alter table public."CommunicationMessageEvent" force row level security;
drop policy if exists tenant_scope on public."CommunicationMessageEvent";
create policy tenant_scope on public."CommunicationMessageEvent"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

-- ---------------------------------------------------------------------------------------------
-- CommunicationNotificationSetting: per-workspace rules and the low-credit alert state.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationNotificationSetting" (
  "tenantId" text primary key references public."Tenant" (id) on delete cascade,
  "notifySenderOnBounce" boolean not null default true,
  "notifySenderOnComplaint" boolean not null default true,
  "notifySenderOnFailure" boolean not null default true,
  "lowCreditAlertsEnabled" boolean not null default true,
  "lowCreditThreshold" integer not null default 100 check ("lowCreditThreshold" between 0 and 100000000),
  -- Alert state (written by the low-credit job only): one alert per low episode, re-armed above the threshold.
  "lowCreditAlertActive" boolean not null default false,
  "lowCreditAlertedAt" timestamptz,
  "updatedBy" text check (char_length("updatedBy") <= 128),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationNotificationSetting_alert_check" check (not "lowCreditAlertActive" or "lowCreditAlertedAt" is not null)
);

alter table public."CommunicationNotificationSetting" enable row level security;
alter table public."CommunicationNotificationSetting" force row level security;
drop policy if exists tenant_scope on public."CommunicationNotificationSetting";
create policy tenant_scope on public."CommunicationNotificationSetting"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

-- ---------------------------------------------------------------------------------------------
-- Explicit grants (the runner's blanket grant and the hardening default privileges also apply;
-- UPDATE on the history table is refused by its trigger). Nothing for PUBLIC or comm_service.
-- ---------------------------------------------------------------------------------------------
revoke all on table public."CommunicationMessageEvent" from public;
revoke all on table public."CommunicationNotificationSetting" from public;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'crm_app') then
    execute 'grant select, insert, update, delete on table public."CommunicationMessageEvent" to crm_app';
    execute 'grant select, insert, update, delete on table public."CommunicationNotificationSetting" to crm_app';
  end if;
end $$;

comment on table public."CommunicationMessageEvent" is 'P2 WP-L nested history of a client-domain email: one LIFECYCLE row per status reached, one PROVIDER row per projected provider event (keyed by the inbox id). Immutable; kept 2 years (input I7), deleted by the CRM retention job or with the message.';
comment on table public."CommunicationNotificationSetting" is 'P2 WP-L per-workspace notification rules for client-domain email (sender bounce/complaint/failure, low credits) and the low-credit alert state. Missing row = defaults.';
