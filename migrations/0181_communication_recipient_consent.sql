-- Communications P2 WP-H (docs/communications-p2/P2_PLAN.md §5 WP-H, §7.4, §8 M2-4; spec §5, §6, §11,
-- §14; owner decision P2 Q8, LEDGER 2026-12-13): recipients, consent purposes, consent records,
-- preferences and tenant suppression, plus the migration of today's opt-outs.
--
-- Q8 (product default, not a legal determination): transactional and business purposes run on an
-- opt-out basis; marketing needs recorded consent unless a Tenant Admin records a lawful-basis
-- statement (audited, append-only history); existing opt-outs are kept; hard bounces and complaints
-- always suppress.
--
--   "CommunicationConsentPurpose"     the purposes a workspace sends for (starter set seeded below;
--                                     input I5 is open, so every workspace can change them).
--   "CommunicationPurposeBasisChange" APPEND-ONLY: every consent-mode / lawful-basis change, with the
--                                     Tenant Admin's statement.
--   "CommunicationRecipient"          one row per workspace + channel + normalized address. The address
--                                     hash is the P1 contracts hash (packages/communication-contracts/
--                                     src/recipient-hash.ts): SHA-256 hex of the normalized address.
--   "CommunicationRecipientLink"      recipient -> CRM record (lead, opportunity).
--   "CommunicationConsentEvent"       APPEND-ONLY consent proof: subject (recipient or record), channel,
--                                     scope (channel / category / purpose), status, source, actor,
--                                     lawful basis, policy version, evidence, time. Revocation is a new
--                                     event, never an update or delete.
--   "CommunicationConsentState"       the current decision per subject + channel + scope, maintained by
--                                     a trigger from the events (newest occurredAt wins).
--   "CommunicationSuppressionEntry"   tenant suppression: hard bounce, complaint, manual, unsubscribe;
--                                     several active reasons per address; revocation is a recorded
--                                     update (revokedAt/By/Reason), never a delete.
--   "CommunicationPreferenceSettings" per workspace: the preference page's privacy, acceptable-use and
--                                     support links (input I6 is open: empty means "not shown").
--   "CommunicationPreferenceMigrationIssue"  the migration report: legacy rows that could not be
--                                     normalized in SQL (finished by the worker with the shared JS
--                                     normalizer) and collisions merged into one suppression.
--
-- Data migration (lossless; the legacy tables are read, never changed):
--   * "CommunicationSuppression" EMAIL rows -> "CommunicationSuppressionEntry" (reason mapped, legacy
--     reason and expiry kept). Plain-ASCII addresses are normalized here by
--     public.comm_normalize_email_ascii_v1, the SQL twin of the contracts normalizer for ASCII input;
--     anything else is listed in the issue table and finished by the worker with the JS normalizer.
--     WHATSAPP/SMS/PHONE suppressions stay where they are (telephony's do-not-call list and P4).
--   * "CommunicationConsent" EMAIL/WHATSAPP/SMS rows: OPTED_OUT -> a channel-wide OPTED_OUT event;
--     OPTED_IN with lawful basis CONSENT -> a channel-wide OPTED_IN event (recorded consent); any other
--     OPTED_IN is the old default and carries no consent evidence, so nothing is written for it.
--   * "MarketingPreference" isOptedIn = false -> an OPTED_OUT event for the MARKETING category on
--     email, WhatsApp and SMS (the old unsubscribe link wrote topic GENERAL = all marketing).
--   "CommunicationConsentHistory" stays as the legacy history; nothing is copied out of it.
--
-- Row security: every table uses the CRM tenant policy shape (0143 `tenant_scope`, as 0173), enabled
-- but not forced, so owner-path workers keep working; the restricted runtime login sees one workspace.
-- Grants: no role is created or altered. PUBLIC gets nothing on the new tables. The app login's DML
-- comes from the runner's grant step (scripts/db-migrate-local.js), which takes UPDATE/DELETE/TRUNCATE
-- back on the two append-only tables; their triggers refuse those operations for every role anyway.
-- The restricted tenant runtime login needs SELECT/INSERT/UPDATE/DELETE on the seven mutable tables
-- and SELECT/INSERT on the two append-only ones (WP-H report, "Grants").
--
-- Timeouts as 0165-0179. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent: every object is guarded
-- and every data step skips rows it already migrated.
set local lock_timeout = '5s';
set local statement_timeout = '300s';

-- ---------------------------------------------------------------------------------------------
-- SQL twin of the contracts normalizer, for plain-ASCII addresses only.
-- ---------------------------------------------------------------------------------------------
-- Same rules as normalizeEmailAddress (recipient-hash.ts): an optional `Name <addr>` wrapper removed,
-- trimmed, no whitespace or angle brackets, at most 320 characters, split at the LAST '@', local part
-- lower-cased (at most 64), domain lower-cased without one trailing dot, domain [a-z0-9.-] with a dot.
-- Non-ASCII input returns null on purpose (PostgreSQL lower() and JavaScript toLowerCase() differ
-- outside ASCII, and punycode needs the JS normalizer): those rows go to the issue table.
create or replace function public.comm_normalize_email_ascii_v1(raw text) returns text
language plpgsql immutable strict security invoker set search_path = pg_catalog, pg_temp as $$
declare
  a text;
  m text[];
  local_part text;
  domain_part text;
begin
  if raw = '' or length(raw) > 512 then
    return null;
  end if;
  if raw !~ '^[\x01-\x7f]*$' then
    return null;
  end if;
  a := regexp_replace(raw, '^\s+|\s+$', '', 'g');
  m := regexp_match(a, '<([^<>]+)>\s*$');
  if m is not null then
    a := regexp_replace(m[1], '^\s+|\s+$', '', 'g');
  end if;
  if a ~ '[\s<>]' or length(a) > 320 or a !~ '^[\x21-\x7e]+$' then
    return null;
  end if;
  m := regexp_match(a, '^(.+)@([^@]+)$');
  if m is null then
    return null;
  end if;
  local_part := lower(m[1]);
  if length(local_part) > 64 then
    return null;
  end if;
  domain_part := regexp_replace(lower(m[2]), '\.$', '');
  if domain_part !~ '^[a-z0-9.-]{1,253}$' or position('.' in domain_part) = 0 then
    return null;
  end if;
  return local_part || '@' || domain_part;
end $$;
revoke all on function public.comm_normalize_email_ascii_v1(text) from public;

-- ---------------------------------------------------------------------------------------------
-- Purposes and their lawful-basis history.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationConsentPurpose" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "key" text not null check ("key" ~ '^[a-z][a-z0-9_]{1,39}$'),
  "label" text not null check (char_length(btrim("label")) between 1 and 80),
  "description" text check ("description" is null or char_length("description") <= 300),
  "category" text not null check ("category" in ('TRANSACTIONAL', 'BUSINESS', 'MARKETING')),
  "consentMode" text not null check ("consentMode" in ('OPT_OUT', 'OPT_IN')),
  "lawfulBasis" text check ("lawfulBasis" is null or "lawfulBasis" in ('CONSENT', 'CONTRACT', 'LEGITIMATE_INTEREST', 'LEGAL_OBLIGATION')),
  "lawfulBasisStatement" text check ("lawfulBasisStatement" is null or char_length(btrim("lawfulBasisStatement")) between 20 and 2000),
  "lawfulBasisSetBy" text,
  "lawfulBasisSetAt" timestamptz,
  "isDefault" boolean not null default false,
  "isActive" boolean not null default true,
  "sortOrder" integer not null default 100 check ("sortOrder" between 0 and 10000),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationConsentPurpose_tenant_key" unique ("tenantId", "key"),
  constraint "CommunicationConsentPurpose_tenant_id_key" unique ("tenantId", "id"),
  -- Q8: marketing without recorded consent only under a recorded lawful-basis statement.
  constraint "CommunicationConsentPurpose_marketing_opt_out_basis" check (
    "category" <> 'MARKETING' or "consentMode" = 'OPT_IN'
    or ("lawfulBasis" is not null and "lawfulBasis" <> 'CONSENT' and "lawfulBasisStatement" is not null
        and "lawfulBasisSetBy" is not null and "lawfulBasisSetAt" is not null))
);

