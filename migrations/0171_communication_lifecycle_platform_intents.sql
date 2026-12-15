-- Communications P1 WP-4 (docs/communications-p1/P1_PLAN.md §6 M-C and M-D; p1-2 tasks P1-2.1/P1-2.2).
-- Additive only. The previously deployed CRM image keeps working: every new column is nullable or
-- has a constant default (metadata-only on PostgreSQL 11+), the status CHECK only gains values, and
-- the new tables are not read or written by any existing code path.
--
-- M-C  "CommunicationOutbox" lifecycle columns. `dispatcher` decides which dispatcher owns a row
--      (engineering choice E3): 'LEGACY' (default, the B10 worker) or 'COMM_SERVICE' (the signed claim
--      operation, P1-2.4). Every existing producer keeps writing 'LEGACY' rows through the default.
--      Provider acceptance keeps the existing SENT status plus "acceptedAt"; delivery is the separate
--      "deliveryState" (E4, src/lib/server/comm-message-state.ts). New statuses: UNKNOWN_ACCEPTANCE
--      (a send that may have been transmitted is never blindly resent) and EXPIRED.
--      PENDING FOLLOW-UP (not in this migration): B10 discovery in src/lib/server/communications.ts
--      must add `dispatcher = 'LEGACY'` before any row is written with 'COMM_SERVICE'.
-- M-D  Platform-scope tables (E2): authentication/system mail is never a null-tenant business send.
--      "PlatformMessageIntent", "PlatformEmailSuppression", "PlatformCommunicationSettings" (singleton)
--      and "CommunicationEventProjection" (CRM-owned projection state per provider inbox row). Row
--      security is enabled with no policy (platform tables, like "SecretKeyCheck"): only the owner
--      path and BYPASSRLS logins read or write them; the restricted tenant runtime role sees nothing.
--      None of them is granted to the communications service role. The foreign keys to schema `comm`
--      are added by the next migration, which creates that schema.
--
-- Timeouts as 0165-0170. The runner applies this file in one transaction.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- M-C. CommunicationOutbox lifecycle columns.
-- ---------------------------------------------------------------------------------------------
alter table public."CommunicationOutbox"
  add column if not exists dispatcher text not null default 'LEGACY',
  add column if not exists "claimId" text,
  add column if not exists "claimGeneration" integer not null default 0,
  add column if not exists "idempotencyKey" text,
  add column if not exists "requestHash" text,
  add column if not exists category text,
  add column if not exists "expiresAt" timestamptz,
  add column if not exists "acceptedAt" timestamptz,
  add column if not exists "latestEventAt" timestamptz,
  add column if not exists "latestEventType" text,
  add column if not exists "deliveryState" text;

do $$
declare
  c record;
  allowed text[];
