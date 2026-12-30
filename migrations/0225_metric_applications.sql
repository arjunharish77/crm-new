-- Metrics of applications (docs/crm/PORTALS_2_PLAN.md, decision 11; owner, 30 Dec 2026).
--
-- "Metric".root says which records a metric counts; it gets 'application'. No existing row is changed. An older image
-- says that such a metric's figure couldn't be worked out, and works out every other one as before.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."Metric" drop constraint if exists "Metric_root_check";
alter table public."Metric" add constraint "Metric_root_check" check (root in ('lead', 'opportunity', 'activity', 'application'));