create table if not exists public."CommunicationPurposeBasisChange" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "purposeId" text not null,
  "purposeKey" text not null,
  "category" text not null check ("category" in ('TRANSACTIONAL', 'BUSINESS', 'MARKETING')),
  "fromMode" text not null check ("fromMode" in ('OPT_OUT', 'OPT_IN')),
  "toMode" text not null check ("toMode" in ('OPT_OUT', 'OPT_IN')),
  "lawfulBasis" text check ("lawfulBasis" is null or "lawfulBasis" in ('CONSENT', 'CONTRACT', 'LEGITIMATE_INTEREST', 'LEGAL_OBLIGATION')),
  "statement" text not null check (char_length(btrim("statement")) between 20 and 2000),
  "actorUserId" text not null,
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationPurposeBasisChange_purpose_fk" foreign key ("tenantId", "purposeId")
    references public."CommunicationConsentPurpose" ("tenantId", "id") on delete cascade
);
create index if not exists "CommunicationPurposeBasisChange_purpose"
  on public."CommunicationPurposeBasisChange" ("tenantId", "purposeId", "createdAt" desc);

-- ---------------------------------------------------------------------------------------------
-- Recipients and record links.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationRecipient" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "channel" text not null check ("channel" in ('EMAIL')),
  "addressHash" text not null check ("addressHash" ~ '^[0-9a-f]{64}$'),
  "address" text not null check (char_length("address") between 3 and 320 and position('@' in "address") > 1),
  "addressDomain" text not null check ("addressDomain" ~ '^[a-z0-9.-]{1,253}$'),
  "normalizationVersion" smallint not null default 1 check ("normalizationVersion" = 1),
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationRecipient_tenant_channel_hash" unique ("tenantId", "channel", "addressHash"),
  constraint "CommunicationRecipient_tenant_id_key" unique ("tenantId", "id")
);

