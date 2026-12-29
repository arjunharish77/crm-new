-- Internal Tickets: tickets staff raise to each other, inside the CRM only (docs/crm/INTERNAL_TICKETS_PLAN.md;
-- owner, 29 Dec 2026).
--
-- One new module key and ten new tables. No existing table is changed. An older image ignores all of it.
-- The module is off in every workspace, and stays off for a new one, until the Super Admin switches it on.
--
-- Row security: every new table has the `tenant_scope` policy, enabled but not forced (as 0214).
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

insert into public."PlatformModule" ("key", "name", "description", "category", "isCore") values
  ('INTERNAL_TICKETS', 'Internal Tickets', 'Staff raise tickets to each other and settle them in a chat inside the CRM.', 'OPERATIONS', false)
on conflict ("key") do nothing;

with added as (
  insert into public."TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, t.id, 'INTERNAL_TICKETS', 'DISABLED', 'Off until the platform admin switches it on'
    from public."Tenant" t
   where not exists (select 1 from public."TenantModuleEntitlement" e where e."tenantId" = t.id and e."moduleKey" = 'INTERNAL_TICKETS')
  returning "tenantId"
)
insert into public."TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", 'INTERNAL_TICKETS', 'DISABLED', 'Off until the platform admin switches it on' from added;

-- ---- One row per workspace: the next ticket number and its working hours -----------------------------------
create table if not exists public."InternalTicketSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "nextNumber" integer not null default 1001 check ("nextNumber" > 0),
  -- 0 = Sunday … 6 = Saturday, in the workspace's own time zone.
  "workingDays" integer[] not null default '{1,2,3,4,5,6}',
  "dayStart" text not null default '09:30' check ("dayStart" ~ '^\d{2}:\d{2}$'),
  "dayEnd" text not null default '18:30' check ("dayEnd" ~ '^\d{2}:\d{2}$'),
  -- ["2027-01-26", …]
  "holidays" jsonb not null default '[]'::jsonb check (jsonb_typeof("holidays") = 'array'),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

-- ---- Categories: who works on them, who may see their tickets, and their rules -----------------------------
create table if not exists public."InternalTicketCategory" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "name" text not null,
  "description" text,
  "position" integer not null default 0,
  "isActive" boolean not null default true,
  "visibility" text not null default 'PEOPLE' check ("visibility" in ('PEOPLE', 'EVERYONE', 'PRIVATE')),
  -- Sharing, deadlines, approval, closing, questions and the lead card (src/lib/internal-tickets/category.ts).
  "config" jsonb not null default '{}'::jsonb check (jsonb_typeof("config") = 'object'),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create unique index if not exists "InternalTicketCategory_name" on public."InternalTicketCategory" ("tenantId", lower("name"));

-- Who a category's tickets are shared out to: people, teams (Team.id) and sales groups (SalesGroup.id).
create table if not exists public."InternalTicketCategoryTarget" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "categoryId" text not null references public."InternalTicketCategory"(id) on delete cascade,
  "kind" text not null check ("kind" in ('USER', 'TEAM', 'GROUP')),
  "targetId" text not null,
  "weight" integer not null default 1 check ("weight" between 1 and 100),
  unique ("categoryId", "kind", "targetId")
);
create index if not exists "InternalTicketCategoryTarget_tenant" on public."InternalTicketCategoryTarget" ("tenantId", "kind", "targetId");

-- NAMED: may open every ticket of a private category. APPROVER: may approve, where named people do.
create table if not exists public."InternalTicketCategoryPerson" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "categoryId" text not null references public."InternalTicketCategory"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "role" text not null check ("role" in ('NAMED', 'APPROVER')),
  unique ("categoryId", "role", "userId")
);
create index if not exists "InternalTicketCategoryPerson_user" on public."InternalTicketCategoryPerson" ("tenantId", "userId");

-- Whose turn it is, per category and person.
create table if not exists public."InternalTicketShare" (
  "categoryId" text not null references public."InternalTicketCategory"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "credit" double precision not null default 0,
  "lastAt" timestamptz,
  primary key ("categoryId", "userId")
);

