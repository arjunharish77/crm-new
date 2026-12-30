-- Portals: websites a workspace builds inside the CRM, on its own web address, where people sign in, fill in a form,
-- upload documents, ask questions and see where they stand (docs/crm/PORTALS_PLAN.md; owner, 30 Dec 2026).
--
-- One new module key and new tables. No existing table is changed. An older image ignores all of it.
-- The module is off in every workspace, and stays off for a new one, until the Super Admin switches it on.
--
-- Nothing here belongs to one industry: a submission names its pack ('education', 'request', later others), and what
-- the pack made in the CRM (a lead, an application, an opportunity) hangs off it as plain links.
--
-- Row security: every new table has the `tenant_scope` policy, enabled but not forced (as 0219).
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into public."PlatformModule" ("key", "name", "description", "category", "isCore") values
  ('PORTALS', 'Portals', 'Websites built inside the CRM where people apply, upload documents, pay and follow their request.', 'ENGAGEMENT', false)
on conflict ("key") do nothing;

with added as (
  insert into public."TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, t.id, 'PORTALS', 'DISABLED', 'Off until the platform admin switches it on'
    from public."Tenant" t
   where not exists (select 1 from public."TenantModuleEntitlement" e where e."tenantId" = t.id and e."moduleKey" = 'PORTALS')
  returning "tenantId"
)
insert into public."TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", 'PORTALS', 'DISABLED', 'Off until the platform admin switches it on' from added;

-- ---- A portal: its draft and which numbered versions are on staging and live -------------------------------
create table if not exists public."Portal" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "name" text not null check (length("name") between 1 and 120),
  "packKey" text not null default 'education' check ("packKey" ~ '^[a-z][a-z0-9_]{1,39}$'),
  -- Sign-in, partners, questions, senders: how the portal works (src/lib/portals/settings.ts). Not versioned.
  "settings" jsonb not null default '{}'::jsonb check (jsonb_typeof("settings") = 'object'),
  -- The page format (src/lib/portals/document.ts).
  "draft" jsonb not null check (jsonb_typeof("draft") = 'object'),
  "draftRevision" integer not null default 1 check ("draftRevision" > 0),
  "draftUpdatedBy" text,
  "draftUpdatedVia" text not null default 'BUILDER' check ("draftUpdatedVia" in ('BUILDER', 'MCP', 'TEMPLATE', 'SYSTEM')),
  "draftUpdatedAt" timestamptz not null default now(),
  "nextVersion" integer not null default 1 check ("nextVersion" > 0),
  "nextSubmission" integer not null default 1001 check ("nextSubmission" > 0),
  "stagingVersionId" text,
  "liveVersionId" text,
  -- PAUSED: the live address answers with a "closed for now" page.
  "status" text not null default 'ACTIVE' check ("status" in ('ACTIVE', 'PAUSED', 'ARCHIVED')),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id)
);
create index if not exists "Portal_tenant" on public."Portal" ("tenantId", "status", "createdAt" desc);

-- A version never changes once made (the trigger below).
create table if not exists public."PortalVersion" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "number" integer not null check ("number" > 0),
  "document" jsonb not null check (jsonb_typeof("document") = 'object'),
  "contentHash" text not null,
  "note" text,
  "createdBy" text,
  "createdVia" text not null default 'BUILDER' check ("createdVia" in ('BUILDER', 'MCP', 'SYSTEM')),
  "createdAt" timestamptz not null default now(),
  unique ("portalId", "number"),
  unique ("tenantId", "portalId", id),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalVersion_portal" on public."PortalVersion" ("tenantId", "portalId", "number" desc);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'Portal_staging_version') then
    alter table public."Portal" add constraint "Portal_staging_version" foreign key ("tenantId", id, "stagingVersionId")
      references public."PortalVersion"("tenantId", "portalId", id) deferrable initially deferred;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'Portal_live_version') then
    alter table public."Portal" add constraint "Portal_live_version" foreign key ("tenantId", id, "liveVersionId")
      references public."PortalVersion"("tenantId", "portalId", id) deferrable initially deferred;
  end if;
end $$;

create or replace function public.portal_version_is_fixed() returns trigger language plpgsql as $$
begin
  raise exception 'PORTAL_VERSION_IS_FIXED' using errcode = '55000';
