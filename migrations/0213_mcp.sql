-- MCP: AI apps (Claude, ChatGPT) and automated agents using the CRM. Owner decisions 1 to 11 and P1 to P4 of
-- 26 Dec 2026 (docs/crm/modules/mcp.md).
--
-- One new module, off for every workspace, and ten new tables. No existing table, column or row is changed,
-- apart from one DISABLED entitlement per workspace. An older image ignores all of it, and a rollback leaves
-- it unused: without this module's code nothing answers at the MCP address.
--
-- Secrets: a sign-in code, a pass and an agent's key are kept only as a SHA-256 fingerprint of 256 random
-- bits. "McpActivity" holds which records were read or changed, never what was in them.
--
-- Row security: tenant tables with the `tenant_scope` policy, enabled but not forced (as 0209). "McpApp" and
-- "McpPlatformSettings" belong to the platform and hold no workspace data.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---- The module, off everywhere --------------------------------------------------------------------------

insert into public."PlatformModule" ("key", "name", "description", "category", "isCore") values
  ('MCP', 'AI apps and agents', 'Staff use the CRM from Claude or ChatGPT, and automated agents work in it, inside its own permissions.', 'AI', false)
on conflict ("key") do nothing;

with added as (
  insert into public."TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, t.id, 'MCP', 'DISABLED', 'Off until the platform admin switches it on'
    from public."Tenant" t
   where not exists (select 1 from public."TenantModuleEntitlement" e where e."tenantId" = t.id and e."moduleKey" = 'MCP')
  returning "tenantId"
)
insert into public."TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", 'MCP', 'DISABLED', 'Off until the platform admin switches it on' from added;

-- ---- Platform: the emergency switch and the approved apps ------------------------------------------------

create table if not exists public."McpPlatformSettings" (
  id text primary key default 'platform' check (id = 'platform'),
  -- true: every MCP request is refused at once, in every workspace (decision 9).
  "stopped" boolean not null default false,
  "stoppedReason" text,
  -- The most a workspace admin may set (decision 11), by limit name.
  "limitCeilings" jsonb not null default '{}'::jsonb check (jsonb_typeof("limitCeilings") = 'object'),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);
insert into public."McpPlatformSettings" (id) values ('platform') on conflict (id) do nothing;

-- An app is recognised by the identity address its maker publishes, and people are sent back only to one of
-- "redirectUris" (decision 8). "clientIdRule" UNDER: any identity address below "clientId", for a maker that
-- publishes the return address but not the identity address. "loopback": also http://localhost/callback and
-- http://127.0.0.1/callback on any port, for an app that runs on the person's own computer.
create table if not exists public."McpApp" (
  id text primary key,
  "name" text not null,
  "clientId" text not null unique check ("clientId" ~ '^https://[a-z0-9.-]+/'),
  "clientIdRule" text not null default 'EXACT' check ("clientIdRule" in ('EXACT', 'UNDER')),
  "redirectUris" jsonb not null default '[]'::jsonb check (jsonb_typeof("redirectUris") = 'array'),
  "loopback" boolean not null default false,
  -- P1: the addresses its maker publishes for its servers, and where the list is published when it changes
  -- often (the daily job reads it). No list: a workspace limited to approved networks stays closed to it.
  "addressRanges" jsonb not null default '[]'::jsonb check (jsonb_typeof("addressRanges") = 'array'),
  "addressRangeUrls" jsonb not null default '[]'::jsonb check (jsonb_typeof("addressRangeUrls") = 'array'),
  "addressRangesReadAt" timestamptz,
  "isActive" boolean not null default true,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
insert into public."McpApp" (id, "name", "clientId", "clientIdRule", "redirectUris", "loopback", "addressRanges", "addressRangeUrls") values
  ('claude', 'Claude', 'https://claude.ai/', 'UNDER', '["https://claude.ai/api/mcp/auth_callback"]', false, '["160.79.104.0/21", "153.61.208.0/20"]', '[]'),
  ('claude-code', 'Claude Code', 'https://claude.ai/oauth/claude-code-client-metadata', 'EXACT', '[]', true, '[]', '[]'),
  ('chatgpt', 'ChatGPT', 'https://chatgpt.com/oauth/client.json', 'EXACT', '["https://chatgpt.com/connector_platform_oauth_redirect"]', false, '[]', '["https://openai.com/chatgpt-connectors.json", "https://openai.com/chatgpt-connectors-oauth.json"]')
on conflict (id) do nothing;

-- ---- Workspace settings and access per person ------------------------------------------------------------

create table if not exists public."McpWorkspaceSettings" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  -- Decision 2: nobody's AI changes anything until this is on, whatever the person's own level.
  "changesEnabled" boolean not null default false,
  -- Decision 4: false hides phones and emails in every answer.
  "showContacts" boolean not null default false,
  -- P1: in a workspace limited to approved networks, let approved AI apps in from their makers' addresses.
  "allowAiNetworks" boolean not null default false,
  "allowedAppIds" jsonb not null default '[]'::jsonb check (jsonb_typeof("allowedAppIds") = 'array'),
  "limits" jsonb not null default '{}'::jsonb check (jsonb_typeof("limits") = 'object'),
  "noticeAcceptedBy" text,
  "noticeAcceptedAt" timestamptz,
  "updatedBy" text,
  "updatedAt" timestamptz not null default now()
);