-- ---- Tickets -----------------------------------------------------------------------------------------------
create table if not exists public."InternalTicket" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "number" integer not null,
  "categoryId" text not null references public."InternalTicketCategory"(id),
  "subject" text not null,
  "status" text not null default 'OPEN' check ("status" in ('WAITING_APPROVAL', 'OPEN', 'IN_PROGRESS', 'WAITING_RAISER', 'RESOLVED', 'CLOSED', 'REJECTED', 'CANCELLED')),
  "priority" text not null default 'NORMAL' check ("priority" in ('LOW', 'NORMAL', 'HIGH', 'URGENT')),
  -- Copied from the category when raised. A category made stricter takes its tickets along; one made more open doesn't.
  "visibility" text not null check ("visibility" in ('PEOPLE', 'EVERYONE', 'PRIVATE')),
  "raiserId" text references public."User"(id) on delete set null,
  "raisedForId" text references public."User"(id) on delete set null,
  -- Who wrote the subject and answers as they are now: only they read hidden numbers in them. Empty when they are of two people.
  "writtenById" text,
  "handlerId" text references public."User"(id) on delete set null,
  -- Whom the raiser chose, kept while the ticket waits for approval.
  "wantedHandlerId" text,
  -- Who handled it before it was passed to a team: sharing out leaves them out while the team has anybody else.
  "previousHandlerId" text,
  -- The people it is shared out among: the category's own, or a team or sales group it was passed to.
  "queueKind" text not null default 'CATEGORY' check ("queueKind" in ('CATEGORY', 'TEAM', 'GROUP')),
  "queueId" text,
  -- When its team could first see it: at once, or from the approval.
  "openedAt" timestamptz,
  -- The questions as they were when it was raised, and the answers by question id.
  "questions" jsonb not null default '[]'::jsonb check (jsonb_typeof("questions") = 'array'),
  "answers" jsonb not null default '{}'::jsonb check (jsonb_typeof("answers") = 'object'),
  -- One main link. `linkType` says which; the lead (and opportunity) behind it are filled in too.
  "linkType" text check ("linkType" in ('LEAD', 'OPPORTUNITY', 'APPLICATION', 'CASE')),
  "leadId" text references public."Lead"(id) on delete set null,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  "applicationId" text references public."Application"(id) on delete set null,
  "caseId" text references public."Case"(id) on delete set null,
  -- Whoever raised it could open the lead behind it: only then are the few chosen lead details shown to its handler.
  "leadShown" boolean not null default false,
  "followUpOfId" text references public."InternalTicket"(id) on delete set null,
  -- Approval.
  "approverIds" text[] not null default '{}',
  "approvalAskedAt" timestamptz,
  "approvalRemindedAt" timestamptz,
  "approvalDecidedAt" timestamptz,
  "approvalDecidedBy" text,
  -- Deadlines. While it waits for the raiser there is no due time; the working minutes left are kept instead.
  -- The minutes each due time stands for, so a changed priority keeps the time already used.
  "firstReplyMinutes" integer,
  "solveMinutes" integer,
  "firstReplyDueAt" timestamptz,
  "firstRepliedAt" timestamptz,
  "solveDueAt" timestamptz,
  "solveMinutesLeft" integer,
  "waitingSince" timestamptz,
  "waitedSeconds" integer not null default 0,
  "firstReplyWarnedAt" timestamptz,
  "firstReplyMissedAt" timestamptz,
  "solveWarnedAt" timestamptz,
  "solveMissedAt" timestamptz,
  "wasLate" boolean not null default false,
  -- The end.
  "resolvedAt" timestamptz,
  "resolvedBy" text,
  "resolutionNote" text,
  "closeAt" timestamptz,
  "closedAt" timestamptz,
  -- Empty when it closed by itself.
  "closedBy" text,
  "reopenUntil" timestamptz,
  "reopenCount" integer not null default 0,
  -- The browser's own key for one press of "Raise ticket", so pressing twice makes one ticket.
  "requestKey" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  "lastActivityAt" timestamptz not null default now()
);
create unique index if not exists "InternalTicket_number" on public."InternalTicket" ("tenantId", "number");
create unique index if not exists "InternalTicket_request" on public."InternalTicket" ("tenantId", "raiserId", "requestKey") where "requestKey" is not null;
create index if not exists "InternalTicket_recent" on public."InternalTicket" ("tenantId", "lastActivityAt" desc);
create index if not exists "InternalTicket_raiser" on public."InternalTicket" ("tenantId", "raiserId");
create index if not exists "InternalTicket_raised_for" on public."InternalTicket" ("tenantId", "raisedForId") where "raisedForId" is not null;
create index if not exists "InternalTicket_handler" on public."InternalTicket" ("tenantId", "handlerId", "status");
create index if not exists "InternalTicket_category" on public."InternalTicket" ("tenantId", "categoryId", "status");
-- Without the workspace: deleting a lead makes the database look for whatever still points at it (0216).
create index if not exists "InternalTicket_lead" on public."InternalTicket" ("leadId") where "leadId" is not null;
create index if not exists "InternalTicket_opportunity" on public."InternalTicket" ("opportunityId") where "opportunityId" is not null;
create index if not exists "InternalTicket_application" on public."InternalTicket" ("applicationId") where "applicationId" is not null;
create index if not exists "InternalTicket_follow_up" on public."InternalTicket" ("followUpOfId") where "followUpOfId" is not null;
create index if not exists "InternalTicket_case" on public."InternalTicket" ("caseId") where "caseId" is not null;
-- What the worker looks through every minute.
create index if not exists "InternalTicket_unfinished" on public."InternalTicket" ("tenantId", "status") where "status" in ('WAITING_APPROVAL', 'OPEN', 'IN_PROGRESS', 'WAITING_RAISER', 'RESOLVED');

