-- One default in every list that has one (audit of January 2027, release C: INT-13).
--
-- The CRM cleared the old default and set the new one in two steps, so two people choosing at the same moment could leave
-- two. Where that happened, the one the CRM uses today stays:
--   case statuses, priorities and queues: the row the CRM's own look-up finds (the same query, hence the loop);
--   response-time policies: the oldest; dashboard tabs: the first tab on screen; senders: the one saved last;
--   assignment rules: the one tried first. The others were only tried when that one found nobody. They are paused, which
--   is what the list of rules asks for: without "default" such a rule has no conditions and would take every record.
-- Then a unique index per list. Archived assignment rules and the senders of a workspace's own domain (kind) don't count.
-- "CommunicationConsentPurpose"."isDefault" means "came with the CRM", and nothing uses "LayoutDefinition": left alone.
--
-- An older image works on it: it clears before it sets, and two at the same moment get an error instead of two defaults.
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Small settings tables. Reading goes on.
lock table public."AssignmentRule", public."CasePriority", public."CaseQueue", public."CaseSlaPolicy", public."CaseStatus",
  public."DashboardTab", public."SenderIdentity" in share row exclusive mode;

do $$
declare
  list text;
  workspace text;
  kept text;
  changed integer;
begin
  foreach list in array array['CaseStatus', 'CasePriority', 'CaseQueue'] loop
    for workspace in execute format('select "tenantId" from public.%I where "isDefault" group by 1 having count(*) > 1', list) loop
      execute format('select id from public.%I where "tenantId" = $1 and "isDefault" = true limit 1', list) into kept using workspace;
      execute format('update public.%I set "isDefault" = false, "updatedAt" = now() where "tenantId" = $1 and "isDefault" and id <> $2', list) using workspace, kept;
      get diagnostics changed = row_count;
      raise notice 'one default: %, % row(s) are no longer the default', list, changed;
    end loop;
  end loop;
end $$;

update public."CaseSlaPolicy" t set "isDefault" = false, "updatedAt" = now()
from (select id, row_number() over (partition by "tenantId" order by "createdAt", id) as place from public."CaseSlaPolicy" where "isDefault") r
where r.id = t.id and r.place > 1;

update public."DashboardTab" t set "isDefault" = false, "updatedAt" = now()
from (select id, row_number() over (partition by "tenantId", "userId" order by "order", "createdAt", id) as place from public."DashboardTab" where "isDefault") r
where r.id = t.id and r.place > 1;

update public."SenderIdentity" t set "isDefault" = false
from (select id, row_number() over (partition by "tenantId", channel order by "updatedAt" desc, id) as place from public."SenderIdentity" where "isDefault" and kind is null) r
where r.id = t.id and r.place > 1;

-- The order of ASSIGNMENT_RULE_ORDER_SQL, rules in use first.
update public."AssignmentRule" t set "isDefault" = false, "isActive" = false, "updatedAt" = now(),
  priority = (select coalesce(min(o.priority), 1) from public."AssignmentRule" o
    where o."tenantId" = t."tenantId" and o."entityType" = t."entityType" and not o."isDefault" and o."deletedAt" is null) - (r.place - 1)::integer
from (select id, row_number() over (partition by "tenantId", "entityType" order by "isActive" desc, priority desc, "createdAt", id) as place
  from public."AssignmentRule" where "isDefault" and "deletedAt" is null) r
where r.id = t.id and r.place > 1;

-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "CaseStatus_one_default" on public."CaseStatus" ("tenantId") where "isDefault";
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "CasePriority_one_default" on public."CasePriority" ("tenantId") where "isDefault";
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "CaseQueue_one_default" on public."CaseQueue" ("tenantId") where "isDefault";
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "CaseSlaPolicy_one_default" on public."CaseSlaPolicy" ("tenantId") where "isDefault";
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "DashboardTab_one_default" on public."DashboardTab" ("tenantId", "userId") where "isDefault";
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "SenderIdentity_one_default" on public."SenderIdentity" ("tenantId", channel) where "isDefault" and kind is null;
-- migration-lint: allow index-on-existing-table: a small settings table (a few rows per workspace), locked above anyway.
create unique index if not exists "AssignmentRule_one_default" on public."AssignmentRule" ("tenantId", "entityType") where "isDefault" and "deletedAt" is null;
