-- WhatsApp in Communications, first release (owner decisions W1-W6 and design approval, 22 Dec 2026;
-- docs/crm/WHATSAPP_DESIGN.md). New tables only: no existing table is changed, so an older image keeps
-- working and a rollback leaves them unused.
--
--   "WhatsAppSettings"          one row per workspace: what an unknown number does (LIST by default).
--   "WhatsAppConnection"        a workspace's own Meta WhatsApp Business account, or Engati bot. "secrets"
--                               is one sealed bag (purpose whatsapp.connection): the access token, the app
--                               secret and the webhook verify token; never returned by any API.
--   "WhatsAppNumber"            the business numbers of a connection. A provider's number belongs to one
--                               live connection only, across all workspaces, so one workspace can never
--                               receive another's messages.
--   "WhatsAppTemplate"          templates synced from Meta or registered by an admin (Engati), with the
--                               lead fields that fill their blanks.
--   "WhatsAppConversation"      one chat: our number + the customer. The customer is known by Meta's
--                               business-scoped user id, their phone number, or both: since 2026 a
--                               customer with a username can write without showing a phone number.
--   "WhatsAppMessage"           every message, in and out, with its delivery state. An outgoing message is
--                               stored before it's sent; "claimId" and "leaseExpiresAt" make sure one
--                               sender handles it; UNKNOWN (no answer from the provider) is never re-sent.
--   "WhatsAppConversationRead"  how far each user has read (unread counts).
--   "WhatsAppWebhookEvent"      verified provider events, stored before they're acknowledged and processed
--                               by the worker; the payload is cleared once it is no longer needed.
--
-- Row security: tenant tables with the `tenant_scope` policy, enabled but not forced (as 0173), so the
-- owner-path worker keeps working. Grants: crm_app when it exists; nothing to comm_service or PUBLIC.
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."WhatsAppSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "unknownNumbers" text not null default 'LIST' check ("unknownNumbers" in ('LIST', 'CREATE_LEAD')),
  -- Owner, 24 Dec 2026: whether partner logins may chat with their own leads. Off unless an admin turns it on.
  "partnerAccess" boolean not null default false,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

create table if not exists public."WhatsAppConnection" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  provider text not null check (provider in ('META', 'ENGATI')),
  name text not null check (length(name) between 1 and 80),
  status text not null default 'ACTIVE' check (status in ('ACTIVE', 'DISABLED')),
  -- Meta: the WhatsApp Business Account id. Engati: "<customer id>/<bot key>".
  "accountId" text not null check (length("accountId") between 1 and 200),
  secrets jsonb not null default '{}'::jsonb,
  health text not null default 'UNCHECKED' check (health in ('UNCHECKED', 'OK', 'ERROR')),
  "healthCode" text check ("healthCode" is null or "healthCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "checkedAt" timestamptz,
  "webhookVerifiedAt" timestamptz,
  "lastWebhookAt" timestamptz,
  "templatesSyncedAt" timestamptz,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "WhatsAppConnection_tenant_id_key" unique ("tenantId", id)
);
create unique index if not exists "WhatsAppConnection_live_account"
  on public."WhatsAppConnection" (provider, "accountId") where status = 'ACTIVE';

create table if not exists public."WhatsAppNumber" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "connectionId" text not null,
  -- Meta: phone number id. Engati: the bot's number.
  "externalId" text not null check (length("externalId") between 1 and 100),
  "displayPhone" text not null,
  "verifiedName" text,
  quality text,
  "isDefault" boolean not null default false,
  "isActive" boolean not null default true,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "WhatsAppNumber_tenant_id_key" unique ("tenantId", id),
  constraint "WhatsAppNumber_connection_fk" foreign key ("tenantId", "connectionId")
    references public."WhatsAppConnection" ("tenantId", id) on delete cascade,
  constraint "WhatsAppNumber_connection_external" unique ("connectionId", "externalId")
);
create unique index if not exists "WhatsAppNumber_live_external" on public."WhatsAppNumber" ("externalId") where "isActive";
create unique index if not exists "WhatsAppNumber_one_default" on public."WhatsAppNumber" ("tenantId") where "isDefault" and "isActive";

create table if not exists public."WhatsAppTemplate" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "connectionId" text not null,
  source text not null check (source in ('SYNCED', 'REGISTERED')),
  "externalId" text,
  name text not null check (name ~ '^[A-Za-z0-9_]+$' and length(name) <= 512),
  language text not null check (language ~ '^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})?$'),
  category text not null check (category in ('MARKETING', 'UTILITY', 'AUTHENTICATION')),
  -- The provider's own word (APPROVED, PAUSED, REJECTED, ...); only APPROVED can be sent. REMOVED: no
  -- longer in the provider's list.
  status text not null check (status ~ '^[A-Z][A-Z_]{1,39}$'),
  components jsonb not null default '[]'::jsonb check (jsonb_typeof(components) = 'array'),
  -- { "<placeholder>": { "source": "lead.firstName" | "text", "value": "..." } }
  variables jsonb not null default '{}'::jsonb check (jsonb_typeof(variables) = 'object'),
  "isHidden" boolean not null default false,
  "syncedAt" timestamptz,
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "WhatsAppTemplate_tenant_id_key" unique ("tenantId", id),
  constraint "WhatsAppTemplate_connection_fk" foreign key ("tenantId", "connectionId")
    references public."WhatsAppConnection" ("tenantId", id) on delete cascade,
  constraint "WhatsAppTemplate_name_language" unique ("connectionId", name, language)
);

