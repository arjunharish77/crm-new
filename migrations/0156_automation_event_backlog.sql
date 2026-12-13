-- Automation events above a workspace's per-minute limit are queued here instead of being
-- skipped. The worker job automation.processEventBacklog runs them shortly after: in the order
-- they happened (seq) within a workspace, taking turns between workspaces, from the same
-- per-minute budget as live events. One row per event; "executions" lists the QUEUED run-history
-- row (AutomationExecution id) made for each automation the event matched when it happened.
create table if not exists "AutomationEventBacklog" (
  id text primary key,
  seq bigserial not null,
  "tenantId" text not null references "Tenant"(id) on delete cascade,
  actor jsonb not null,
  "eventType" text not null,
  "entityType" text not null,
  "entityId" text not null,
  record jsonb not null,
  executions jsonb not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'PROCESSING', 'DONE')),
  attempts integer not null default 0,
  "leaseExpiresAt" timestamptz,
  "lastError" text,
  "createdAt" timestamptz not null default now(),
  "processedAt" timestamptz
);

create index if not exists "AutomationEventBacklog_waiting_idx"
  on "AutomationEventBacklog" ("tenantId", seq) where status in ('PENDING', 'PROCESSING');
create index if not exists "AutomationEventBacklog_done_idx"
  on "AutomationEventBacklog" ("processedAt") where status = 'DONE';

alter table "AutomationEventBacklog" enable row level security;
drop policy if exists "tenant_isolation_automation_event_backlog" on "AutomationEventBacklog";
create policy "tenant_isolation_automation_event_backlog" on "AutomationEventBacklog"
  for all using ("tenantId" = current_setting('app.tenant_id', true))
  with check ("tenantId" = current_setting('app.tenant_id', true));