create table if not exists public."InternalTicketFollower" (
  "ticketId" text not null references public."InternalTicket"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "addedBy" text,
  "createdAt" timestamptz not null default now(),
  primary key ("ticketId", "userId")
);
create index if not exists "InternalTicketFollower_user" on public."InternalTicketFollower" ("tenantId", "userId");

-- MESSAGE: everyone who can open the ticket. NOTE: the handling side only, never the raiser. EVENT: written by the CRM.
create table if not exists public."InternalTicketMessage" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "ticketId" text not null references public."InternalTicket"(id) on delete cascade,
  "kind" text not null check ("kind" in ('MESSAGE', 'NOTE', 'EVENT')),
  "authorId" text references public."User"(id) on delete set null,
  -- MESSAGE and NOTE: the text as a small document. EVENT: what happened.
  "body" jsonb not null default '{}'::jsonb check (jsonb_typeof("body") = 'object'),
  "text" text not null default '',
  "mentions" text[] not null default '{}',
  -- How it read before it was edited or deleted, oldest first.
  "earlier" jsonb not null default '[]'::jsonb check (jsonb_typeof("earlier") = 'array'),
  "requestKey" text,
  "createdAt" timestamptz not null default now(),
  "editedAt" timestamptz,
  "deletedAt" timestamptz
);
create index if not exists "InternalTicketMessage_ticket" on public."InternalTicketMessage" ("ticketId", "createdAt");
create index if not exists "InternalTicketMessage_author" on public."InternalTicketMessage" ("authorId") where "authorId" is not null;
create unique index if not exists "InternalTicketMessage_request" on public."InternalTicketMessage" ("ticketId", "authorId", "requestKey") where "requestKey" is not null;

-- A file is uploaded first (no ticket yet) and then belongs to the message, note or answer it was sent with.
create table if not exists public."InternalTicketFile" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "ticketId" text references public."InternalTicket"(id) on delete cascade,
  "messageId" text references public."InternalTicketMessage"(id) on delete cascade,
  "questionId" text,
  "fileObjectId" text not null,
  "filename" text not null,
  "contentType" text,
  "byteSize" integer not null default 0,
  "uploadedBy" text,
  "createdAt" timestamptz not null default now()
);
create index if not exists "InternalTicketFile_ticket" on public."InternalTicketFile" ("ticketId");
create index if not exists "InternalTicketFile_message" on public."InternalTicketFile" ("messageId");
create index if not exists "InternalTicketFile_unsent" on public."InternalTicketFile" ("createdAt") where "ticketId" is null;

-- What each person has read, whether somebody mentioned them, and whether they are writing right now.
create table if not exists public."InternalTicketRead" (
  "ticketId" text not null references public."InternalTicket"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "readAt" timestamptz,
  "mentioned" boolean not null default false,
  "writingUntil" timestamptz,
  "writingNote" boolean not null default false,
  primary key ("ticketId", "userId")
);
create index if not exists "InternalTicketRead_user" on public."InternalTicketRead" ("tenantId", "userId");

do $$
declare t text;
begin
  foreach t in array array['InternalTicketSettings', 'InternalTicketCategory', 'InternalTicketCategoryTarget', 'InternalTicketCategoryPerson', 'InternalTicketShare',
    'InternalTicket', 'InternalTicketFollower', 'InternalTicketMessage', 'InternalTicketFile', 'InternalTicketRead'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then execute format('grant select, insert, update, delete on public.%I to crm_app', t); end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then execute format('revoke all on public.%I from comm_service', t); end if;
  end loop;
end $$;
