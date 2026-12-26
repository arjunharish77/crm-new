-- MCP: prompts a workspace writes itself (docs/crm/modules/mcp.md). An admin writes a ready question; people
-- who use the CRM from an AI app pick it there, beside the built-in ones. A prompt is only text: it gives no
-- right, and every tool the AI then uses keeps its own checks.
--
-- One new table, empty. No existing table, column or row is changed. An older image ignores it, and a
-- rollback leaves it unused.
--
-- Row security: the `tenant_scope` policy, enabled but not forced (as 0213).
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public."McpPrompt" (
  id text primary key,
  "tenantId" text not null references public."Tenant"(id) on delete cascade,
  -- What AI apps call it: small letters, digits and "_".
  "name" text not null check ("name" ~ '^[a-z][a-z0-9_]{2,39}$'),
  "title" text not null check (char_length("title") between 1 and 80),
  "description" text not null check (char_length("description") between 1 and 300),
  -- A blank the person fills in is written {{name}} in the text and described in "inputs":
  -- [{ "name", "description", "required" }].
  "text" text not null check (char_length("text") between 1 and 8000),
  "inputs" jsonb not null default '[]'::jsonb check (jsonb_typeof("inputs") = 'array'),
  "isActive" boolean not null default true,
  "createdBy" text,
  "updatedBy" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now()
);
create unique index if not exists "McpPrompt_name" on public."McpPrompt" ("tenantId", "name");

-- ---- Row security and grants -----------------------------------------------------------------------------

do $$
begin
  alter table public."McpPrompt" enable row level security;
  drop policy if exists tenant_scope on public."McpPrompt";
  create policy tenant_scope on public."McpPrompt" using ("tenantId" = nullif(current_setting('app.tenant_id', true), '')) with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
  revoke all on public."McpPrompt" from public;
  if exists (select 1 from pg_roles where rolname = 'crm_app') then
    grant select, insert, update, delete on public."McpPrompt" to crm_app;
  end if;
  if exists (select 1 from pg_roles where rolname = 'comm_service') then
    revoke all on public."McpPrompt" from comm_service;
  end if;
end $$;
