-- A03 CRM-only platform-alert consumer. Existing table/RLS/uniqueness are retained; no grant
-- or privileged function change. Purpose-specific partial indexes avoid scanning unrelated
-- domain events and support least-recently-attempted tenant scheduling.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create index if not exists "DomainEventOutbox_platform_alert_due_idx"
  on "DomainEventOutbox" ("tenantId", "createdAt", id)
  where "eventType" = 'crm.platform_admin_notification.requested' and "eventVersion" = 1
    and status in ('PENDING', 'PROCESSING');
create index if not exists "DomainEventOutbox_platform_alert_fairness_idx"
  on "DomainEventOutbox" ("tenantId", "updatedAt" desc)
  where "eventType" = 'crm.platform_admin_notification.requested' and "eventVersion" = 1
    and "retryCount" > 0;
