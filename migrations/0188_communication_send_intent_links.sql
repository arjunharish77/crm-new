-- Communications P2 WP-J (P2_PLAN §5 WP-J, §7.6, §8 M2-6): the guarded send intent's links on the
-- tenant outbox row, the tenant UNKNOWN_ACCEPTANCE ageing flag and the per-tenant claim index.
--
-- Additive only. Every new column is nullable (or has a default), so the previous CRM image keeps
-- working: it never reads these columns, and the legacy B10 worker (dispatcher = 'LEGACY') never
-- writes them. Rows written by the WP-J intent policy (src/lib/server/comm-send-intent.ts) always
-- carry the full set of links; the check below makes that a database rule for any row that names an
-- entry point. Older COMM_SERVICE fixtures without an entry point are refused at claim time
-- (comm-rows.ts entryPointOf: an unknown entry point fails closed), never sent.
--
--   "entryPoint"          INDIVIDUAL | BULK | WORKFLOW | API | CAMPAIGN (WP-A COMMUNICATION_ENTRY_POINTS):
--                         which features the claim-time gate re-checks
--   "actorKind"           USER (createdBy is the user) | WORKFLOW | API: the actor the sender is
--                         re-resolved for at claim (WP-G resolveSenderForSendNow)
--   "snapshotId"          WP-K "CommunicationSentSnapshot".id; the payload is that sealed snapshot
--   "contentSha256"       the snapshot's plaintext SHA-256 (checked again when the payload is read)
--   "sendingDomainId"     the sender's verified domain at intent time ("CommunicationDomain".id)
--   "consentPurposeKey"   WP-H consent purpose the recipient was checked against (re-checked at claim)
--   "consentBasis"        WP-H basis at intent time (OPT_OUT_BASIS, RECORDED_CONSENT, LAWFUL_BASIS)
--   "creditReservationId" WP-I reservation (intentRef = this row's id)
--   "needsManualDecision" tenant UNKNOWN_ACCEPTANCE ageing (WP-5 open question 5), like the platform
--                         intent's flag
--
-- No FK to the snapshot table (WP-K keeps snapshots without an FK to Tenant so retention can still
-- delete objects after a workspace is removed); the tenant composite unique index below keeps one
-- message per snapshot.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."CommunicationOutbox"
  add column if not exists "entryPoint" text,
  add column if not exists "actorKind" text,
  add column if not exists "snapshotId" text,
  add column if not exists "contentSha256" text,
  add column if not exists "sendingDomainId" text,
  add column if not exists "consentPurposeKey" text,
  add column if not exists "consentBasis" text,
  add column if not exists "creditReservationId" text,
  add column if not exists "needsManualDecision" boolean not null default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationOutbox"'::regclass and conname = 'CommunicationOutbox_send_intent_check') then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_send_intent_check" check (
      ("entryPoint" is null or "entryPoint" in ('INDIVIDUAL', 'BULK', 'WORKFLOW', 'API', 'CAMPAIGN'))
      and ("actorKind" is null or "actorKind" in ('USER', 'WORKFLOW', 'API'))
      and ("snapshotId" is null or "snapshotId" ~ '^[A-Za-z0-9_-]{16,64}$')
      and ("contentSha256" is null or "contentSha256" ~ '^[a-f0-9]{64}$')
      and ("consentPurposeKey" is null or "consentPurposeKey" ~ '^[a-z][a-z0-9_]{1,39}$')
      and ("consentBasis" is null or "consentBasis" in ('OPT_OUT_BASIS', 'RECORDED_CONSENT', 'LAWFUL_BASIS'))
      and ("creditReservationId" is null or "creditReservationId" ~ '^[A-Za-z0-9_-]{8,64}$')
      -- A row written by the intent policy carries every link (and only service-owned rows do).
      and ("entryPoint" is null or (
        dispatcher = 'COMM_SERVICE'
        and channel = 'EMAIL'
        and category in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')
        and "actorKind" is not null
        and ("actorKind" <> 'USER' or "createdBy" is not null)
        and "senderIdentityId" is not null
        and "sendingDomainId" is not null
        and "snapshotId" is not null
        and "contentSha256" is not null
        and "consentPurposeKey" is not null
        and "consentBasis" is not null
        and "creditReservationId" is not null
        and "expiresAt" is not null))
      -- Only service-owned rows can need a manual decision (the legacy worker never sets it).
      and (not "needsManualDecision" or dispatcher = 'COMM_SERVICE')
    );
  end if;
end $$;

-- One message per snapshot in a workspace (the snapshot's messageRef is this row's id).
create unique index if not exists "CommunicationOutbox_tenant_snapshot_key"
  on public."CommunicationOutbox" ("tenantId", "snapshotId") where "snapshotId" is not null;

-- Tenant claim discovery, bounded per tenant (WP-5 open question 6): a LATERAL read of each due
-- tenant's oldest rows through this index instead of ranking every due row of every tenant.
create index if not exists "CommunicationOutbox_comm_tenant_due_idx"
  on public."CommunicationOutbox" ("tenantId", "nextAttemptAt", id)
  where dispatcher = 'COMM_SERVICE' and status in ('QUEUED', 'SENDING');

-- Tenant UNKNOWN_ACCEPTANCE ageing (reconcile job): only rows still waiting for a decision.
create index if not exists "CommunicationOutbox_comm_unknown_ageing_idx"
  on public."CommunicationOutbox" ("updatedAt", id)
  where dispatcher = 'COMM_SERVICE' and status = 'UNKNOWN_ACCEPTANCE' and not "needsManualDecision";

comment on column public."CommunicationOutbox"."entryPoint" is 'P2 WP-J: intent entry point (INDIVIDUAL, BULK, WORKFLOW, API, CAMPAIGN); the claim re-checks its features. Null on legacy rows.';
comment on column public."CommunicationOutbox"."snapshotId" is 'P2 WP-J/WP-K: the sealed sent-content snapshot; the service sends exactly it (never a re-render).';
comment on column public."CommunicationOutbox"."needsManualDecision" is 'P2 WP-J: tenant UNKNOWN_ACCEPTANCE aged or expired without provider evidence; a person must decide.';