begin
  -- Column checks, added once (names are fixed so a re-run is a no-op).
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationOutbox"'::regclass and conname = 'CommunicationOutbox_dispatcher_check') then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_dispatcher_check"
      check (dispatcher in ('LEGACY', 'COMM_SERVICE'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationOutbox"'::regclass and conname = 'CommunicationOutbox_lifecycle_check') then
    alter table public."CommunicationOutbox" add constraint "CommunicationOutbox_lifecycle_check" check (
      "claimGeneration" >= 0
      and ("claimId" is null or "claimId" ~ '^[A-Za-z0-9_-]{16,64}$')
      -- An idempotency key always travels with the hash of the authorized request it identifies.
      and (("idempotencyKey" is null) = ("requestHash" is null))
      and ("idempotencyKey" is null or "idempotencyKey" ~ '^[A-Za-z0-9._:-]{8,200}$')
      and ("requestHash" is null or "requestHash" ~ '^[a-f0-9]{64}$')
      -- Spec §9 categories; null for legacy rows.
      and (category is null or category in ('AUTHENTICATION', 'SYSTEM', 'TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING'))
      and ("latestEventType" is null or "latestEventType" in ('SEND', 'DELIVERY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'DELIVERY_DELAY', 'RENDERING_FAILURE'))
      and (("latestEventType" is null) = ("latestEventAt" is null))
      and ("deliveryState" is null or "deliveryState" in ('NONE', 'DELAYED', 'REJECTED', 'BOUNCED', 'DELIVERED', 'COMPLAINED'))
    );
  end if;

  -- Status CHECK: keep every value it allows today (0160 added CANCELLED) and add UNKNOWN_ACCEPTANCE
  -- and EXPIRED. Constraint names are looked up, not assumed, like 0160. The definition comes in two
  -- shapes: the bootstrap's ARRAY['QUEUED'::text, ...] (one quoted literal per value) and the one
  -- 0160 writes, '{QUEUED,...,CANCELLED}'::text[] (one array literal). The second is cast back to
  -- text[]; a per-quote regex would read it as a single value named "{QUEUED,...}".
  for c in
    select con.conname, pg_get_constraintdef(con.oid) as def
    from pg_constraint con
    where con.conrelid = 'public."CommunicationOutbox"'::regclass and con.contype = 'c'
      and pg_get_constraintdef(con.oid) like 'CHECK ((status = ANY%'
  loop
    if c.def ~ '^CHECK \(\(status = ANY \(''\{[^'']*\}''::text\[\]\)\)\)$' then
      allowed := (substring(c.def from '''(\{[^'']*\})''::text\[\]'))::text[];
    else
      allowed := array(select (regexp_matches(c.def, '''([^'']+)''', 'g'))[1]);
    end if;
    if cardinality(allowed) = 0 or not 'QUEUED' = any(allowed) or exists (select 1 from unnest(allowed) v where v !~ '^[A-Z_]+$') then
      raise exception 'CommunicationOutbox status check has an unexpected shape: %', c.def;
    end if;
    continue when 'UNKNOWN_ACCEPTANCE' = any(allowed) and 'EXPIRED' = any(allowed);
    if not 'UNKNOWN_ACCEPTANCE' = any(allowed) then allowed := allowed || 'UNKNOWN_ACCEPTANCE'::text; end if;
    if not 'EXPIRED' = any(allowed) then allowed := allowed || 'EXPIRED'::text; end if;
    execute format('alter table public."CommunicationOutbox" drop constraint %I', c.conname);
    execute format('alter table public."CommunicationOutbox" add constraint %I check (status = any (%L::text[]))', c.conname, allowed);
  end loop;
end $$;

-- One authorized operation per tenant and key (P0 §2 invariant 2). Legacy rows have no key.
create unique index if not exists "CommunicationOutbox_tenant_idempotency_key"
  on public."CommunicationOutbox" ("tenantId", "idempotencyKey") where "idempotencyKey" is not null;
-- The claim query (P1-2.4) reads only service-owned rows; LEGACY rows never enter this index.
create index if not exists "CommunicationOutbox_comm_claim_idx"
  on public."CommunicationOutbox" (status, "nextAttemptAt") where dispatcher = 'COMM_SERVICE';
-- Lets comm.attempt reference (tenantId, outboxId) with a composite foreign key, so an attempt can
-- never be attributed to a different tenant than its message (next migration).
create unique index if not exists "CommunicationOutbox_tenant_id_key"
  on public."CommunicationOutbox" ("tenantId", id);

-- ---------------------------------------------------------------------------------------------
-- M-D. Platform message intent (authentication and system mail, platform scope).
-- ---------------------------------------------------------------------------------------------
create table if not exists public."PlatformMessageIntent" (
  id text primary key check (char_length(id) between 1 and 64),
  purpose text not null check (purpose in ('AUTH_PASSWORD_RESET', 'AUTH_INVITE', 'SYSTEM_SECURITY_NOTICE')),
  category text not null check (category in ('AUTHENTICATION', 'SYSTEM')),
  "subjectUserId" text not null references public."User"(id),
  -- Attribution only (never authorization): the subject user's workspace when it has one.
  "subjectTenantId" text check (char_length("subjectTenantId") <= 64),
  -- Normalized address (lower case, no spaces). Never logged; the inbox keeps only a hash.
  recipient text not null check (char_length(recipient) between 3 and 320 and recipient = lower(recipient) and recipient ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  -- Chosen once when the intent is created, so a message can never be sent by both paths.
  route text not null check (route in ('SMTP', 'SES')),
  status text not null default 'QUEUED'
    check (status in ('QUEUED', 'SENDING', 'SENT', 'FAILED', 'SUPPRESSED', 'EXPIRED', 'UNKNOWN_ACCEPTANCE', 'CANCELLED')),
  attempts integer not null default 0 check (attempts between 0 and 100),
  "claimId" text check ("claimId" ~ '^[A-Za-z0-9_-]{16,64}$'),
  "claimGeneration" integer not null default 0 check ("claimGeneration" >= 0),
  "leaseExpiresAt" timestamptz,
  "nextAttemptAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  -- Rendered content sealed with encryptSecretAtRest (v1/v2 format): never plaintext.
  "sealedPayload" text check ("sealedPayload" is null or ("sealedPayload" ~ '^v[12]:' and char_length("sealedPayload") <= 400000)),
  "payloadConsumedAt" timestamptz,
  "templateId" text not null check ("templateId" ~ '^[a-z][a-z0-9_.-]{1,79}$'),
  "templateVersion" integer not null check ("templateVersion" between 1 and 100000),
  "providerMessageId" text check (char_length("providerMessageId") <= 200),
  "acceptedAt" timestamptz,
  "latestEventAt" timestamptz,
  "latestEventType" text check ("latestEventType" in ('SEND', 'DELIVERY', 'BOUNCE', 'COMPLAINT', 'REJECT', 'DELIVERY_DELAY', 'RENDERING_FAILURE')),
  "deliveryState" text not null default 'NONE' check ("deliveryState" in ('NONE', 'DELAYED', 'REJECTED', 'BOUNCED', 'DELIVERED', 'COMPLAINED')),
  "errorCode" text check ("errorCode" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  "needsManualDecision" boolean not null default false,
  "idempotencyKey" text not null unique check ("idempotencyKey" ~ '^[A-Za-z0-9._:-]{8,200}$'),
  "requestHash" text not null check ("requestHash" ~ '^[a-f0-9]{64}$'),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "PlatformMessageIntent_purpose_category_check" check (
    (purpose like 'AUTH\_%' and category = 'AUTHENTICATION') or (purpose like 'SYSTEM\_%' and category = 'SYSTEM')
  ),
  -- No sealed payload outlives the message: terminal rows and SMTP-routed rows hold none.
  constraint "PlatformMessageIntent_sealed_payload_check" check (
    "sealedPayload" is null or (route = 'SES' and status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE'))
  ),
  constraint "PlatformMessageIntent_claim_check" check (
    status <> 'SENDING' or ("claimId" is not null and "leaseExpiresAt" is not null)
  ),
  -- Acceptance is captured once, with its time; SENT always has it.
  constraint "PlatformMessageIntent_accepted_check" check (
    (status <> 'SENT' or "acceptedAt" is not null) and ("providerMessageId" is null or "acceptedAt" is not null)
  ),
  constraint "PlatformMessageIntent_event_check" check (("latestEventType" is null) = ("latestEventAt" is null))
);

create index if not exists "PlatformMessageIntent_claim_idx"
  on public."PlatformMessageIntent" (category, "nextAttemptAt") where status = 'QUEUED' and route = 'SES';
create index if not exists "PlatformMessageIntent_expiry_idx"
  on public."PlatformMessageIntent" ("expiresAt") where status in ('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE');
create index if not exists "PlatformMessageIntent_lease_idx"
  on public."PlatformMessageIntent" ("leaseExpiresAt") where status = 'SENDING';
create index if not exists "PlatformMessageIntent_provider_message_idx"
  on public."PlatformMessageIntent" ("providerMessageId") where "providerMessageId" is not null;
create index if not exists "PlatformMessageIntent_subject_user_idx"
  on public."PlatformMessageIntent" ("subjectUserId", "createdAt" desc);

-- Platform hard-bounce/complaint/manual suppression (D09). Revocation is a recorded update, never a
-- delete of the evidence.
create table if not exists public."PlatformEmailSuppression" (
  id text primary key check (char_length(id) between 1 and 64),
  "addressHash" text not null check ("addressHash" ~ '^[a-f0-9]{64}$'),
  address text not null check (char_length(address) between 3 and 320 and address = lower(address)),
  reason text not null check (reason in ('HARD_BOUNCE', 'COMPLAINT', 'MANUAL')),
  -- The provider inbox row that caused it (foreign key added by the next migration).
  "sourceInboxId" text check (char_length("sourceInboxId") <= 64),
  "createdBy" text check (char_length("createdBy") <= 64),
  "createdAt" timestamptz not null default now(),
  "revokedAt" timestamptz,
  "revokedBy" text check (char_length("revokedBy") <= 64),
  "revokeReason" text check (char_length("revokeReason") between 3 and 500),
  constraint "PlatformEmailSuppression_revoke_check" check (
    ("revokedAt" is null and "revokedBy" is null and "revokeReason" is null)
    or ("revokedAt" is not null and "revokedBy" is not null and "revokeReason" is not null)
  ),
  constraint "PlatformEmailSuppression_manual_check" check (reason <> 'MANUAL' or ("sourceInboxId" is null and "createdBy" is not null))
);
create unique index if not exists "PlatformEmailSuppression_active_key"
  on public."PlatformEmailSuppression" ("addressHash", reason) where "revokedAt" is null;

-- Singleton: the auth/system mail route flag and the canary allowlist (P1_PLAN §7).
create table if not exists public."PlatformCommunicationSettings" (
  id text primary key default 'singleton' check (id = 'singleton'),
  "systemEmailRoute" text not null default 'SMTP' check ("systemEmailRoute" in ('SMTP', 'SES_CANARY', 'SES')),
  "canaryUserIds" text[] not null default '{}' check (cardinality("canaryUserIds") <= 200 and array_position("canaryUserIds", null) is null),
  "updatedBy" text check (char_length("updatedBy") <= 64),
  "updatedAt" timestamptz not null default now()
);
insert into public."PlatformCommunicationSettings" (id) values ('singleton') on conflict (id) do nothing;

-- CRM-owned projection state per provider inbox row (E5). The service never writes it.
create table if not exists public."CommunicationEventProjection" (
  "inboxId" text primary key check (char_length("inboxId") between 1 and 64),
  status text not null default 'PENDING' check (status in ('PENDING', 'PROJECTED', 'QUARANTINED', 'IGNORED_SIMULATOR', 'FAILED')),
  attempts integer not null default 0 check (attempts between 0 and 1000),
  "leaseExpiresAt" timestamptz,
  "matchedScope" text check ("matchedScope" in ('TENANT', 'PLATFORM')),
  "matchedId" text check (char_length("matchedId") <= 64),
  "lastErrorCode" text check ("lastErrorCode" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  "projectedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationEventProjection_match_check" check (("matchedScope" is null) = ("matchedId" is null)),
  constraint "CommunicationEventProjection_projected_check" check (status <> 'PROJECTED' or ("projectedAt" is not null and "matchedId" is not null))
);
create index if not exists "CommunicationEventProjection_work_idx"
  on public."CommunicationEventProjection" (status, "leaseExpiresAt") where status in ('PENDING', 'FAILED');

-- Platform tables: row security on, no policy, not forced (the owner path and BYPASSRLS logins only).
alter table public."PlatformMessageIntent" enable row level security;
alter table public."PlatformEmailSuppression" enable row level security;
alter table public."PlatformCommunicationSettings" enable row level security;
alter table public."CommunicationEventProjection" enable row level security;