create table if not exists public."CommunicationRecipientLink" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "recipientId" text not null,
  "entityType" text not null check ("entityType" in ('LEAD', 'OPPORTUNITY')),
  "entityId" text not null check (char_length("entityId") between 1 and 128),
  "source" text not null check ("source" in ('SEND', 'CONSENT', 'IMPORT', 'FORM', 'ADMIN', 'MIGRATION')),
  "createdAt" timestamptz not null default now(),
  constraint "CommunicationRecipientLink_recipient_fk" foreign key ("tenantId", "recipientId")
    references public."CommunicationRecipient" ("tenantId", "id") on delete cascade,
  constraint "CommunicationRecipientLink_unique" unique ("tenantId", "recipientId", "entityType", "entityId")
);
create index if not exists "CommunicationRecipientLink_entity"
  on public."CommunicationRecipientLink" ("tenantId", "entityType", "entityId");

-- ---------------------------------------------------------------------------------------------
-- Consent events (append-only) and the current-state projection.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationConsentEvent" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "subjectKey" text not null check (char_length("subjectKey") <= 200),
  "recipientId" text,
  "entityType" text check ("entityType" is null or "entityType" ~ '^[A-Z_]{2,40}$'),
  "entityId" text check ("entityId" is null or char_length("entityId") between 1 and 128),
  "channel" text not null check ("channel" in ('EMAIL', 'WHATSAPP', 'SMS')),
  "scopeKey" text not null check ("scopeKey" ~ '^(channel|category:(TRANSACTIONAL|BUSINESS|MARKETING)|purpose:[a-z][a-z0-9_]{1,39})$'),
  "status" text not null check ("status" in ('OPTED_IN', 'OPTED_OUT', 'RESET')),
  "source" text not null check ("source" in (
    'PREFERENCE_PAGE', 'ONE_CLICK', 'LEGACY_LINK', 'ADMIN', 'IMPORT', 'FORM', 'API', 'SYSTEM', 'LEGACY_ADMIN', 'LEGACY_MIGRATION')),
  "actorKind" text not null check ("actorKind" in ('RECIPIENT', 'USER', 'SYSTEM', 'MIGRATION')),
  "actorUserId" text,
  "lawfulBasis" text check ("lawfulBasis" is null or "lawfulBasis" in ('CONSENT', 'CONTRACT', 'LEGITIMATE_INTEREST', 'LEGAL_OBLIGATION')),
  "policyVersion" text check ("policyVersion" is null or char_length("policyVersion") <= 64),
  "evidence" jsonb not null default '{}'::jsonb check (jsonb_typeof("evidence") = 'object' and pg_column_size("evidence") <= 4096),
  "legacyRef" text check ("legacyRef" is null or char_length("legacyRef") <= 200),
  "occurredAt" timestamptz not null,
  "recordedAt" timestamptz not null default now(),
  constraint "CommunicationConsentEvent_recipient_fk" foreign key ("tenantId", "recipientId")
    references public."CommunicationRecipient" ("tenantId", "id") on delete cascade,
  constraint "CommunicationConsentEvent_subject" check (
    ("recipientId" is not null and "entityType" is null and "entityId" is null and "subjectKey" = 'r:' || "recipientId")
    or ("recipientId" is null and "entityType" is not null and "entityId" is not null and "subjectKey" = 'e:' || "entityType" || ':' || "entityId")),
  constraint "CommunicationConsentEvent_user_actor" check ("actorKind" <> 'USER' or "actorUserId" is not null)
);
create index if not exists "CommunicationConsentEvent_subject"
  on public."CommunicationConsentEvent" ("tenantId", "subjectKey", "occurredAt" desc);
