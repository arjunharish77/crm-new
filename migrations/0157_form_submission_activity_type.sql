-- A form submitted again by someone who is already a lead is noted on that lead's timeline with a
-- CRM-made activity type "Form submission" (systemKey FORM_SUBMISSION), created on first use like
-- the other system types (migration 0141). The partial unique index that stops two requests
-- creating the same system type twice now covers the new key. Voice bot types (VOICE_BOT, one
-- per bot) stay outside it, as before.
drop index if exists "ActivityType_tenant_systemKey_key";
create unique index "ActivityType_tenant_systemKey_key" on "ActivityType" ("tenantId", "systemKey")
  where "systemKey" in ('CALL', 'EMAIL', 'WHATSAPP', 'SMS', 'PAGE_VISIT', 'FORM_SUBMISSION');
