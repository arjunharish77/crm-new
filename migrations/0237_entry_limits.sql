-- What people without an account can set off (audit of January 2027, release B: ATK-03, ATK-05, ATK-06, INT-14; owner,
-- 1 Jan 2027).
--
-- "PublicEntrySettings": per workspace, how many messages and calls a day entries without a proven phone or email may set
--   off, and the countries besides its own that codes may be sent to by SMS and WhatsApp. No row: the defaults.
-- "PublicEntryCount": how many there were on a day (the workspace's day).
-- "HeldContact": a message or call above that number. It waits for a person, who releases or drops it.
-- "VisitorCode": the code with which a visitor of a form or of a portal's enquiry form proves an email address or a phone
--   number (keyed hashes only, as "BookingCode" of 0234).
-- "FormSubmission": how the address was proven, if it was.
-- "FormProgressEvent": one row per visit and step. Repeats are deleted first, the earliest stays: the drop-off report counts
--   visits, so its figures don't change.
--
-- An older image works on it: it ignores the new tables, and its insert of a repeated form step fails, which it ignores.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

create table if not exists public."PublicEntrySettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "messagesPerDay" integer not null default 500 check ("messagesPerDay" between 0 and 100000),
  "callsPerDay" integer not null default 200 check ("callsPerDay" between 0 and 100000),
  -- Two capital letters each, as the workspace's own phone country.
  "codeCountries" text[] not null default '{}' check (cardinality("codeCountries") <= 250),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

create table if not exists public."PublicEntryCount" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "day" date not null,
  "kind" text not null check ("kind" in ('MESSAGE', 'CALL')),
  "used" integer not null default 0,
  -- When the admins were told that the day's number is reached: once a day.
  "toldAt" timestamptz,
  primary key ("tenantId", "day", "kind")
);

create table if not exists public."HeldContact" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('MESSAGE', 'CALL')),
  -- What waits: a step of an automation (its queue row), the first call to a new lead, or a voice bot's enquiry call.
  "what" text not null check ("what" in ('STEP', 'FIRST_CALL', 'BOT_CALL')),
  "queueId" text,
  "source" text not null check ("source" in ('FORM', 'PORTAL')),
  "sourceId" text,
  "leadId" text references public."Lead"(id) on delete cascade,
  "opportunityId" text references public."Opportunity"(id) on delete cascade,
  "payload" jsonb not null default '{}'::jsonb check (jsonb_typeof("payload") = 'object'),
  "state" text not null default 'WAITING' check ("state" in ('WAITING', 'RELEASED', 'DROPPED', 'EXPIRED', 'FAILED')),
  "createdAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  "decidedAt" timestamptz,
  "decidedBy" text,
  "note" text check ("note" is null or length("note") <= 500)
);
create index if not exists "HeldContact_list" on public."HeldContact" ("tenantId", "state", "createdAt" desc, id);
create index if not exists "HeldContact_lead" on public."HeldContact" ("leadId") where "leadId" is not null;
create index if not exists "HeldContact_opportunity" on public."HeldContact" ("opportunityId") where "opportunityId" is not null;
create index if not exists "HeldContact_expires" on public."HeldContact" ("expiresAt") where "state" = 'WAITING';
-- One step waits once.
create unique index if not exists "HeldContact_queue" on public."HeldContact" ("queueId") where "queueId" is not null;

create table if not exists public."VisitorCode" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "scope" text not null check ("scope" in ('FORM', 'PORTAL')),
  -- The form or the portal.
  "scopeId" text not null check (length("scopeId") <= 64),
  "channel" text not null check ("channel" in ('EMAIL', 'SMS', 'WHATSAPP')),
  "destination" text not null check (length("destination") <= 254),
  "codeHash" text not null,
  "challengeHash" text not null unique,
  "attempts" integer not null default 0,
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  "createdAt" timestamptz not null default now()
);
create index if not exists "VisitorCode_tenant" on public."VisitorCode" ("tenantId", "destination");
create index if not exists "VisitorCode_expires" on public."VisitorCode" ("expiresAt");

do $$
declare t text;
begin
  foreach t in array array['PublicEntrySettings', 'PublicEntryCount', 'HeldContact', 'VisitorCode']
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

alter table public."FormSubmission" add column if not exists "provenBy" text;
alter table public."FormSubmission" drop constraint if exists "FormSubmission_provenBy_check";
alter table public."FormSubmission" add constraint "FormSubmission_provenBy_check" check ("provenBy" in ('EMAIL', 'SMS', 'WHATSAPP')) not valid;

-- No beacon may write between the clean-up and the index.
lock table public."FormProgressEvent" in share row exclusive mode;
delete from public."FormProgressEvent" e using (
  select id, row_number() over (partition by "formId", "sessionId", "tabId" order by "createdAt", id) as n from public."FormProgressEvent"
) r where r.id = e.id and r.n > 1;
-- migration-lint: allow index-on-existing-table: a small table (one row per visit and step, counted on production before this runs), and its only writer may lose a row.
create unique index if not exists "FormProgressEvent_visit_step" on public."FormProgressEvent" ("formId", "sessionId", "tabId");
-- The new one begins with the same two columns.
drop index if exists public."FormProgressEvent_session_idx";
-- migration-lint: allow index-on-existing-table: a small table (one row per visit and step, counted on production before this runs), and its only writer may lose a row.
create index if not exists "FormProgressEvent_createdAt" on public."FormProgressEvent" ("createdAt");