-- Decision 3: no row means Off.
create table if not exists public."McpUserAccess" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "level" text not null check ("level" in ('READ', 'CHANGE')),
  "limits" jsonb not null default '{}'::jsonb check (jsonb_typeof("limits") = 'object'),
  "updatedBy" text,
  "updatedAt" timestamptz not null default now(),
  primary key ("tenantId", "userId")
);

-- ---- Automated agents (decision 7) -----------------------------------------------------------------------

create table if not exists public."McpAgent" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "name" text not null,
  "keyHash" text not null unique check ("keyHash" ~ '^[0-9a-f]{64}$'),
  "previousKeyHash" text unique check ("previousKeyHash" is null or "previousKeyHash" ~ '^[0-9a-f]{64}$'),
  "previousKeyUntil" timestamptz,
  -- Who answers for it; it stops when this person is no longer active.
  "responsibleUserId" text not null references public."User"(id) on delete cascade,
  -- Who confirms its sensitive actions (decision 6). Null: the responsible person.
  "confirmerUserId" text references public."User"(id) on delete set null,
  "recordAccess" text not null check ("recordAccess" in ('OWN', 'TEAM', 'ALL')),
  -- OWN and TEAM: whose records. Always set for those two, so a missing person never widens it.
  "scopeUserId" text references public."User"(id) on delete cascade,
  -- A permission template it follows (hidden fields, opportunity types, actions). No foreign key: an agent
  -- whose template was deleted stops, instead of quietly seeing more.
  "permissionTemplateId" text,
  -- The tools ticked for it. Empty: none.
  "tools" jsonb not null default '[]'::jsonb check (jsonb_typeof("tools") = 'array'),
  "showContacts" boolean not null default false,
  "limits" jsonb not null default '{}'::jsonb check (jsonb_typeof("limits") = 'object'),
  "isActive" boolean not null default true,
  "expiresAt" timestamptz not null,
  "lastUsedAt" timestamptz,
  "createdBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "McpAgent_tenant_id" unique ("tenantId", id),
  constraint "McpAgent_scope_person" check ("recordAccess" = 'ALL' or "scopeUserId" is not null)
);
create unique index if not exists "McpAgent_tenant_name" on public."McpAgent" ("tenantId", lower("name"));

-- ---- Connections of people, sign-in codes and passes -----------------------------------------------------

create table if not exists public."McpConnection" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "appId" text not null references public."McpApp"(id),
  "resource" text not null,
  -- The CRM sign-in it was connected from: ending that one device ends the connection too.
  "sessionId" text,
  "createdAt" timestamptz not null default now(),
  "lastUsedAt" timestamptz,
  -- P3: 90 days after the sign-in, whatever happens in between.
  "expiresAt" timestamptz not null,
  "revokedAt" timestamptz,
  "revokedReason" text,
  constraint "McpConnection_tenant_id" unique ("tenantId", id)
);
create index if not exists "McpConnection_tenant_user" on public."McpConnection" ("tenantId", "userId", "createdAt" desc);

create table if not exists public."McpSignInCode" (
  "codeHash" text primary key check ("codeHash" ~ '^[0-9a-f]{64}$'),
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text not null references public."User"(id) on delete cascade,
  "appId" text not null references public."McpApp"(id),
  "redirectUri" text not null,
  "challenge" text not null check ("challenge" ~ '^[A-Za-z0-9_-]{43}$'),
  "resource" text not null,
  "sessionId" text,
  "expiresAt" timestamptz not null,
  "usedAt" timestamptz,
  -- The connection it opened, so that a code used twice closes that connection.
  "connectionId" text
);
create index if not exists "McpSignInCode_expires" on public."McpSignInCode" ("expiresAt");

