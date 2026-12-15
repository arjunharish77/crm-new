-- Communications P3 WP-3N: workflow integration (docs/communications-p3/P3_PLAN.md §5 WP-3N, §6.16; spec §9, §14;
-- P2 WP-N report "not carried on the routed path": the journey node's throttle, quiet hours and delayed fallback).
--
-- Additive and idempotent. Nothing here sends. The previous CRM image never reads these tables.
--
--   "AutomationMessageLink"        one row per email an automation / journey step sent through the
--                                  Communications path (WP-J WORKFLOW intent; the outbox row itself carries
--                                  no automation reference). Used for: the step's throttle on the routed path
--                                  (count per throttle key in the last minute), "wait for engagement" steps
--                                  (which automation, step and record sent the message) and the delayed
--                                  fallback on a CONFIRMED failure (state machine NONE / PENDING -> DUE ->
--                                  FIRED, or SKIPPED_UNCERTAIN after an uncertain acceptance, or SKIPPED).
--                                  No message content: the fallback text is rebuilt from the automation
--                                  version when it fires. Deleted with its outbox row (cascade) or by the
--                                  retention job.
--   "AutomationEngagementCursor"   the durable per-workspace cursor of the engagement processor, one per
--                                  source: MESSAGE_EVENT (P2 WP-L "CommunicationMessageEvent", which P3 WP-3L
--                                  extends with OPEN/CLICK rows) and UNSUBSCRIBE ("LeadContactFlagChange"
--                                  rows with source UNSUBSCRIBE). Keyset (recordedAt/createdAt, id).
--   "AutomationEngagementDelivery" exactly-once ledger: one row per (source event, target), target TRIGGER
--                                  (an automation started by an engagement trigger; key = automation id) or
--                                  WAIT (a waiting "wait for engagement" step woken; key = queue row id).
--                                  Written in the same transaction as the backlog row / queue update, so a
--                                  replayed or re-read event never starts or wakes anything twice.
--   Indexes on existing tables     the processor's keyset reads ("CommunicationMessageEvent" by workspace and
--                                  record time; unsubscribe rows of "LeadContactFlagChange") and the wait
--                                  lookup on "AutomationQueue". Indexes only: rows, triggers and grants of
--                                  those tables are unchanged.
--
-- Row security: the three new tables are tenant tables with the `tenant_scope` policy, enabled AND forced.
-- Grants: crm_app when it exists (SELECT, INSERT, UPDATE, DELETE), nothing to comm_service, nothing to PUBLIC.
-- None of the new tables is append-only (the link row moves through its fallback states; the ledger and the
-- links are pruned by retention), so the append-only hardening lists are unchanged. Timeouts as 0165-0200.
-- The runner applies this file in one transaction. Works when run by the non-superuser migration owner (no
-- CREATEROLE, no BYPASSRLS).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ---------------------------------------------------------------------------------------------
-- 1. Automation message links.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."AutomationMessageLink" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "outboxId" text not null check (char_length("outboxId") between 1 and 128),
  "automationId" text not null check (char_length("automationId") between 1 and 128),
  "automationVersion" integer not null default 0 check ("automationVersion" between 0 and 1000000),
  "nodeId" text not null check (char_length("nodeId") between 1 and 200),
  "entityType" text not null check ("entityType" ~ '^[A-Z_]{2,40}$'),
  "entityId" text not null check (char_length("entityId") between 1 and 128),
  -- The step's throttle scope (the legacy path's payload.deliveryControls.throttleKey), when it has one.
  "throttleKey" text check ("throttleKey" is null or char_length("throttleKey") between 1 and 300),
  "fallbackState" text not null default 'NONE' check ("fallbackState" in ('NONE', 'PENDING', 'DUE', 'FIRED', 'SKIPPED_UNCERTAIN', 'SKIPPED')),
  "fallbackDelayMinutes" integer not null default 0 check ("fallbackDelayMinutes" between 0 and 10080),
  "fallbackDueAt" timestamptz,
  -- A stable code only (the failure that made it due, or why it was skipped); never free text.
  "fallbackReason" text check ("fallbackReason" is null or "fallbackReason" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "fallbackFiredAt" timestamptz,
  "createdAt" timestamptz not null default clock_timestamp(),
  "updatedAt" timestamptz not null default clock_timestamp(),
  constraint "AutomationMessageLink_pkey" primary key ("tenantId", "outboxId"),
  constraint "AutomationMessageLink_outbox_fk" foreign key ("tenantId", "outboxId")
    references public."CommunicationOutbox" ("tenantId", id) on delete cascade,
  constraint "AutomationMessageLink_fallback_shape" check (
    ("fallbackState" not in ('DUE', 'FIRED') or "fallbackDueAt" is not null)
    and (("fallbackState" = 'FIRED') = ("fallbackFiredAt" is not null))
    and ("fallbackState" in ('NONE', 'PENDING') or "fallbackReason" is not null))
);
create index if not exists "AutomationMessageLink_throttle_idx"
  on public."AutomationMessageLink" ("tenantId", "throttleKey", "createdAt") where "throttleKey" is not null;