create unique index if not exists "CommunicationConsentEvent_legacy"
  on public."CommunicationConsentEvent" ("tenantId", "legacyRef") where "legacyRef" is not null;

create table if not exists public."CommunicationConsentState" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "subjectKey" text not null,
  "channel" text not null check ("channel" in ('EMAIL', 'WHATSAPP', 'SMS')),
  "scopeKey" text not null,
  "status" text not null check ("status" in ('OPTED_IN', 'OPTED_OUT', 'RESET')),
  "eventId" text not null,
  "occurredAt" timestamptz not null,
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "subjectKey", "channel", "scopeKey")
);

-- ---------------------------------------------------------------------------------------------
-- Tenant suppression.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationSuppressionEntry" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "channel" text not null check ("channel" in ('EMAIL')),
  "addressHash" text not null check ("addressHash" ~ '^[0-9a-f]{64}$'),
  "recipientId" text,
  "reason" text not null check ("reason" in ('HARD_BOUNCE', 'COMPLAINT', 'MANUAL', 'UNSUBSCRIBE')),
  "source" text not null check ("source" in (
    'PROVIDER_EVENT', 'ADMIN', 'PREFERENCE_PAGE', 'ONE_CLICK', 'SYSTEM',
    'LEGACY_LINK', 'LEGACY_ADMIN', 'LEGACY_PROVIDER_EVENT', 'LEGACY_MIGRATION')),
  "sourceRef" text check ("sourceRef" is null or "sourceRef" ~ '^[A-Za-z0-9._:-]{1,200}$'),
  "note" text check ("note" is null or char_length("note") <= 500),
  "legacyReason" text check ("legacyReason" is null or char_length("legacyReason") <= 80),
  "legacyRef" text check ("legacyRef" is null or char_length("legacyRef") <= 200),
  "expiresAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "createdBy" text,
  "revokedAt" timestamptz,
  "revokedBy" text,
  "revokeReason" text check ("revokeReason" is null or char_length(btrim("revokeReason")) between 3 and 500),
  constraint "CommunicationSuppressionEntry_recipient_fk" foreign key ("tenantId", "recipientId")
    references public."CommunicationRecipient" ("tenantId", "id"),
  constraint "CommunicationSuppressionEntry_revocation" check (
    ("revokedAt" is null and "revokedBy" is null and "revokeReason" is null)
    or ("revokedAt" is not null and "revokedBy" is not null and "revokeReason" is not null))
);
create unique index if not exists "CommunicationSuppressionEntry_active"
  on public."CommunicationSuppressionEntry" ("tenantId", "channel", "addressHash", "reason") where "revokedAt" is null;
create unique index if not exists "CommunicationSuppressionEntry_legacy"
  on public."CommunicationSuppressionEntry" ("tenantId", "legacyRef") where "legacyRef" is not null;
create index if not exists "CommunicationSuppressionEntry_tenant_created"
  on public."CommunicationSuppressionEntry" ("tenantId", "createdAt" desc, "id" desc);
create index if not exists "CommunicationSuppressionEntry_expiry"
  on public."CommunicationSuppressionEntry" ("expiresAt") where "revokedAt" is null and "expiresAt" is not null;

-- ---------------------------------------------------------------------------------------------
-- Preference page settings (input I6) and the migration report.
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationPreferenceSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "displayName" text check ("displayName" is null or char_length(btrim("displayName")) between 1 and 120),
  "privacyPolicyUrl" text check ("privacyPolicyUrl" is null or ("privacyPolicyUrl" ~ '^https://[^\s<>"]+$' and char_length("privacyPolicyUrl") <= 500)),
  "acceptableUseUrl" text check ("acceptableUseUrl" is null or ("acceptableUseUrl" ~ '^https://[^\s<>"]+$' and char_length("acceptableUseUrl") <= 500)),
  "supportEmail" text check ("supportEmail" is null or ("supportEmail" ~ '^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$' and char_length("supportEmail") <= 254)),
  "supportUrl" text check ("supportUrl" is null or ("supportUrl" ~ '^https://[^\s<>"]+$' and char_length("supportUrl") <= 500)),
  "policyVersion" text check ("policyVersion" is null or "policyVersion" ~ '^[A-Za-z0-9._-]{1,64}$'),
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);