create table if not exists public."McpPass" (
  "hash" text primary key check ("hash" ~ '^[0-9a-f]{64}$'),
  "tenantId" text not null,
  "connectionId" text not null,
  "kind" text not null check ("kind" in ('ACCESS', 'RENEW')),
  "expiresAt" timestamptz not null,
  -- RENEW: when it was exchanged. Seen again after that, the connection is closed.
  "usedAt" timestamptz,
  "createdAt" timestamptz not null default now(),
  constraint "McpPass_connection" foreign key ("tenantId", "connectionId")
    references public."McpConnection" ("tenantId", id) on delete cascade
);
create index if not exists "McpPass_connection_idx" on public."McpPass" ("connectionId");
create index if not exists "McpPass_expires" on public."McpPass" ("expiresAt");

-- ---- AI requests: sensitive actions waiting for a person (decision 6) ------------------------------------

create table if not exists public."McpActionRequest" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "connectionId" text,
  "agentId" text,
  -- Whose access the action uses: the person, or the one whose records the agent works with.
  "userId" text not null references public."User"(id) on delete cascade,
  "confirmerUserId" text not null references public."User"(id) on delete cascade,
  "tool" text not null,
  -- Exactly what runs after Confirm; never changed once written.
  "payload" jsonb not null,
  "payloadHash" text not null check ("payloadHash" ~ '^[0-9a-f]{64}$'),
  "state" text not null default 'WAITING' check ("state" in ('WAITING', 'RUNNING', 'DONE', 'FAILED', 'REJECTED', 'EXPIRED')),
  "recordType" text,
  "recordIds" jsonb not null default '[]'::jsonb check (jsonb_typeof("recordIds") = 'array'),
  "result" jsonb,
  "createdAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null,
  "decidedBy" text,
  "decidedAt" timestamptz
);
create index if not exists "McpActionRequest_confirmer" on public."McpActionRequest" ("tenantId", "confirmerUserId", "state", "createdAt" desc);
create index if not exists "McpActionRequest_due" on public."McpActionRequest" ("expiresAt") where "state" = 'WAITING';

-- ---- Log and daily use (decisions 10 and 11) -------------------------------------------------------------

create table if not exists public."McpActivity" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "userId" text,
  "agentId" text,
  "connectionId" text,
  "appId" text,
  "tool" text not null,
  "level" text not null check ("level" in ('READ', 'EVERYDAY', 'SENSITIVE')),
  "outcome" text not null check ("outcome" in ('OK', 'REFUSED', 'LIMIT', 'NOT_FOUND', 'INVALID', 'ERROR')),
  -- Names of the filters used and choices from the CRM's own lists. Never typed text.
  "asked" jsonb not null default '{}'::jsonb check (jsonb_typeof("asked") = 'object'),
  "recordType" text,
  "recordIds" jsonb not null default '[]'::jsonb check (jsonb_typeof("recordIds") = 'array'),
  "recordCount" integer not null default 0,
  "createdAt" timestamptz not null default now()
);
create index if not exists "McpActivity_tenant_time" on public."McpActivity" ("tenantId", "createdAt" desc, id desc);
create index if not exists "McpActivity_created" on public."McpActivity" ("createdAt");

-- One row per person or agent and day of the workspace. "who" is 'user:<id>' or 'agent:<id>'.
create table if not exists public."McpUsageDay" (
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  "who" text not null,
  "day" date not null,
  "requests" integer not null default 0,
  "recordsRead" integer not null default 0,
  "changes" integer not null default 0,
  "limitToldAt" timestamptz,
  primary key ("tenantId", "who", "day")
);

-- ---- Row security and grants -----------------------------------------------------------------------------

do $$
declare
  t text;
  tenant_tables constant text[] := array['McpWorkspaceSettings', 'McpUserAccess', 'McpAgent', 'McpConnection', 'McpSignInCode', 'McpPass', 'McpActionRequest', 'McpActivity', 'McpUsageDay'];
  platform_tables constant text[] := array['McpPlatformSettings', 'McpApp'];
begin
  foreach t in array tenant_tables || platform_tables loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists tenant_scope on public.%I', t);
    if t = any(tenant_tables) then
      execute format('create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), '''')) with check ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))', t);
    else
      -- Every workspace reads the list of apps and the switch; only the platform's own code writes them.
      execute format('create policy tenant_scope on public.%I for select using (true)', t);
    end if;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'crm_app') then
      execute format('grant select, insert, update, delete on public.%I to crm_app', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'comm_service') then
      execute format('revoke all on public.%I from comm_service', t);
    end if;
  end loop;
end $$;