create table if not exists public."WhatsAppConversation" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "numberId" text not null,
  "contactUserId" text check ("contactUserId" is null or length("contactUserId") between 1 and 160),
  "contactPhone" text check ("contactPhone" is null or "contactPhone" ~ '^\+[0-9]{6,15}$'),
  "contactName" text,
  "contactUsername" text,
  "leadId" text,
  -- "STOP" from a customer whose phone number isn't known (with a number: "CommunicationSuppression").
  "optedOutAt" timestamptz,
  -- The customer's time of their last message (whole seconds): the 24-hour rule counts from it.
  "lastInboundAt" timestamptz,
  -- Our time when it arrived: "unread" counts from it, so two messages in one second stay two.
  "lastReceivedAt" timestamptz,
  "lastMessageAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "WhatsAppConversation_tenant_id_key" unique ("tenantId", id),
  constraint "WhatsAppConversation_number_fk" foreign key ("tenantId", "numberId")
    references public."WhatsAppNumber" ("tenantId", id) on delete cascade,
  constraint "WhatsAppConversation_known_contact" check ("contactUserId" is not null or "contactPhone" is not null)
);
create unique index if not exists "WhatsAppConversation_number_user" on public."WhatsAppConversation" ("numberId", "contactUserId") where "contactUserId" is not null;
create unique index if not exists "WhatsAppConversation_number_phone" on public."WhatsAppConversation" ("numberId", "contactPhone") where "contactPhone" is not null;
create index if not exists "WhatsAppConversation_tenant_recent" on public."WhatsAppConversation" ("tenantId", "lastMessageAt" desc nulls last);
create index if not exists "WhatsAppConversation_tenant_lead" on public."WhatsAppConversation" ("tenantId", "leadId") where "leadId" is not null;