create table if not exists public."CommunicationPreferenceMigrationIssue" (
  "id" text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "legacyTable" text not null check ("legacyTable" in ('CommunicationSuppression', 'CommunicationConsent', 'MarketingPreference')),
  "legacyId" text not null,
  "code" text not null check ("code" in ('UNNORMALIZED', 'COLLISION', 'UNSUPPORTED_SUBJECT')),
  "status" text not null default 'OPEN' check ("status" in ('OPEN', 'RESOLVED', 'INVALID_ADDRESS')),
  "detail" text check ("detail" is null or char_length("detail") <= 200),
  "createdAt" timestamptz not null default now(),
  "resolvedAt" timestamptz,
  constraint "CommunicationPreferenceMigrationIssue_unique" unique ("tenantId", "legacyTable", "legacyId", "code"),
  constraint "CommunicationPreferenceMigrationIssue_resolved_has_time" check (("status" = 'OPEN') = ("resolvedAt" is null))
);
create index if not exists "CommunicationPreferenceMigrationIssue_open"
  on public."CommunicationPreferenceMigrationIssue" ("createdAt") where "status" = 'OPEN';

-- ---------------------------------------------------------------------------------------------
-- Triggers: append-only history, the consent projection, suppression immutability.
-- All SECURITY INVOKER with a fixed search_path; EXECUTE revoked from PUBLIC (firing needs none).
-- ---------------------------------------------------------------------------------------------
create or replace function public.comm_preference_stamp_recorded() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_table_name = 'CommunicationConsentEvent' then
    new."recordedAt" := clock_timestamp();
  else
    new."createdAt" := clock_timestamp();
  end if;
  return new;
end $$;

-- Rows never change. A DELETE is allowed only when it cascades from removing the workspace (or the
-- recipient/purpose row) through a foreign key (pg_trigger_depth() > 1); a direct DELETE, UPDATE or
-- TRUNCATE is refused for every role.
create or replace function public.comm_preference_append_only() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'COMM_APPEND_ONLY: % rows cannot be changed or removed (%)', tg_table_name, tg_op
    using errcode = '42501';
end $$;

-- The projection: the newest decision (by occurredAt; a tie goes to the later insert) per subject,
-- channel and scope. Runs as the inserting role, so it is subject to the same row security.
create or replace function public.comm_consent_state_apply() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  insert into public."CommunicationConsentState" as s ("tenantId", "subjectKey", "channel", "scopeKey", "status", "eventId", "occurredAt", "updatedAt")
  values (new."tenantId", new."subjectKey", new."channel", new."scopeKey", new."status", new."id", new."occurredAt", clock_timestamp())
  on conflict ("tenantId", "subjectKey", "channel", "scopeKey") do update
    set "status" = excluded."status", "eventId" = excluded."eventId", "occurredAt" = excluded."occurredAt", "updatedAt" = excluded."updatedAt"
    where s."occurredAt" <= excluded."occurredAt";
  return new;
end $$;

-- Suppression rows are revoked by a recorded update, once. Nothing else about a row changes, except
-- linking a recipient to a row that had none. DELETE only through a cascade; TRUNCATE never.
create or replace function public.comm_suppression_entry_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if pg_catalog.pg_trigger_depth() > 1 then
      return old;
    end if;
    raise exception 'COMM_SUPPRESSION_NO_DELETE: revoke the suppression instead' using errcode = '42501';
  end if;
  if tg_op = 'TRUNCATE' then
    raise exception 'COMM_SUPPRESSION_NO_DELETE: revoke the suppression instead' using errcode = '42501';
  end if;
  if old."revokedAt" is not null then
    raise exception 'COMM_SUPPRESSION_ALREADY_REVOKED' using errcode = '55000';
  end if;
  if (new."id", new."tenantId", new."channel", new."addressHash", new."reason", new."source", new."sourceRef", new."note",
      new."legacyReason", new."legacyRef", new."expiresAt", new."createdAt", new."createdBy")
     is distinct from
     (old."id", old."tenantId", old."channel", old."addressHash", old."reason", old."source", old."sourceRef", old."note",
      old."legacyReason", old."legacyRef", old."expiresAt", old."createdAt", old."createdBy") then
    raise exception 'COMM_SUPPRESSION_IMMUTABLE' using errcode = '42501';
  end if;
  if old."recipientId" is not null and new."recipientId" is distinct from old."recipientId" then
    raise exception 'COMM_SUPPRESSION_IMMUTABLE' using errcode = '42501';
  end if;
  return new;
