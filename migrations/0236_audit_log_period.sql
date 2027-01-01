-- How long a workspace's audit log is kept once it has a retention policy: 400 days by default, never under 365
-- (audit of January 2027, ENT-05; owner, 1 Jan 2027).
--
-- Until now the first retention rule saved for a workspace, whatever it was about, also began to delete its audit
-- entries after 90 days. A period under 365 days is raised to 400; one of 365 days or more stays. Empty means the
-- clean-up is off (0123) and stays empty. A workspace without a policy still keeps its audit log with no end date.
-- Entries already deleted don't come back. The two other starting periods (deleted custom fields 30 days, logs of
-- uninstalled apps 90 days) don't change.
--
-- At most one short row per workspace, so the lock lasts a moment. An older image works the same on it; only saving
-- an audit log period under 365 days fails there.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."DataRetentionPolicy" alter column "auditLogRetentionDays" set default 400;

update public."DataRetentionPolicy" set "auditLogRetentionDays" = 400 where "auditLogRetentionDays" < 365;

alter table public."DataRetentionPolicy" drop constraint if exists "DataRetentionPolicy_audit_log_days_check";
alter table public."DataRetentionPolicy" add constraint "DataRetentionPolicy_audit_log_days_check"
  check ("auditLogRetentionDays" is null or "auditLogRetentionDays" >= 365);