end $$;
drop trigger if exists "PortalVersion_fixed" on public."PortalVersion";
create trigger "PortalVersion_fixed" before update on public."PortalVersion" for each row execute function public.portal_version_is_fixed();

-- Who put which version where, and who paused or changed the settings.
create table if not exists public."PortalLog" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "action" text not null,
  "versionId" text,
  "details" jsonb not null default '{}'::jsonb check (jsonb_typeof("details") = 'object'),
  "actorId" text,
  "actorName" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalLog_portal" on public."PortalLog" ("tenantId", "portalId", "createdAt" desc);

-- ---- Web addresses: one staging and one or more live ones per portal --------------------------------------
create table if not exists public."PortalDomain" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "environment" text not null check ("environment" in ('STAGING', 'LIVE')),
  "hostname" text not null check ("hostname" = lower("hostname") and length("hostname") <= 253),
  "token" text not null,
  "status" text not null default 'WAITING' check ("status" in ('WAITING', 'CONNECTED', 'PROBLEM')),
  "isMain" boolean not null default true,
  "connectedAt" timestamptz,
  "checkedAt" timestamptz,
  "lastError" text,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
-- One owner per proven address. An address that is only waiting doesn't keep another workspace from proving it.
create unique index if not exists "PortalDomain_connected_host" on public."PortalDomain" ("hostname") where "status" <> 'WAITING';
create unique index if not exists "PortalDomain_portal_host" on public."PortalDomain" ("portalId", "hostname");
create unique index if not exists "PortalDomain_main" on public."PortalDomain" ("portalId", "environment") where "isMain";
create index if not exists "PortalDomain_host" on public."PortalDomain" ("hostname");
create index if not exists "PortalDomain_portal" on public."PortalDomain" ("tenantId", "portalId");
create index if not exists "PortalDomain_check" on public."PortalDomain" ("checkedAt" nulls first);

-- ---- Pictures, fonts and downloads the pages use ----------------------------------------------------------
create table if not exists public."PortalAsset" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "kind" text not null check ("kind" in ('IMAGE', 'FONT', 'DOCUMENT')),
  "name" text not null,
  "alt" text not null default '',
  "fileObjectId" text not null references public."FileObject"(id) on delete restrict,
  "contentType" text not null,
  "byteSize" integer not null check ("byteSize" >= 0),
  "width" integer,
  "height" integer,
  "checksum" text not null,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "deletedAt" timestamptz,
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalAsset_portal" on public."PortalAsset" ("tenantId", "portalId", "createdAt" desc) where "deletedAt" is null;
create index if not exists "PortalAsset_file" on public."PortalAsset" ("fileObjectId");

-- One-time links: UPLOAD (drop pictures for the builder or an AI app), PREVIEW (look at the draft or a version).
create table if not exists public."PortalLink" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "kind" text not null check ("kind" in ('UPLOAD', 'PREVIEW')),
  "tokenHash" text not null unique,
  "versionId" text,
  "maxUses" integer not null default 1 check ("maxUses" between 1 and 100000),
  "uses" integer not null default 0,
  "expiresAt" timestamptz not null,
  "revokedAt" timestamptz,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalLink_portal" on public."PortalLink" ("tenantId", "portalId", "kind", "expiresAt");

-- Saved by the workspace for its next pages and portals.
create table if not exists public."PortalTemplate" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('PORTAL', 'PAGE', 'SECTION')),
  "packKey" text,
  "name" text not null,
  "description" text,
  "content" jsonb not null check (jsonb_typeof("content") = 'object'),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create index if not exists "PortalTemplate_tenant" on public."PortalTemplate" ("tenantId", "kind", "name");

-- Remarks reviewers leave on a page or a part of it.
create table if not exists public."PortalComment" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "pageId" text,
  "nodeId" text,
  "body" text not null check (length("body") between 1 and 4000),
  "authorId" text,
  "authorName" text,
  "resolvedAt" timestamptz,
  "resolvedBy" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalComment_portal" on public."PortalComment" ("tenantId", "portalId", "createdAt" desc);

-- Who may open staging, and the only people its messages go to.
create table if not exists public."PortalTester" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "name" text not null,
  "email" text check ("email" = lower("email")),
  "phone" text,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  check ("email" is not null or "phone" is not null),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create unique index if not exists "PortalTester_email" on public."PortalTester" ("portalId", "email") where "email" is not null;
