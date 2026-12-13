-- A provider's call updates reach one workspace through a secret URL:
-- /api/integrations/telephony/webhook/u/<IntegrationSetting id>/<token>. The token (64 hex chars,
-- two gen_random_uuid() values, as for messaging connectors) lives in its own column so the
-- settings JSON can be saved without ever carrying it. Only TELEPHONY rows get one.
alter table "IntegrationSetting" add column if not exists "webhookToken" text;
update "IntegrationSetting"
   set "webhookToken" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
 where type = 'TELEPHONY' and "webhookToken" is null;

-- The provider's own id for a call, read from its click-to-call answer or its first update, so a
-- later update finds the CRM's row even when the provider can't echo the CRM call id.
alter table "TelephonyCallLog" add column if not exists "providerCallId" text;
create index if not exists "TelephonyCallLog_tenant_providerCallId_idx"
  on "TelephonyCallLog" ("tenantId", "providerCallId") where "providerCallId" is not null;
