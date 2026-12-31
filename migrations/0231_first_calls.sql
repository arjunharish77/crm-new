-- Faster first contact: who calls a new lead, and when (docs/crm/FIRST_CONTACT_PLAN.md; owner, 31 Dec 2026).
--
-- "FirstCallSetting": one row per workspace: after how long somebody counts as away, and whether an alert on a locked
-- phone may show the name. No row: the start values.
-- "FirstCallRule": what starts a first call, for whom, how, who is asked, the tries and what happens after hours.
-- "FirstCall": one student to be called. At most one open one per lead, whatever started it. "nextAt" is when the
-- worker has to look at it again, so a countdown survives a restart. It keeps the rule as it was when it began.
-- "FirstCallOffer": one person asked to take it, with the countdown and what they did.
-- "AgentAvailability"."lastSeenAt": when somebody last used the CRM. Empty, as on every row now: not looked at.
-- Four new tables, one new empty column and one small index on "TelephonyCallLog". An older image ignores all of it.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."AgentAvailability" add column if not exists "lastSeenAt" timestamptz;

create table if not exists public."FirstCallSetting" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "settings" jsonb not null default '{}'::jsonb,
  "version" integer not null default 1 check ("version" > 0),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

create table if not exists public."FirstCallRule" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "name" text not null check (length("name") between 1 and 120),
  "isActive" boolean not null default false,
  -- The first rule that fits counts.
  "position" integer not null default 0,
  "module" text not null check ("module" in ('LEAD', 'OPPORTUNITY')),
  "opportunityTypeId" text,
  "starts" text[] not null check (cardinality("starts") > 0 and "starts" <@ array['NEW', 'REPEAT', 'MISSED_CALL', 'TYPED_IN']),
  "conditions" jsonb not null default '[]'::jsonb,
  "settings" jsonb not null default '{}'::jsonb,
  "version" integer not null default 1 check ("version" > 0),
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  unique ("tenantId", id),
  check (("module" = 'OPPORTUNITY') = ("opportunityTypeId" is not null))
);
create index if not exists "FirstCallRule_tenant" on public."FirstCallRule" ("tenantId", "position");