create unique index if not exists "PortalTester_phone" on public."PortalTester" ("portalId", "phone") where "phone" is not null;
create index if not exists "PortalTester_tenant" on public."PortalTester" ("tenantId", "portalId");

-- ---- The people who sign in. Never CRM users ---------------------------------------------------------------
create table if not exists public."PortalAccount" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  -- Staging accounts are test accounts: they never get a lead and never count.
  "isTest" boolean not null default false,
  "kind" text not null default 'PERSON' check ("kind" in ('PERSON', 'PARTNER')),
  "partnerId" text,
  "name" text not null default '',
  "email" text check ("email" = lower("email")),
  "emailVerifiedAt" timestamptz,
  "phone" text,
  "phoneVerifiedAt" timestamptz,
  "locale" text,
  "leadId" text,
  -- First visit: utm tags, referrer, landing page, partner link.
  "source" jsonb not null default '{}'::jsonb check (jsonb_typeof("source") = 'object'),
  "status" text not null default 'ACTIVE' check ("status" in ('ACTIVE', 'BLOCKED', 'ERASED')),
  "lastSeenAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create unique index if not exists "PortalAccount_email" on public."PortalAccount" ("portalId", "isTest", "email") where "emailVerifiedAt" is not null and "status" <> 'ERASED';
create unique index if not exists "PortalAccount_phone" on public."PortalAccount" ("portalId", "isTest", "phone") where "phoneVerifiedAt" is not null and "status" <> 'ERASED';
create index if not exists "PortalAccount_lead" on public."PortalAccount" ("tenantId", "leadId") where "leadId" is not null;
create index if not exists "PortalAccount_list" on public."PortalAccount" ("tenantId", "portalId", "createdAt" desc);

create table if not exists public."PortalSession" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "tokenHash" text not null unique,
  "expiresAt" timestamptz not null,
  "lastSeenAt" timestamptz not null default now(),
  "revokedAt" timestamptz,
  "userAgent" text,
  "ipHash" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade
);
create index if not exists "PortalSession_account" on public."PortalSession" ("tenantId", "accountId");
create index if not exists "PortalSession_expiry" on public."PortalSession" ("expiresAt");

-- A sign-in code: only its hash, tied to the browser that asked (challengeHash), five tries, ten minutes.
create table if not exists public."PortalCode" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "isTest" boolean not null default false,
  "purpose" text not null check ("purpose" in ('SIGN_IN', 'ADD_CONTACT', 'CONFIRM')),
  "channel" text not null check ("channel" in ('EMAIL', 'WHATSAPP', 'SMS')),
  "destination" text not null,
  "accountId" text,
  "codeHash" text not null,
  "challengeHash" text not null unique,
  "attempts" integer not null default 0,
  -- What was typed at sign-up (name, consent, source), kept until the code is used.
  "context" jsonb not null default '{}'::jsonb check (jsonb_typeof("context") = 'object'),
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalCode_destination" on public."PortalCode" ("portalId", "destination", "createdAt" desc);
create index if not exists "PortalCode_expiry" on public."PortalCode" ("expiresAt");
create index if not exists "PortalCode_tenant" on public."PortalCode" ("tenantId", "portalId");

create table if not exists public."PortalConsent" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "kind" text not null check ("kind" in ('PRIVACY', 'TERMS', 'MARKETING', 'GUARDIAN', 'DECLARATION')),
  "wording" text not null,
  "wordingHash" text not null,
  "versionId" text,
  "submissionId" text,
  "ipHash" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade
);
create index if not exists "PortalConsent_account" on public."PortalConsent" ("tenantId", "accountId", "createdAt" desc);

