-- Portals: the order of paying, steps that wait, and "Send in when paid"
-- (docs/crm/PORTALS_2_PLAN.md; owner, 30 Dec 2026).
--
-- "PortalFee"."dueWhen" gets BEFORE_START: the form opens once the fee is paid. Such a fee is always needed to send in.
-- "PortalCharge"."opensForm" keeps that for the fee as it was asked for, so that changing the fee later changes nothing.
-- "PortalSubmission"."status" gets WAITING_PAYMENT: complete, locked, and sent in by itself once the needed fees are in.
-- "waiting" holds what it was before that and who asked; "backNote" says why it came back to be changed.
-- No existing row is changed: every fee and submission means what it meant. An older image ignores the new columns.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."PortalFee" drop constraint if exists "PortalFee_dueWhen_check";
alter table public."PortalFee" add constraint "PortalFee_dueWhen_check" check ("dueWhen" in ('BEFORE_START', 'BEFORE_SUBMIT', 'AFTER_SUBMIT', 'AT_STAGE'));
-- "PortalFee_check1" is the name Postgres gave this rule in 0222.
alter table public."PortalFee" drop constraint if exists "PortalFee_check1";
alter table public."PortalFee" drop constraint if exists "PortalFee_needed_check";
alter table public."PortalFee" add constraint "PortalFee_needed_check" check (case "dueWhen" when 'BEFORE_START' then "neededToSubmit" when 'BEFORE_SUBMIT' then true else not "neededToSubmit" end);

alter table public."PortalCharge" add column if not exists "opensForm" boolean not null default false;

alter table public."PortalSubmission" drop constraint if exists "PortalSubmission_status_check";
alter table public."PortalSubmission" add constraint "PortalSubmission_status_check" check ("status" in ('IN_PROGRESS', 'WAITING_CONFIRM', 'WAITING_PAYMENT', 'SUBMITTED', 'REOPENED', 'WITHDRAWN', 'CLOSED'));
-- { "from": the status before, "openSections": […], "reopenNote", "by": account id, "at": the moment }
alter table public."PortalSubmission" add column if not exists "waiting" jsonb;
alter table public."PortalSubmission" add column if not exists "backNote" text;
-- migration-lint: allow index-on-existing-table: the table comes with 0221 of the same release, so it is empty on production and small elsewhere
create index if not exists "PortalSubmission_waiting" on public."PortalSubmission" ("tenantId", id) where "status" = 'WAITING_PAYMENT';