end $$;

revoke all on function public.comm_preference_stamp_recorded() from public;
revoke all on function public.comm_preference_append_only() from public;
revoke all on function public.comm_consent_state_apply() from public;
revoke all on function public.comm_suppression_entry_guard() from public;

do $$
declare
  t text;
begin
  foreach t in array array['CommunicationConsentEvent', 'CommunicationPurposeBasisChange'] loop
    execute format('drop trigger if exists comm_preference_stamp on public.%I', t);
    execute format('create trigger comm_preference_stamp before insert on public.%I for each row execute function public.comm_preference_stamp_recorded()', t);
    execute format('drop trigger if exists comm_preference_no_change on public.%I', t);
    execute format('create trigger comm_preference_no_change before update or delete on public.%I for each row execute function public.comm_preference_append_only()', t);
    execute format('drop trigger if exists comm_preference_no_truncate on public.%I', t);
    execute format('create trigger comm_preference_no_truncate before truncate on public.%I for each statement execute function public.comm_preference_append_only()', t);
    execute format('alter table public.%I enable always trigger comm_preference_stamp', t);
    execute format('alter table public.%I enable always trigger comm_preference_no_change', t);
    execute format('alter table public.%I enable always trigger comm_preference_no_truncate', t);
  end loop;
end $$;

drop trigger if exists comm_consent_state_apply on public."CommunicationConsentEvent";
create trigger comm_consent_state_apply after insert on public."CommunicationConsentEvent"
  for each row execute function public.comm_consent_state_apply();
alter table public."CommunicationConsentEvent" enable always trigger comm_consent_state_apply;

drop trigger if exists comm_suppression_entry_guard on public."CommunicationSuppressionEntry";
create trigger comm_suppression_entry_guard before update or delete on public."CommunicationSuppressionEntry"
  for each row execute function public.comm_suppression_entry_guard();
drop trigger if exists comm_suppression_entry_no_truncate on public."CommunicationSuppressionEntry";
create trigger comm_suppression_entry_no_truncate before truncate on public."CommunicationSuppressionEntry"
  for each statement execute function public.comm_suppression_entry_guard();
alter table public."CommunicationSuppressionEntry" enable always trigger comm_suppression_entry_guard;
alter table public."CommunicationSuppressionEntry" enable always trigger comm_suppression_entry_no_truncate;

