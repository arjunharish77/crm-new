-- Columns say what they hold (audit of January 2027, release C: DB-19).
--
-- Time columns without a zone: the eight left of the CRM's own (the servers write UTC, so that is how they are read).
-- "TenantFeature"."monthlyFee" is money. "InternalTicketShare"."credit" isn't: it counts turns, and stays as it is.
-- The two roll-up tables get their primary key from the unique index they have.
-- Status columns whose values all come from the CRM's code take nothing else. Not "Lead" (every workspace has its own
--   statuses) and not "TelephonyCallLog" (a phone company's word is kept rather than the call lost).
-- Links to people, leads and activities that are gone: a call's agent, a WhatsApp chat's lead and a WhatsApp message's
--   activity are emptied when the other record goes, and where it went already. New notifications need a person; old
--   ones of people who are gone stay and nobody sees them. The call log's lead, opportunity and activity are uuid columns
--   and the others text, which a foreign key can't join: the nightly check looks at them (workspace-links.ts).
--
-- Count before this runs (docs/ops/OPERATIONS.md): statuses outside the lists, and links to records that are gone.
-- An older image works on it. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '300s';

do $$
declare
  c record;
  strange bigint;
begin
  for c in
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and data_type = 'timestamp without time zone'
      and table_name in ('CommunicationConsent', 'CommunicationSuppression', 'PartnerInvoice', 'PayoutDispute', 'RequestIdempotencyKey')
  loop
    -- migration-lint: allow table-rewrite: five small tables, counted on production before this runs; each only once.
    execute format('alter table public.%I alter column %I type timestamptz using %I at time zone ''UTC''', c.table_name, c.column_name, c.column_name);
  end loop;

  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'TenantFeature' and column_name = 'monthlyFee' and data_type = 'double precision') then
    -- migration-lint: allow table-rewrite: one row per workspace.
    alter table public."TenantFeature" alter column "monthlyFee" type numeric(12, 2);
  end if;

  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationRollupHourly"'::regclass and contype = 'p') then
    alter table public."CommunicationRollupHourly" add constraint "CommunicationRollupHourly_key" primary key using index "CommunicationRollupHourly_key";
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public."CommunicationRollupDaily"'::regclass and contype = 'p') then
    alter table public."CommunicationRollupDaily" add constraint "CommunicationRollupDaily_key" primary key using index "CommunicationRollupDaily_key";
  end if;

  for c in
    select * from (values
      ('AutomationExecution', array['QUEUED', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED']),
      ('AutomationQueue', array['PENDING', 'HELD', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED']),
      ('CommunicationRoutingRuleVersion', array['ACTIVE', 'DISABLED', 'ARCHIVED']),
      ('DomainEventOutbox', array['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED']),
      ('FormSubmission', array['PROCESSED', 'SPAM', 'DUPLICATE', 'ERROR']),
      ('ImportJob', array['PENDING_APPROVAL', 'QUEUED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'REJECTED', 'CANCELLED']),
      ('PartnerProfile', array['ACTIVE', 'SUSPENDED']),
      ('Tenant', array['ACTIVE', 'SUSPENDED']),
      ('User', array['ACTIVE', 'INACTIVE']),
      ('WebhookOutbox', array['PENDING', 'SENDING', 'DELIVERED', 'FAILED', 'CANCELLED'])
    ) as list(name, allowed)
  loop
    if not exists (select 1 from pg_constraint where conrelid = format('public.%I', c.name)::regclass and conname = c.name || '_status_check') then
      execute format('alter table public.%I add constraint %I check (status = any (%L::text[])) not valid', c.name, c.name || '_status_check', c.allowed);
    end if;
    execute format('select count(*) from public.%I where status <> all ($1)', c.name) into strange using c.allowed;
    if strange = 0 then
      execute format('alter table public.%I validate constraint %I', c.name, c.name || '_status_check');
    else
      raise warning '%: % row(s) have a status that is not in the list; they stay as they are', c.name, strange;
    end if;
  end loop;
end $$;

-- migration-lint: allow index-on-existing-table: counted on production before this runs; the site is in maintenance meanwhile.
create index if not exists "WhatsAppConversation_lead" on public."WhatsAppConversation" ("leadId") where "leadId" is not null;
-- migration-lint: allow index-on-existing-table: counted on production before this runs; the site is in maintenance meanwhile.
create index if not exists "WhatsAppMessage_activity" on public."WhatsAppMessage" ("activityId") where "activityId" is not null;

update public."TelephonyCallLog" t set "agentId" = null where "agentId" is not null and not exists (select 1 from public."User" u where u.id = t."agentId");
update public."WhatsAppConversation" t set "leadId" = null where "leadId" is not null and not exists (select 1 from public."Lead" l where l.id = t."leadId");
update public."WhatsAppMessage" t set "activityId" = null where "activityId" is not null and not exists (select 1 from public."Activity" a where a.id = t."activityId");

do $$
declare c record;
begin
  for c in
    select * from (values
      ('TelephonyCallLog', 'agentId', 'User', 'set null'),
      ('WhatsAppConversation', 'leadId', 'Lead', 'set null'),
      ('WhatsAppMessage', 'activityId', 'Activity', 'set null'),
      ('Notification', 'userId', 'User', 'cascade')
    ) as link(name, col, target, gone)
  loop
    if not exists (select 1 from pg_constraint where conrelid = format('public.%I', c.name)::regclass and conname = c.name || '_' || c.col || '_fkey') then
      execute format('alter table public.%I add constraint %I foreign key (%I) references public.%I (id) on delete %s not valid', c.name, c.name || '_' || c.col || '_fkey', c.col, c.target, c.gone);
    end if;
    if c.name <> 'Notification' then
      execute format('alter table public.%I validate constraint %I', c.name, c.name || '_' || c.col || '_fkey');
    end if;
  end loop;
end $$;