create table if not exists public."FirstCall" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "ruleId" text references public."FirstCallRule"(id) on delete set null,
  "ruleName" text not null,
  "settings" jsonb not null,
  "leadId" text not null references public."Lead"(id) on delete cascade,
  "opportunityId" text references public."Opportunity"(id) on delete set null,
  -- Whose owner changes when a colleague takes the call.
  "ownerOf" text not null default 'LEAD' check ("ownerOf" in ('LEAD', 'OPPORTUNITY')),
  "start" text not null check ("start" in ('NEW', 'REPEAT', 'MISSED_CALL', 'TYPED_IN', 'BOOKED')),
  -- WAITING: for the next try or for working time. OFFERING: somebody is being asked, or nobody is free.
  -- RINGING: a phone rings by itself. BOT: the voice bot has it. CALLING: somebody took it. ENDED.
  "status" text not null check ("status" in ('WAITING', 'OFFERING', 'RINGING', 'BOT', 'CALLING', 'ENDED')),
  -- Null while a call is on, and when it has ended.
  "nextAt" timestamptz,
  -- The call that is being made now: 0 is the first, then the tries of the rule.
  "tryNo" integer not null default 0 check ("tryNo" >= 0),
  -- How many people were asked one by one in this try, and since when everybody is asked.
  "asked" integer not null default 0 check ("asked" >= 0),
  "allSince" timestamptz,
  "firstOwnerId" text,
  -- Who took it last. The next try goes to them first.
  "takenBy" text,
  "takenAt" timestamptz,
  "callLogId" text,
  -- The call whose end was already dealt with: the phone system often reports the same end twice.
  "heardLogId" text,
  -- When the try was planned that somebody's own call came before. It comes back if that call never began.
  "resumeAt" timestamptz,
  "voiceBotCallId" text,
  "botNotes" jsonb,
  -- The booking a booked call belongs to.
  "bookingId" text,
  -- Since when it could have been called: for the manager's alert and the report, without the hours it had to wait.
  "openSince" timestamptz not null default now(),
  -- The same for the try that is being made now.
  "trySince" timestamptz not null default now(),
  -- When this try was planned for. Nobody took it for a week after that: it ends.
  "plannedAt" timestamptz not null default now(),
  "managerToldAt" timestamptz,
  "awayToldAt" timestamptz,
  "firstTakenAt" timestamptz,
  "reachedAt" timestamptz,
  "reachedBy" text,
  "calls" integer not null default 0 check ("calls" >= 0),
  "afterHoursMessageAt" timestamptz,
  "missedMessageAt" timestamptz,
  "endedAt" timestamptz,
  "endReason" text check ("endReason" in ('REACHED', 'REPLIED', 'BOOKED', 'NO_ANSWER', 'CANNOT_CALL', 'CLOSED', 'NOT_INTERESTED', 'BOT_DONE', 'NO_RESULT', 'STOPPED', 'TOO_OLD')),
  "endNote" text check ("endNote" is null or length("endNote") <= 300),
  "endedBy" text,
  "createdAt" timestamptz not null default now(),
  unique ("tenantId", id),
  check (("status" = 'ENDED') = ("endedAt" is not null)),
  check (("status" = 'ENDED') = ("endReason" is not null))
);
create unique index if not exists "FirstCall_open" on public."FirstCall" ("tenantId", "leadId") where "endedAt" is null;
create index if not exists "FirstCall_due" on public."FirstCall" ("nextAt") where "nextAt" is not null;
create index if not exists "FirstCall_tenant" on public."FirstCall" ("tenantId", "createdAt" desc);
create index if not exists "FirstCall_lead" on public."FirstCall" ("leadId", "createdAt" desc);
create index if not exists "FirstCall_opportunity" on public."FirstCall" ("opportunityId") where "opportunityId" is not null;
create index if not exists "FirstCall_rule" on public."FirstCall" ("ruleId") where "ruleId" is not null;
create index if not exists "FirstCall_call" on public."FirstCall" ("callLogId") where "callLogId" is not null;
create index if not exists "FirstCall_bot_call" on public."FirstCall" ("voiceBotCallId") where "voiceBotCallId" is not null;
create index if not exists "FirstCall_booking" on public."FirstCall" ("bookingId") where "bookingId" is not null;
-- Who is on a call right now is asked every few seconds.
-- migration-lint: allow index-on-existing-table: only calls without an end time are in it, and reading the table once takes well under a second (a few thousand calls a workspace).
create index if not exists "TelephonyCallLog_agent_open" on public."TelephonyCallLog" ("tenantId", "agentId") where "endedAt" is null;

create table if not exists public."FirstCallOffer" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "firstCallId" text not null references public."FirstCall"(id) on delete cascade,
  -- The lead of that call: the recycle bin copies what hangs on the lead itself.
  "leadId" text not null references public."Lead"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "tryNo" integer not null default 0,
  -- TURN: one by one. ALL: everybody at once. RING: their phone rang by itself. GIVEN: a manager gave it to them.
  "kind" text not null check ("kind" in ('TURN', 'ALL', 'RING', 'GIVEN')),
  "status" text not null default 'OPEN' check ("status" in ('OPEN', 'TAKEN', 'DECLINED', 'MISSED', 'GONE')),
  "offeredAt" timestamptz not null default now(),
  -- Empty: until somebody takes it.
  "expiresAt" timestamptz,
  "seenAt" timestamptz,
  "answeredAt" timestamptz,
  "callLogId" text,
  "givenBy" text
);
create index if not exists "FirstCallOffer_call" on public."FirstCallOffer" ("firstCallId", "offeredAt");
create unique index if not exists "FirstCallOffer_open" on public."FirstCallOffer" ("firstCallId", "userId") where "status" = 'OPEN';
create index if not exists "FirstCallOffer_user_open" on public."FirstCallOffer" ("tenantId", "userId") where "status" = 'OPEN';
create index if not exists "FirstCallOffer_lead" on public."FirstCallOffer" ("leadId");
create index if not exists "FirstCallOffer_tenant" on public."FirstCallOffer" ("tenantId", "offeredAt" desc);
create index if not exists "FirstCallOffer_user" on public."FirstCallOffer" ("userId", "offeredAt" desc);

do $$
declare t text;
begin
  foreach t in array array['FirstCallSetting', 'FirstCallRule', 'FirstCall', 'FirstCallOffer']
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
