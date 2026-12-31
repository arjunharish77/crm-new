-- Booking pages: a student books a phone call or an online meeting (docs/crm/FIRST_CONTACT_PLAN.md, decisions 7 to 9;
-- owner, 31 Dec 2026).
--
-- "BookingHost": what booking needs to know of a person: their meeting link and the days they are off.
-- "BookingPage": a link of one person or one team, with its times, words and what follows a booking.
-- "Booking": one booked time. "BookingCode": the code a visitor proves an email or phone with (keyed hashes only).
-- "BookingLink": a link sent to a lead the CRM knows, so that they needn't prove who they are (hash only).
-- Five new tables, no existing one is changed. An older image ignores them.
--
-- Two people can't get the same time: a booking is written under one lock per workspace that looks for an overlap in the
-- same transaction; the unique index holds the exact time besides.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."BookingHost" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "meetingUrl" text check ("meetingUrl" is null or length("meetingUrl") <= 1000),
  -- [{ "from": "2027-01-14", "until": "2027-01-15", "note": "" }], days in the workspace's time zone.
  "daysOff" jsonb not null default '[]'::jsonb,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "userId")
);
create index if not exists "BookingHost_user" on public."BookingHost" ("userId");

create table if not exists public."BookingPage" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "kind" text not null check ("kind" in ('PERSON', 'TEAM')),
  "userId" text references public."User"(id) on delete cascade,
  "teamId" uuid references public."Team"(id) on delete cascade,
  "name" text not null check (length("name") between 1 and 120),
  -- The last part of its address. One in the whole installation.
  "slug" text not null check ("slug" ~ '^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$'),
  "isActive" boolean not null default false,
  "settings" jsonb not null default '{}'::jsonb,
  "version" integer not null default 1 check ("version" > 0),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  check (("kind" = 'PERSON') = ("userId" is not null)),
  check (("kind" = 'TEAM') = ("teamId" is not null))
);
create unique index if not exists "BookingPage_slug" on public."BookingPage" ("slug");
create unique index if not exists "BookingPage_person" on public."BookingPage" ("tenantId", "userId") where "userId" is not null;
create index if not exists "BookingPage_team" on public."BookingPage" ("tenantId", "teamId") where "teamId" is not null;

create table if not exists public."Booking" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "pageId" text references public."BookingPage"(id) on delete set null,
  "userId" text not null references public."User"(id) on delete cascade,
  "leadId" text references public."Lead"(id) on delete cascade,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  "kind" text not null check ("kind" in ('PHONE', 'MEETING')),
  "startsAt" timestamptz not null,
  "endsAt" timestamptz not null,
  "meetingUrl" text check ("meetingUrl" is null or length("meetingUrl") <= 1000),
  "status" text not null default 'BOOKED' check ("status" in ('BOOKED', 'CANCELLED', 'DONE', 'MISSED')),
  -- As the visitor typed and proved it; the lead can change later.
  "name" text not null check (length("name") between 1 and 200),
  "email" text check ("email" is null or length("email") <= 254),
  "phone" text check ("phone" is null or length("phone") <= 40),
  "timeZone" text not null default 'Asia/Kolkata' check (length("timeZone") <= 64),
  "note" text check ("note" is null or length("note") <= 1000),
  -- For the link to move or cancel it: a hash, never the link.
  "tokenHash" text not null unique,
  "changes" integer not null default 0 check ("changes" >= 0),
  "bookedBy" text not null check ("bookedBy" in ('VISITOR', 'STAFF')),
  "endedBy" text check ("endedBy" in ('VISITOR', 'STAFF', 'SYSTEM')),
  "endedAt" timestamptz,
  -- Counts up with every new time, so that news about one time is sent once.
  "round" integer not null default 1 check ("round" > 0),
  "remindedAt" timestamptz,
  "offeredAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  check ("endsAt" > "startsAt")
);
create unique index if not exists "Booking_time" on public."Booking" ("tenantId", "userId", "startsAt") where "status" = 'BOOKED';
create index if not exists "Booking_user" on public."Booking" ("userId", "startsAt");
create index if not exists "Booking_tenant" on public."Booking" ("tenantId", "startsAt");
create index if not exists "Booking_lead" on public."Booking" ("leadId", "startsAt") where "leadId" is not null;
create index if not exists "Booking_opportunity" on public."Booking" ("opportunityId") where "opportunityId" is not null;
create index if not exists "Booking_page" on public."Booking" ("pageId", "startsAt") where "pageId" is not null;
create index if not exists "Booking_open" on public."Booking" ("startsAt") where "status" = 'BOOKED';

create table if not exists public."BookingCode" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "pageId" text not null references public."BookingPage"(id) on delete cascade,
  "channel" text not null check ("channel" in ('EMAIL', 'SMS', 'WHATSAPP')),
  "destination" text not null check (length("destination") <= 254),
  "codeHash" text not null,
  "challengeHash" text not null unique,
  "attempts" integer not null default 0,
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  "createdAt" timestamptz not null default now()
);
create index if not exists "BookingCode_page" on public."BookingCode" ("pageId");
create index if not exists "BookingCode_tenant" on public."BookingCode" ("tenantId");
create index if not exists "BookingCode_expires" on public."BookingCode" ("expiresAt");

create table if not exists public."BookingLink" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "pageId" text not null references public."BookingPage"(id) on delete cascade,
  "leadId" text not null references public."Lead"(id) on delete cascade,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  "tokenHash" text not null unique,
  "sentBy" text,
  "createdAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz
);
create index if not exists "BookingLink_lead" on public."BookingLink" ("leadId");
create index if not exists "BookingLink_page" on public."BookingLink" ("pageId");
create index if not exists "BookingLink_tenant" on public."BookingLink" ("tenantId");
create index if not exists "BookingLink_opportunity" on public."BookingLink" ("opportunityId") where "opportunityId" is not null;
create index if not exists "BookingLink_expires" on public."BookingLink" ("expiresAt");

do $$
declare t text;
begin
  foreach t in array array['BookingHost', 'BookingPage', 'Booking', 'BookingCode', 'BookingLink']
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
