-- A call outcome pushed to the workspace's dialler goes through the webhook outbox (claim, lease,
-- retries, suspension cut-offs and the worker are shared). Such a row has neither a subscription
-- nor an automation: it carries only the disposition id, and the URL, headers and body are built
-- from the workspace's telephony settings when it is sent, so no credentials are copied here.
alter table "WebhookOutbox" drop constraint if exists "WebhookOutbox_destination_check";
alter table "WebhookOutbox" add constraint "WebhookOutbox_destination_check"
  check (
    "subscriptionId" is not null
    or ("automationId" is not null and "targetUrl" is not null)
    or ("eventType" = 'TELEPHONY_DISPOSITION' and payload ? 'dispositionId')
  ) not valid;
create index if not exists "WebhookOutbox_telephony_disposition_idx"
  on "WebhookOutbox" ("tenantId", "createdAt" desc) where "eventType" = 'TELEPHONY_DISPOSITION';