-- ---------------------------------------------------------------------------------------------
-- Row security and explicit (empty) PUBLIC grants.
-- ---------------------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['CommunicationConsentPurpose', 'CommunicationPurposeBasisChange', 'CommunicationRecipient',
                           'CommunicationRecipientLink', 'CommunicationConsentEvent', 'CommunicationConsentState',
                           'CommunicationSuppressionEntry', 'CommunicationPreferenceSettings',
                           'CommunicationPreferenceMigrationIssue'] loop
    execute format('revoke all on public.%I from public', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Starter purposes for every existing workspace (input I5 open; new workspaces get the same set from
-- the CRM code, src/lib/communication-preferences/purposes.ts DEFAULT_PURPOSES, on first use).
-- ---------------------------------------------------------------------------------------------
insert into public."CommunicationConsentPurpose"
  ("id", "tenantId", "key", "label", "description", "category", "consentMode", "isDefault", "sortOrder", "createdBy")
select gen_random_uuid()::text, t.id, d.key, d.label, d.description, d.category, d.mode, true, d.sort, 'migration-0181'
from public."Tenant" t
cross join (values
  ('transactional', 'Account and service messages', 'Confirmations, receipts and messages about something you asked for.', 'TRANSACTIONAL', 'OPT_OUT', 10),
  ('business_updates', 'Updates about your enquiry', 'Follow-ups from our team about your enquiry or application.', 'BUSINESS', 'OPT_OUT', 20),
  ('newsletter', 'News and offers', 'Newsletters, programme news and offers.', 'MARKETING', 'OPT_IN', 30),
  ('events', 'Events and webinars', 'Invitations to events, webinars and open days.', 'MARKETING', 'OPT_IN', 40),
  ('admissions_offers', 'Admissions and offers', 'Admission openings, scholarships and course offers.', 'MARKETING', 'OPT_IN', 50)
) as d(key, label, description, category, mode, sort)
on conflict ("tenantId", "key") do nothing;

-- ---------------------------------------------------------------------------------------------
-- Data migration 1: legacy email suppressions.
-- ---------------------------------------------------------------------------------------------
insert into public."CommunicationRecipient" ("id", "tenantId", "channel", "addressHash", "address", "addressDomain", "normalizationVersion")
select gen_random_uuid()::text, n."tenantId", 'EMAIL', encode(sha256(convert_to(n.normalized, 'UTF8')), 'hex'), n.normalized,
       substring(n.normalized from '@([^@]+)$'), 1
from (
  select distinct s."tenantId", public.comm_normalize_email_ascii_v1(s.address) as normalized
  from public."CommunicationSuppression" s
  where s.channel = 'EMAIL'
) n
where n.normalized is not null
on conflict ("tenantId", "channel", "addressHash") do nothing;

with src as (
  select s.id, s."tenantId", s.reason, s."expiresAt", (s."createdAt" at time zone 'UTC') as created_at,
         public.comm_normalize_email_ascii_v1(s.address) as normalized,
         case
           when upper(coalesce(s.reason, '')) ~ 'COMPLAIN|SPAM' then 'COMPLAINT'
           when upper(coalesce(s.reason, '')) ~ 'BOUNCE' then 'HARD_BOUNCE'
           when upper(coalesce(s.reason, '')) ~ 'UNSUBSCRIBE|OPT_?OUT|STOP' then 'UNSUBSCRIBE'
           else 'MANUAL'
         end as mapped
  from public."CommunicationSuppression" s
  where s.channel = 'EMAIL'
), ranked as (
  select src.*, encode(sha256(convert_to(src.normalized, 'UTF8')), 'hex') as hash,
         row_number() over (partition by src."tenantId", src.normalized, src.mapped order by src.created_at, src.id) as rn
  from src
  where src.normalized is not null
)
insert into public."CommunicationSuppressionEntry"
  ("id", "tenantId", "channel", "addressHash", "recipientId", "reason", "source", "legacyReason", "legacyRef", "expiresAt", "createdAt", "createdBy")
select gen_random_uuid()::text, r."tenantId", 'EMAIL', r.hash, rc.id, r.mapped, 'LEGACY_MIGRATION', left(r.reason, 80),
       'CommunicationSuppression:' || r.id, r."expiresAt", r.created_at, 'migration-0181'
from ranked r
join public."CommunicationRecipient" rc on rc."tenantId" = r."tenantId" and rc.channel = 'EMAIL' and rc."addressHash" = r.hash
where r.rn = 1
  and not exists (select 1 from public."CommunicationSuppressionEntry" e where e."tenantId" = r."tenantId" and e."legacyRef" = 'CommunicationSuppression:' || r.id)
on conflict ("tenantId", "channel", "addressHash", "reason") where "revokedAt" is null do nothing;

-- Collisions (several legacy rows -> one address and reason): merged into the row kept above.
with src as (
  select s.id, s."tenantId", (s."createdAt" at time zone 'UTC') as created_at, public.comm_normalize_email_ascii_v1(s.address) as normalized,
         case
           when upper(coalesce(s.reason, '')) ~ 'COMPLAIN|SPAM' then 'COMPLAINT'
           when upper(coalesce(s.reason, '')) ~ 'BOUNCE' then 'HARD_BOUNCE'
           when upper(coalesce(s.reason, '')) ~ 'UNSUBSCRIBE|OPT_?OUT|STOP' then 'UNSUBSCRIBE'
           else 'MANUAL'
         end as mapped
  from public."CommunicationSuppression" s
  where s.channel = 'EMAIL'
), ranked as (
  select src.*, row_number() over (partition by src."tenantId", src.normalized, src.mapped order by src.created_at, src.id) as rn
  from src
  where src.normalized is not null
)
insert into public."CommunicationPreferenceMigrationIssue" ("id", "tenantId", "legacyTable", "legacyId", "code", "status", "detail", "resolvedAt")
select gen_random_uuid()::text, r."tenantId", 'CommunicationSuppression', r.id, 'COLLISION', 'RESOLVED', 'merged: ' || r.mapped, now()
from ranked r
where r.rn > 1
on conflict ("tenantId", "legacyTable", "legacyId", "code") do nothing;

-- Not plain ASCII (IDN, display names with non-ASCII text) or not an address: finished by the
-- worker with the shared JS normalizer (comm-preferences.ts resolveLegacyMigrationIssues).
insert into public."CommunicationPreferenceMigrationIssue" ("id", "tenantId", "legacyTable", "legacyId", "code", "status")
select gen_random_uuid()::text, s."tenantId", 'CommunicationSuppression', s.id, 'UNNORMALIZED', 'OPEN'
from public."CommunicationSuppression" s
where s.channel = 'EMAIL' and public.comm_normalize_email_ascii_v1(s.address) is null
on conflict ("tenantId", "legacyTable", "legacyId", "code") do nothing;

-- ---------------------------------------------------------------------------------------------
-- Data migration 2: legacy per-record consent (timestamps were stored as UTC wall-clock).
-- ---------------------------------------------------------------------------------------------
insert into public."CommunicationConsentEvent"
  ("id", "tenantId", "subjectKey", "entityType", "entityId", "channel", "scopeKey", "status", "source", "actorKind",
   "lawfulBasis", "evidence", "legacyRef", "occurredAt")
select gen_random_uuid()::text, c."tenantId", 'e:' || upper(c."entityType") || ':' || c."entityId", upper(c."entityType"), c."entityId",
       c.channel, 'channel', c.status, 'LEGACY_MIGRATION', 'MIGRATION', c."lawfulBasis",
       jsonb_build_object('legacyTable', 'CommunicationConsent', 'legacyId', c.id, 'legacySource', left(coalesce(c.source, ''), 80)),
       'CommunicationConsent:' || c.id, (c."updatedAt" at time zone 'UTC')
from public."CommunicationConsent" c
where c.channel in ('EMAIL', 'WHATSAPP', 'SMS')
  and (c.status = 'OPTED_OUT' or (c.status = 'OPTED_IN' and c."lawfulBasis" = 'CONSENT'))
  and upper(c."entityType") ~ '^[A-Z_]{2,40}$' and char_length(c."entityId") between 1 and 128
order by c."updatedAt", c.id
on conflict ("tenantId", "legacyRef") where "legacyRef" is not null do nothing;

insert into public."CommunicationPreferenceMigrationIssue" ("id", "tenantId", "legacyTable", "legacyId", "code", "status")
select gen_random_uuid()::text, c."tenantId", 'CommunicationConsent', c.id, 'UNSUPPORTED_SUBJECT', 'OPEN'
from public."CommunicationConsent" c
where c.channel in ('EMAIL', 'WHATSAPP', 'SMS')
  and c.status = 'OPTED_OUT'
  and not (upper(c."entityType") ~ '^[A-Z_]{2,40}$' and char_length(c."entityId") between 1 and 128)
on conflict ("tenantId", "legacyTable", "legacyId", "code") do nothing;

-- ---------------------------------------------------------------------------------------------
-- Data migration 3: legacy marketing preferences (topic GENERAL = all marketing).
-- ---------------------------------------------------------------------------------------------
insert into public."CommunicationConsentEvent"
  ("id", "tenantId", "subjectKey", "entityType", "entityId", "channel", "scopeKey", "status", "source", "actorKind",
   "evidence", "legacyRef", "occurredAt")
select gen_random_uuid()::text, p."tenantId", 'e:' || p."recordType" || ':' || p."recordId", p."recordType", p."recordId",
       ch.channel, 'category:MARKETING', 'OPTED_OUT', 'LEGACY_MIGRATION', 'MIGRATION',
       jsonb_build_object('legacyTable', 'MarketingPreference', 'legacyId', p.id, 'topic', left(p.topic, 80), 'legacySource', left(coalesce(p.source, ''), 80)),
       'MarketingPreference:' || p.id || ':' || ch.channel, p."updatedAt"
from public."MarketingPreference" p
cross join (values ('EMAIL'), ('WHATSAPP'), ('SMS')) as ch(channel)
where p."isOptedIn" = false and char_length(p."recordId") between 1 and 128
order by p."updatedAt", p.id
on conflict ("tenantId", "legacyRef") where "legacyRef" is not null do nothing;

comment on table public."CommunicationConsentEvent" is 'P2 WP-H append-only consent proof (subject, channel, scope, status, source, actor, basis, policy version, evidence). The current state is CommunicationConsentState.';
comment on table public."CommunicationSuppressionEntry" is 'P2 WP-H tenant suppression keyed by the P1 contracts address hash. Revocation is a recorded update; rows are never deleted.';
comment on table public."CommunicationPurposeBasisChange" is 'P2 WP-H append-only history of purpose consent-mode / lawful-basis changes with the Tenant Admin statement.';
comment on function public.comm_normalize_email_ascii_v1(text) is 'SQL twin of packages/communication-contracts recipient-hash normalizeEmailAddress for plain-ASCII input (null otherwise).';
