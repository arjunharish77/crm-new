-- An automation webhook step set to "send in the background" is delivered through the existing
-- webhook outbox (claim + lease, housekeeping, RLS and the webhooks.processOutbox worker are shared
-- with subscription webhooks). Such a row has no subscription; it names the automation, the run
-- (AutomationExecution id, no FK: the run's row is written later in the same transaction), the
-- step, the URL and the method, and keeps one entry per delivery attempt in "attemptLog".
alter table "WebhookOutbox"
  add column if not exists "automationId" text references "AutomationV2"(id) on delete cascade,
  add column if not exists "automationExecutionId" text,
  add column if not exists "automationNodeId" text,
  add column if not exists "targetUrl" text,
  add column if not exists "httpMethod" text,
  add column if not exists "attemptLog" jsonb not null default '[]'::jsonb;

-- Every row says where it goes. NOT VALID: checked for new rows only (all existing rows have a
-- subscription; enqueueWebhookEvent always sets one).
alter table "WebhookOutbox" drop constraint if exists "WebhookOutbox_destination_check";
alter table "WebhookOutbox" add constraint "WebhookOutbox_destination_check"
  check ("subscriptionId" is not null or ("automationId" is not null and "targetUrl" is not null)) not valid;

-- Run history lists each run's deliveries.
create index if not exists "WebhookOutbox_automationExecutionId_idx"
  on "WebhookOutbox" ("automationExecutionId") where "automationExecutionId" is not null;
