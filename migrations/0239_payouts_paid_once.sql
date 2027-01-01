-- Every commission entry is paid once, in one payout (audit of January 2027, release C: INT-01, INT-02, INT-04).
--
-- "PayoutEntry": which payout an entry of the commission ledger belongs to. The ledger itself never changes (its trigger
--   refuses it), so this is a table of its own, and its key is the entry: a second payout can't hold the same one. What
--   isn't here yet waits for the next payout, however old it is.
-- Payouts that are past DRAFT get the entries they were made from: those of their cycle's days that existed when they were
--   approved. A draft gets its entries the next time it is computed.
-- "PayoutCycle": two cycles of a workspace can't share a day. A trigger instead of an exclusion constraint, which would need
--   an extension the production database doesn't have. It looks at new and changed rows only: count the old ones before this
--   runs (docs/ops/OPERATIONS.md).
-- Money gets two decimals.
--
-- An older image works on it, but it doesn't write "PayoutEntry": don't approve payouts while one runs after a rollback.
--
-- Row security as in 0221. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- The strongest lock first, so that nothing that reads one of these and writes another gets in between.
lock table public."CommissionLedger", public."PayoutCycle", public."Payout", public."PartnerInvoice", public."PartnerPayoutSettings" in access exclusive mode;

do $$
declare c record;
begin
  -- Only where it isn't done yet: a change of type writes the whole table again.
  for c in
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and data_type = 'numeric' and numeric_scale is null
      and (table_name, column_name) in (
        ('CommissionLedger', 'baseAmount'), ('CommissionLedger', 'commissionAmount'),
        ('Payout', 'totalCommissionAmount'),
        ('PartnerInvoice', 'taxableValue'), ('PartnerInvoice', 'cgstAmount'), ('PartnerInvoice', 'sgstAmount'),
        ('PartnerInvoice', 'igstAmount'), ('PartnerInvoice', 'totalAmount'),
        ('PartnerPayoutSettings', 'minimumPayoutAmount'), ('PartnerPayoutSettings', 'autoApproveBelowAmount'))
  loop
    -- migration-lint: allow table-rewrite: five small tables (partners, their commission and payouts), counted on production before this runs.
    execute format('alter table public.%I alter column %I type numeric(16,2)', c.table_name, c.column_name);
  end loop;
end $$;

create table if not exists public."PayoutEntry" (
  "ledgerEntryId" text primary key references public."CommissionLedger"(id) on delete cascade,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "payoutId" text not null references public."Payout"(id) on delete cascade,
  "createdAt" timestamptz not null default now()
);
create index if not exists "PayoutEntry_payout" on public."PayoutEntry" ("payoutId");
create index if not exists "PayoutEntry_tenant" on public."PayoutEntry" ("tenantId");

do $$
begin
  alter table public."PayoutEntry" enable row level security;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'PayoutEntry' and policyname = 'tenant_scope') then
    create policy tenant_scope on public."PayoutEntry"
      using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
      with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  end if;
  revoke all on public."PayoutEntry" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."PayoutEntry" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."PayoutEntry" from comm_service;
  end if;
end $$;

-- The partner of a payout is a person, or the first login of an organisation whose members' entries are paid together. Where
-- two old payouts claim one entry, the one approved first keeps it.
insert into public."PayoutEntry" ("ledgerEntryId", "tenantId", "payoutId")
select distinct on (l.id) l.id, l."tenantId", p.id
  from public."Payout" p
  join public."PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
  join public."CommissionLedger" l
    on l."tenantId" = p."tenantId" and l."createdAt" >= c."startDate" and l."createdAt" < c."endDate"
   and l."createdAt" <= coalesce(p."approvedAt", c."endDate")
   and (l."partnerId" = p."partnerId" or (p."partnerOrganizationId" is not null and exists (
         select 1 from public."PartnerProfile" m
          where m."tenantId" = p."tenantId" and m."partnerOrganizationId" = p."partnerOrganizationId" and m."userId" = l."partnerId")))
 where p.status <> 'DRAFT'
 order by l.id, p."approvedAt" nulls last, p."createdAt", p.id
on conflict ("ledgerEntryId") do nothing;

alter table public."PayoutCycle" drop constraint if exists "PayoutCycle_days_check";
alter table public."PayoutCycle" add constraint "PayoutCycle_days_check" check ("endDate" > "startDate") not valid;

create or replace function public.payout_cycle_no_overlap() returns trigger language plpgsql as $$
begin
  -- One at a time per workspace: of two inserts at the same moment the second has to see the first.
  perform pg_advisory_xact_lock(hashtextextended('payout-cycle:' || new."tenantId", 0));
  if exists (
    select 1 from public."PayoutCycle" o
     where o."tenantId" = new."tenantId" and o.id <> new.id and o."startDate" < new."endDate" and new."startDate" < o."endDate"
  ) then
    raise exception 'PAYOUT_CYCLE_OVERLAP' using errcode = '23P01';
  end if;
  return new;
end $$;
drop trigger if exists payout_cycle_no_overlap on public."PayoutCycle";
create trigger payout_cycle_no_overlap before insert or update of "startDate", "endDate", "tenantId" on public."PayoutCycle"
  for each row execute function public.payout_cycle_no_overlap();