-- ---- What a person sends in --------------------------------------------------------------------------------
create table if not exists public."PortalSubmission" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "isTest" boolean not null default false,
  "number" integer not null,
  "packKey" text not null,
  "formId" text not null,
  -- The version whose form it was started with: questions don't change under someone who is filling them in.
  "versionId" text,
  "form" jsonb not null check (jsonb_typeof("form") = 'object'),
  "title" text not null default '',
  -- What it is about, for the pack: { programId, intakeId, courseId } or { opportunityTypeId } …
  "subject" jsonb not null default '{}'::jsonb check (jsonb_typeof("subject") = 'object'),
  "answers" jsonb not null default '{}'::jsonb check (jsonb_typeof("answers") = 'object'),
  "revision" integer not null default 1 check ("revision" > 0),
  "progress" integer not null default 0 check ("progress" between 0 and 100),
  "lastStep" text,
  "status" text not null default 'IN_PROGRESS' check ("status" in ('IN_PROGRESS', 'WAITING_CONFIRM', 'SUBMITTED', 'REOPENED', 'WITHDRAWN', 'CLOSED')),
  -- Section ids staff opened again after it was sent in.
  "openSections" jsonb not null default '[]'::jsonb check (jsonb_typeof("openSections") = 'array'),
  "reopenNote" text,
  "leadId" text,
  "applicationId" text,
  "opportunityId" text,
  "caseId" text,
  -- The stage the person was last told about; the worker compares it with where the record is now.
  "stageId" text,
  -- A partner who fills it in for someone; confirmed by that person where the portal asks for it.
  "partnerId" text,
  "partnerAccountId" text,
  "confirmedAt" timestamptz,
  -- The pack's own work in the CRM that hasn't gone through yet; the worker tries again.
  "syncStatus" text not null default 'DONE' check ("syncStatus" in ('DONE', 'PENDING', 'FAILED')),
  "syncError" text,
  "syncAttempts" integer not null default 0,
  "nextSyncAt" timestamptz,
  "syncClaimedAt" timestamptz,
  -- Goes up with every wish to write to the CRM, so that one that comes while the last is running isn't lost.
  "syncWanted" integer not null default 0,
  "requestKey" text,
  "submittedAt" timestamptz,
  "withdrawnAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  unique ("portalId", "number"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade
);
create unique index if not exists "PortalSubmission_request" on public."PortalSubmission" ("accountId", "requestKey") where "requestKey" is not null;
create index if not exists "PortalSubmission_list" on public."PortalSubmission" ("tenantId", "isTest", "createdAt" desc);
create index if not exists "PortalSubmission_portal" on public."PortalSubmission" ("tenantId", "portalId", "isTest", "status", "updatedAt" desc);
create index if not exists "PortalSubmission_account" on public."PortalSubmission" ("tenantId", "accountId", "createdAt" desc);
create index if not exists "PortalSubmission_lead" on public."PortalSubmission" ("tenantId", "leadId") where "leadId" is not null;
create unique index if not exists "PortalSubmission_application" on public."PortalSubmission" ("tenantId", "applicationId") where "applicationId" is not null;
create index if not exists "PortalSubmission_opportunity" on public."PortalSubmission" ("tenantId", "opportunityId") where "opportunityId" is not null;
create index if not exists "PortalSubmission_partner" on public."PortalSubmission" ("tenantId", "partnerId") where "partnerId" is not null;
create index if not exists "PortalSubmission_partner_account" on public."PortalSubmission" ("tenantId", "partnerAccountId") where "partnerAccountId" is not null;
create index if not exists "PortalSubmission_sync" on public."PortalSubmission" ("nextSyncAt") where "syncStatus" = 'PENDING';

-- What happened to a submission; `isShown` ones are the person's own timeline.
create table if not exists public."PortalSubmissionEvent" (
  id text primary key,
  "tenantId" text not null,
  "submissionId" text not null,
  "kind" text not null,
  "isShown" boolean not null default false,
  "actorKind" text not null check ("actorKind" in ('PERSON', 'PARTNER', 'STAFF', 'SYSTEM')),
  "actorId" text,
  "actorName" text,
  "details" jsonb not null default '{}'::jsonb check (jsonb_typeof("details") = 'object'),
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id) on delete cascade
);
create index if not exists "PortalSubmissionEvent_submission" on public."PortalSubmissionEvent" ("tenantId", "submissionId", "createdAt" desc);