create index if not exists "AutomationMessageLink_record_idx"
  on public."AutomationMessageLink" ("tenantId", "automationId", "entityType", "entityId", "createdAt");
create index if not exists "AutomationMessageLink_due_idx"
  on public."AutomationMessageLink" ("fallbackDueAt") where "fallbackState" = 'DUE';
create index if not exists "AutomationMessageLink_pending_idx"
  on public."AutomationMessageLink" ("tenantId") where "fallbackState" = 'PENDING';
create index if not exists "AutomationMessageLink_created_idx"
  on public."AutomationMessageLink" ("createdAt");

-- ---------------------------------------------------------------------------------------------
-- 2. Durable cursors.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."AutomationEngagementCursor" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "source" text not null check ("source" in ('MESSAGE_EVENT', 'UNSUBSCRIBE')),
  "cursorAt" timestamptz not null,
  "cursorId" text not null default '' check (char_length("cursorId") <= 128),
  "updatedAt" timestamptz not null default clock_timestamp(),
  constraint "AutomationEngagementCursor_pkey" primary key ("tenantId", "source")
);

-- ---------------------------------------------------------------------------------------------
-- 3. Exactly-once ledger.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."AutomationEngagementDelivery" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "source" text not null check ("source" in ('MESSAGE_EVENT', 'UNSUBSCRIBE')),
  "sourceEventId" text not null check (char_length("sourceEventId") between 1 and 128),
  "target" text not null check ("target" in ('TRIGGER', 'WAIT')),
  -- TRIGGER: the automation id. WAIT: the AutomationQueue row id.
  "targetKey" text not null check (char_length("targetKey") between 1 and 128),
  "automationId" text not null check (char_length("automationId") between 1 and 128),
  "eventType" text not null check ("eventType" ~ '^COMMUNICATION_[A-Z_]{3,40}$'),
  "entityType" text not null check ("entityType" ~ '^[A-Z_]{2,40}$'),
  "entityId" text not null check (char_length("entityId") between 1 and 128),
  "executionId" text check ("executionId" is null or char_length("executionId") <= 128),
  "createdAt" timestamptz not null default clock_timestamp(),
  constraint "AutomationEngagementDelivery_once_key" unique ("tenantId", "source", "sourceEventId", "target", "targetKey")
);
create index if not exists "AutomationEngagementDelivery_created_idx"
  on public."AutomationEngagementDelivery" ("createdAt");

-- ---------------------------------------------------------------------------------------------
-- 4. Read indexes on existing tables (indexes only).
-- ---------------------------------------------------------------------------------------------
create index if not exists "CommunicationMessageEvent_tenant_recorded_idx"
  on public."CommunicationMessageEvent" ("tenantId", "recordedAt", id);
create index if not exists "LeadContactFlagChange_unsubscribe_idx"
  on public."LeadContactFlagChange" ("tenantId", "createdAt", id)
  where "source" = 'UNSUBSCRIBE' and "flag" = 'doNotEmail' and "newValue" = true;
create index if not exists "AutomationQueue_waiting_record_idx"
  on public."AutomationQueue" ("tenantId", "automationId", "entityType", "entityId")
  where status = 'PENDING' and "waitingNodeId" is not null;

-- ---------------------------------------------------------------------------------------------
-- 5. Row security and grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
  tables constant text[] := array['AutomationMessageLink', 'AutomationEngagementCursor', 'AutomationEngagementDelivery'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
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

comment on table public."AutomationMessageLink" is 'P3 WP-3N: which automation step and record sent a Communications (SES) email; routed throttle count, wait-for-engagement matching and the delayed fallback state (confirmed failures only). No content.';
comment on table public."AutomationEngagementCursor" is 'P3 WP-3N: durable per-workspace cursor of the engagement processor (MESSAGE_EVENT, UNSUBSCRIBE).';
comment on table public."AutomationEngagementDelivery" is 'P3 WP-3N: exactly-once ledger of engagement events delivered to automations (TRIGGER) and waiting steps (WAIT).';