create table if not exists public."WhatsAppMessage" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "conversationId" text not null,
  direction text not null check (direction in ('IN', 'OUT')),
  kind text not null check (kind in ('TEXT', 'TEMPLATE', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER', 'LOCATION', 'CONTACTS', 'REPLY', 'REACTION', 'UNSUPPORTED')),
  body text check (body is null or length(body) <= 8192),
  -- { storageKey, mimeType, fileName, size, state, providerId }: a file, private, behind the lead's permissions.
  media jsonb check (media is null or jsonb_typeof(media) = 'object'),
  "templateId" text,
  -- Exactly what was sent: name, language and filled components (the template can change later).
  "templateSnapshot" jsonb check ("templateSnapshot" is null or jsonb_typeof("templateSnapshot") = 'object'),
  "replyToProviderId" text,
  "providerMessageId" text,
  status text not null check (status in ('RECEIVED', 'QUEUED', 'SENDING', 'ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNKNOWN')),
  "errorCode" text check ("errorCode" is null or "errorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  source text not null check (source in ('CUSTOMER', 'USER', 'AUTOMATION')),
  "sentBy" text,
  "idempotencyKey" text check ("idempotencyKey" is null or "idempotencyKey" ~ '^[A-Za-z0-9._:-]{8,200}$'),
  attempts integer not null default 0 check (attempts >= 0),
  "nextAttemptAt" timestamptz,
  "claimId" text,
  "leaseExpiresAt" timestamptz,
  "activityId" text,
  pricing jsonb check (pricing is null or jsonb_typeof(pricing) = 'object'),
  "occurredAt" timestamptz not null,
  "sentAt" timestamptz,
  "deliveredAt" timestamptz,
  "readAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "WhatsAppMessage_tenant_id_key" unique ("tenantId", id),
  constraint "WhatsAppMessage_conversation_fk" foreign key ("tenantId", "conversationId")
    references public."WhatsAppConversation" ("tenantId", id) on delete cascade,
  constraint "WhatsAppMessage_direction_status" check ((direction = 'IN') = (status = 'RECEIVED')),
  constraint "WhatsAppMessage_direction_source" check ((direction = 'IN') = (source = 'CUSTOMER')),
  constraint "WhatsAppMessage_sending_has_lease" check (status <> 'SENDING' or ("claimId" is not null and "leaseExpiresAt" is not null))
);
create unique index if not exists "WhatsAppMessage_provider_id" on public."WhatsAppMessage" ("tenantId", "providerMessageId") where "providerMessageId" is not null;
create unique index if not exists "WhatsAppMessage_idempotency" on public."WhatsAppMessage" ("tenantId", "idempotencyKey") where "idempotencyKey" is not null;
create index if not exists "WhatsAppMessage_conversation_time" on public."WhatsAppMessage" ("conversationId", "occurredAt" desc, id desc);
create index if not exists "WhatsAppMessage_due" on public."WhatsAppMessage" ("nextAttemptAt") where status = 'QUEUED';
create index if not exists "WhatsAppMessage_file_waiting" on public."WhatsAppMessage" ("occurredAt") where media ->> 'state' = 'PENDING';
create index if not exists "WhatsAppMessage_lease" on public."WhatsAppMessage" ("leaseExpiresAt") where status = 'SENDING';

create table if not exists public."WhatsAppConversationRead" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "conversationId" text not null,
  "userId" text not null references public."User"(id) on delete cascade,
  "lastReadAt" timestamptz not null,
  primary key ("conversationId", "userId"),
  constraint "WhatsAppConversationRead_conversation_fk" foreign key ("tenantId", "conversationId")
    references public."WhatsAppConversation" ("tenantId", id) on delete cascade
);

create table if not exists public."WhatsAppWebhookEvent" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "connectionId" text not null,
  "payloadHash" text not null check ("payloadHash" ~ '^[0-9a-f]{64}$'),
  payload jsonb,
  state text not null default 'PENDING' check (state in ('PENDING', 'PROCESSED', 'FAILED')),
  attempts integer not null default 0 check (attempts >= 0),
  "nextAttemptAt" timestamptz not null default now(),
  "errorCode" text check ("errorCode" is null or "errorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  "receivedAt" timestamptz not null default now(),
  "processedAt" timestamptz,
  constraint "WhatsAppWebhookEvent_connection_fk" foreign key ("tenantId", "connectionId")
    references public."WhatsAppConnection" ("tenantId", id) on delete cascade,
  -- Meta repeats an event it thinks was missed; the same body is stored once.
  constraint "WhatsAppWebhookEvent_once" unique ("connectionId", "payloadHash")
);
create index if not exists "WhatsAppWebhookEvent_due" on public."WhatsAppWebhookEvent" ("nextAttemptAt") where state = 'PENDING';
create index if not exists "WhatsAppWebhookEvent_received" on public."WhatsAppWebhookEvent" ("receivedAt");

do $$
declare
  t text;
  tables constant text[] := array['WhatsAppSettings', 'WhatsAppConnection', 'WhatsAppNumber', 'WhatsAppTemplate', 'WhatsAppConversation', 'WhatsAppMessage', 'WhatsAppConversationRead', 'WhatsAppWebhookEvent'];
begin
  foreach t in array tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;

-- Unread follows the lead to its new owner (owner, 24 Dec 2026: "A"). "Unread" is kept per person, so
-- without this every chat of a reassigned lead would count as unread for the new owner, even one the
-- old owner read and answered long ago. When a lead's owner changes, the new owner starts from what
-- the old owner had read. A lead that had no owner, or whose owner no longer works here, was the
-- admins' to answer (the same rule as "Mine" in conversations.ts), so there the newest read mark of
-- anyone counts. A message nobody had read stays unread. In the database, not in the code: owners
-- change in many places (one lead, in bulk, imports, assignment rules, merges) and all of them must agree.
create or replace function public.whatsapp_read_follows_owner() returns trigger
language plpgsql security invoker set search_path = pg_catalog, public, pg_temp as $$
begin
  insert into public."WhatsAppConversationRead" ("tenantId", "conversationId", "userId", "lastReadAt")
  select c."tenantId", c.id, new."ownerId", max(r."lastReadAt")
    from public."WhatsAppConversation" c
    join public."WhatsAppConversationRead" r on r."tenantId" = c."tenantId" and r."conversationId" = c.id
   where c."tenantId" = new."tenantId" and c."leadId" = new.id
     and (r."userId" = old."ownerId"
          or not exists (select 1 from public."User" u where u.id = old."ownerId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'))
   group by c."tenantId", c.id
  on conflict ("conversationId", "userId") do update
    set "lastReadAt" = greatest(public."WhatsAppConversationRead"."lastReadAt", excluded."lastReadAt");
  return null;
end $$;
revoke all on function public.whatsapp_read_follows_owner() from public;
drop trigger if exists whatsapp_read_follows_owner on public."Lead";
create trigger whatsapp_read_follows_owner after update of "ownerId" on public."Lead"
  for each row when (new."ownerId" is not null and new."ownerId" is distinct from old."ownerId")
  execute function public.whatsapp_read_follows_owner();

-- The module switch: off for every workspace until a Super Admin turns it on (module-availability.ts).
insert into public."PlatformModule" ("key", name, description, category, "isCore")
values ('COMMUNICATIONS_WHATSAPP', 'WhatsApp', 'Two-way WhatsApp chat with leads through the workspace''s own WhatsApp Business account.', 'COMMUNICATIONS', false)
on conflict ("key") do nothing;