-- Files from strangers. Nobody can open one before the scanner said CLEAN.
create table if not exists public."PortalFile" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "submissionId" text,
  -- The question or checklist item it answers.
  "fieldKey" text not null,
  "documentTypeId" text,
  "applicationDocumentId" text,
  "fileName" text not null,
  "contentType" text not null,
  "byteSize" integer not null check ("byteSize" >= 0),
  "fileObjectId" text references public."FileObject"(id) on delete set null,
  "scanStatus" text not null default 'WAITING' check ("scanStatus" in ('WAITING', 'CLEAN', 'INFECTED', 'FAILED', 'NOT_SCANNED')),
  "scanStartedAt" timestamptz,
  "scannedAt" timestamptz,
  "scanAttempts" integer not null default 0,
  "reviewStatus" text not null default 'NEW' check ("reviewStatus" in ('NEW', 'ACCEPTED', 'REFUSED')),
  "reviewReason" text,
  "reviewedBy" text,
  "reviewedAt" timestamptz,
  "requestKey" text,
  "deletedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id) on delete cascade
);
create index if not exists "PortalFile_submission" on public."PortalFile" ("tenantId", "submissionId", "createdAt" desc) where "deletedAt" is null;
create index if not exists "PortalFile_account" on public."PortalFile" ("tenantId", "accountId");
create index if not exists "PortalFile_portal" on public."PortalFile" ("tenantId", "portalId");
create index if not exists "PortalFile_object" on public."PortalFile" ("fileObjectId") where "fileObjectId" is not null;
create index if not exists "PortalFile_scan" on public."PortalFile" ("createdAt") where "scanStatus" = 'WAITING' and "deletedAt" is null;
create unique index if not exists "PortalFile_request" on public."PortalFile" ("accountId", "requestKey") where "requestKey" is not null;

-- Questions and answers between the person and staff, where the portal uses the chat (otherwise a case holds them).
create table if not exists public."PortalMessage" (
  id text primary key,
  "tenantId" text not null,
  "portalId" text not null,
  "accountId" text not null,
  "submissionId" text,
  "caseId" text,
  "caseMessageId" text,
  "from" text not null check ("from" in ('PERSON', 'STAFF')),
  "authorId" text,
  "authorName" text,
  "body" text not null check (length("body") between 1 and 8000),
  "readAt" timestamptz,
  "requestKey" text,
  "createdAt" timestamptz not null default now(),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "accountId") references public."PortalAccount"("tenantId", id) on delete cascade,
  foreign key ("tenantId", "submissionId") references public."PortalSubmission"("tenantId", id) on delete cascade
);
create index if not exists "PortalMessage_thread" on public."PortalMessage" ("tenantId", "accountId", "createdAt" desc);
create index if not exists "PortalMessage_submission" on public."PortalMessage" ("tenantId", "submissionId", "createdAt" desc) where "submissionId" is not null;
create index if not exists "PortalMessage_portal" on public."PortalMessage" ("tenantId", "portalId", "createdAt" desc);
create index if not exists "PortalMessage_unread" on public."PortalMessage" ("tenantId", "portalId") where "readAt" is null and "from" = 'PERSON';
create unique index if not exists "PortalMessage_request" on public."PortalMessage" ("accountId", "requestKey") where "requestKey" is not null;
create unique index if not exists "PortalMessage_case_message" on public."PortalMessage" ("tenantId", "caseMessageId") where "caseMessageId" is not null;

-- Visits and steps, counted per day; no person in it (the drop-off report).
create table if not exists public."PortalDailyCount" (
  "tenantId" text not null,
  "portalId" text not null,
  "day" date not null,
  "kind" text not null check ("kind" in ('VISIT', 'CODE_SENT', 'SIGN_UP', 'SIGN_IN', 'STARTED', 'STEP', 'SUBMITTED', 'PAID')),
  "key" text not null default '',
  "count" integer not null default 0,
  primary key ("portalId", "day", "kind", "key"),
  foreign key ("tenantId", "portalId") references public."Portal"("tenantId", id) on delete cascade
);
create index if not exists "PortalDailyCount_tenant" on public."PortalDailyCount" ("tenantId", "day");

-- ---- Row security and rights -------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['Portal', 'PortalVersion', 'PortalLog', 'PortalDomain', 'PortalAsset', 'PortalLink', 'PortalTemplate',
    'PortalComment', 'PortalTester', 'PortalAccount', 'PortalSession', 'PortalCode', 'PortalConsent', 'PortalSubmission',
    'PortalSubmissionEvent', 'PortalFile', 'PortalMessage', 'PortalDailyCount']
  loop
    execute format('alter table public.%I enable row level security', t);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t and policyname = 'tenant_scope') then
      execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    end if;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;
