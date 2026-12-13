-- A delayed step is claimed by one worker at a time. The claim sets status RUNNING and
-- "leaseExpiresAt"; a claim whose lease runs out (the process died mid-run) is picked up again
-- and counts as an attempt.
alter table "AutomationQueue" add column if not exists "leaseExpiresAt" timestamptz;

create index if not exists "AutomationQueue_pending_due_idx" on "AutomationQueue" ("runAt") where status = 'PENDING';
create index if not exists "AutomationQueue_running_lease_idx" on "AutomationQueue" ("leaseExpiresAt") where status = 'RUNNING';

-- Before this, RUNNING was only ever set and cleared inside one transaction, so no committed row
-- should be RUNNING. Any that is (manual edits) becomes reclaimable now.
update "AutomationQueue" set "leaseExpiresAt" = now() where status = 'RUNNING' and "leaseExpiresAt" is null;
