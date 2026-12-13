-- Provider delivery webhooks are authenticated per connector, not with one server-wide secret.
-- Each CommunicationProviderConfig gets its own random token (64 hex chars, from two
-- gen_random_uuid() values -- built in since Postgres 13, no extension needed); the webhook URL is
-- /api/communications/webhooks/provider/<configId>/<token>. Existing connectors get a token now;
-- their admins copy the new URL from Settings > Integrations.
alter table "CommunicationProviderConfig" add column if not exists "webhookToken" text;
update "CommunicationProviderConfig"
   set "webhookToken" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
 where "webhookToken" is null;
alter table "CommunicationProviderConfig"
  alter column "webhookToken" set default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''));
alter table "CommunicationProviderConfig" alter column "webhookToken" set not null;

-- The provider's own id for a sent message, so a delivery/reply event is matched to OUR outbox
-- row (and through it to the record) instead of trusting a record id in the webhook body.
alter table "CommunicationOutbox" add column if not exists "providerMessageId" text;
create index if not exists "CommunicationOutbox_tenant_providerMessageId_idx"
  on "CommunicationOutbox" ("tenantId", "providerMessageId") where "providerMessageId" is not null;
-- Duplicate-delivery check for provider retries.
create index if not exists "CommunicationDeliveryEvent_tenant_providerMessage_event_idx"
  on "CommunicationDeliveryEvent" ("tenantId", "providerMessageId", "eventType") where "providerMessageId" is not null;
