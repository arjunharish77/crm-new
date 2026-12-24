-- How a metric was worked out before each change (owner decision, 23 Dec 2026: "do all three now").
-- Reports > Metrics > "What changed" reads this list instead of searching the audit log; the audit log
-- still records every change.
--
--   "MetricVersion"  one row per change of a metric's calculation. "calculation" is what it was before
--                    the change (records, sum/count, field, filters, group). It goes with its metric.
--
--   "ReportSchedule"."fileApproval"  the standing approval of a scheduled file with sensitive columns
--                    (owner decision, 24 Dec 2026: "B", approve the schedule once), and the file an
--                    admin is being asked about. Written by report-schedule-approvals.ts only.
--
-- One new table and one new empty column, so an older image keeps working and a rollback leaves both
-- unused. Nothing to bring over: no released version recorded either. The other two report extras of the same decision
-- need no table: starred reports are in "User".preferences and the dashboards' starting filter in
-- "TenantConfig"."featureFlags".
--
-- Row security: the `tenant_scope` policy, enabled but not forced (as 0173 and 0209). Grants: crm_app
-- when it exists; nothing to comm_service or PUBLIC. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."MetricVersion" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "metricId" text not null references public."Metric"(id) on delete cascade,
  calculation jsonb not null check (jsonb_typeof(calculation) = 'object'),
  "changedBy" text references public."User"(id) on delete set null,
  "changedAt" timestamptz not null default now()
);
create index if not exists "MetricVersion_metric" on public."MetricVersion" ("metricId", "changedAt" desc);
create index if not exists "MetricVersion_tenant" on public."MetricVersion" ("tenantId");

alter table public."ReportSchedule" add column if not exists "fileApproval" jsonb;

alter table public."MetricVersion" enable row level security;
drop policy if exists tenant_scope on public."MetricVersion";
create policy tenant_scope on public."MetricVersion"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
revoke all on public."MetricVersion" from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."MetricVersion" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."MetricVersion" from comm_service;
  end if;
end $$;
