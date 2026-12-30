-- SMS connectors: MSG91, Plivo and Twilio beside the generic web API (docs/crm/PORTALS_PLAN.md; owner, 30 Dec 2026).
--
-- One check on "CommunicationProviderConfig" gets three more provider types, allowed on the SMS channel only.
-- No column, table or row is changed. The DLT ids live in the provider's config and the template's metadata.
-- An older image keeps working while no workspace has saved one of the new types; it can't send with one.
--
-- Idempotent: the check is dropped and added again. One transaction (the runner's). The table holds a few rows
-- per workspace, so checking them again is instant.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."CommunicationProviderConfig" drop constraint if exists "CommunicationProviderConfig_providerType_check";
alter table public."CommunicationProviderConfig" add constraint "CommunicationProviderConfig_providerType_check"
  check ("providerType" in ('SMTP', 'GENERIC_HTTP') or ("providerType" in ('MSG91', 'PLIVO', 'TWILIO') and channel = 'SMS'));
