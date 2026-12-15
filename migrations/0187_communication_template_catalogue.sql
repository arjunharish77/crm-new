-- Communications P3 WP-3B (docs/communications-p3/P3_PLAN.md §5 WP-3B, §6.6, §7 M3-2; spec §9;
-- LEDGER P3-01 Q5 own block editor, Q6 https image links only, Q7 tracking on for marketing): the
-- template catalogue. Extends the existing "CommunicationTemplate" (one row per version, approval
-- states from 0085) instead of adding a second template table.
--
--   "CommunicationTemplate" (extended)
--       editorType          blocks | rich_text | custom_html | plain (existing rows: plain)
--       designJson          the block or rich-text document (blocks/rich_text only), schema-versioned
--       designSchemaVersion the document's schemaVersion (set with designJson, never without)
--       htmlBody/textBody   the HTML part (custom_html: authored; blocks/rich_text: rendered by WP-3C)
--                           and the plain-text part. The legacy "body" stays the text the old path sends
--       purpose             TRANSACTIONAL | BUSINESS_COMMUNICATION | MARKETING (never AUTHENTICATION or
--                           SYSTEM in a tenant template); NULL = a legacy row not yet classified
--       folderId            the workspace folder (tenant-composite foreign key; folder removal empties it)
--       variableSchema      the declared variables: key, stable field id, required, default
--       sanitizerVersion    set by WP-3C when custom HTML has been sanitized
--       contentHash         SHA-256 of the content, computed here by the trigger (never by the app)
--       usedAt              set once when a send, campaign or workflow binds the version; never cleared
--       sourcePlatformTemplateId  the system template a clone came from
--
--   IMMUTABILITY (trigger comm_template_version_guard): a version's content can change only while it
--   is DRAFT and unused. Submitted (PENDING_APPROVAL), APPROVED, REJECTED and used versions are frozen;
--   an edit creates a new version (the existing app behaviour, now enforced by the database). Identity
--   (id, workspace, channel, name, locale, version, author, creation time, clone source) never changes.
--   APPROVED is final. usedAt is set once. A used version can't be deleted. Organisation columns
--   (isActive, folderId, description, updatedAt) and the approval fields stay writable.
--
--   "CommunicationTemplateFolder"   a workspace's folders (flat). Row security enabled and forced.
--
--   "PlatformCommunicationTemplate" the system catalogue: platform-provided starter templates, one row
--       per version, DRAFT -> PUBLISHED -> RETIRED, content frozen once published. Tenants (the
--       restricted runtime login) can only READ published rows (row security, SELECT-only policy);
--       they clone a template into their own catalogue and never send a system template directly.
--       Three starter templates are seeded as published version 1.
--
-- Additive only: new columns with safe defaults (existing rows stay valid plain templates), two new
-- tables, three trigger functions, policies and explicit grants. No existing grant or policy changes,
-- no data is rewritten. No role, password or LOGIN appears here.
--
-- Grants: PUBLIC gets nothing on the new tables. crm_app (when it exists) gets SELECT, INSERT, UPDATE,
-- DELETE explicitly (the triggers limit UPDATE/DELETE). The communications service role (comm_service)
-- gets nothing: templates are rendered by the CRM, never read by the service.
--
-- Timeouts as 0165-0185. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS needed). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------------------------
-- System catalogue (platform scope)
-- ---------------------------------------------------------------------------------------------
create table if not exists public."PlatformCommunicationTemplate" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "templateKey" text not null check ("templateKey" ~ '^[a-z][a-z0-9_.-]{2,63}$'),
  "version" integer not null check ("version" between 1 and 100000),
  "status" text not null default 'DRAFT' check ("status" in ('DRAFT', 'PUBLISHED', 'RETIRED')),
  "channel" text not null default 'EMAIL' check ("channel" = 'EMAIL'),
  "locale" text not null default 'en' check ("locale" ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  "name" text not null check (char_length(btrim("name")) between 1 and 120 and "name" !~ '[[:cntrl:]]'),
  "description" text check ("description" is null or (char_length("description") <= 500 and "description" !~ '[[:cntrl:]]')),
  "purpose" text not null check ("purpose" in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')),
  -- No custom HTML in the system catalogue: starter templates are designs, not pasted markup.
  "editorType" text not null check ("editorType" in ('blocks', 'rich_text', 'plain')),
  "subject" text not null check (char_length("subject") between 1 and 300 and "subject" !~ '[[:cntrl:]]'),
  "designJson" jsonb,
  "designSchemaVersion" smallint,
  "textBody" text not null check (octet_length("textBody") between 1 and 262144),
  "htmlBody" text check ("htmlBody" is null or octet_length("htmlBody") <= 524288),
  "variableSchema" jsonb not null default '[]'::jsonb,
  "contentHash" text check ("contentHash" ~ '^[0-9a-f]{64}$'),
  "createdBy" text check ("createdBy" is null or char_length("createdBy") <= 200),
  "createdAt" timestamptz not null default now(),
  "publishedAt" timestamptz,
  "retiredAt" timestamptz,
  "updatedAt" timestamptz not null default now(),
  constraint "PlatformCommunicationTemplate_key_locale_version_key" unique ("templateKey", "locale", "version"),
  constraint "PlatformCommunicationTemplate_design_pair" check (("editorType" in ('blocks', 'rich_text')) = ("designJson" is not null)),
  constraint "PlatformCommunicationTemplate_design_version" check (("designJson" is null) = ("designSchemaVersion" is null) and ("designSchemaVersion" is null or "designSchemaVersion" between 1 and 100)),
  constraint "PlatformCommunicationTemplate_design_shape" check ("designJson" is null or (jsonb_typeof("designJson") = 'object' and octet_length("designJson"::text) <= 2097152)),
  constraint "PlatformCommunicationTemplate_variables_shape" check (jsonb_typeof("variableSchema") = 'array' and jsonb_array_length("variableSchema") <= 100),
  constraint "PlatformCommunicationTemplate_published_has_time" check ("status" = 'DRAFT' or "publishedAt" is not null),
  constraint "PlatformCommunicationTemplate_retired_has_time" check (("status" = 'RETIRED') = ("retiredAt" is not null))
);
create index if not exists "PlatformCommunicationTemplate_published"
  on public."PlatformCommunicationTemplate" ("templateKey", "locale", "version" desc) where "status" = 'PUBLISHED';

create or replace function public.comm_platform_template_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old."status" = 'DRAFT' then
      return old;
    end if;
    raise exception 'COMM_PLATFORM_TEMPLATE_DELETE_REFUSED: only drafts can be removed' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if (new."id", new."templateKey", new."version", new."createdAt", new."createdBy")
       is distinct from (old."id", old."templateKey", old."version", old."createdAt", old."createdBy") then
      raise exception 'COMM_PLATFORM_TEMPLATE_IDENTITY_IMMUTABLE' using errcode = '42501';
    end if;
    if old."status" <> 'DRAFT' and (new."channel", new."locale", new."name", new."description", new."purpose", new."editorType",
        new."subject", new."designJson", new."designSchemaVersion", new."textBody", new."htmlBody", new."variableSchema", new."publishedAt")
       is distinct from (old."channel", old."locale", old."name", old."description", old."purpose", old."editorType",
        old."subject", old."designJson", old."designSchemaVersion", old."textBody", old."htmlBody", old."variableSchema", old."publishedAt") then
      raise exception 'COMM_PLATFORM_TEMPLATE_IMMUTABLE' using errcode = '42501';
    end if;
    if new."status" is distinct from old."status" and not (
         (old."status" = 'DRAFT' and new."status" = 'PUBLISHED')
      or (old."status" = 'PUBLISHED' and new."status" = 'RETIRED')) then
      raise exception 'COMM_PLATFORM_TEMPLATE_STATE_REFUSED' using errcode = '42501';
    end if;
    new."updatedAt" := clock_timestamp();
  end if;
  new."contentHash" := encode(sha256(convert_to(jsonb_build_array(
    new."channel", new."locale", new."purpose", new."editorType", new."subject", new."designJson",
    new."designSchemaVersion", new."textBody", new."htmlBody", new."variableSchema")::text, 'UTF8')), 'hex');
  return new;
end $$;
revoke all on function public.comm_platform_template_guard() from public;

drop trigger if exists comm_platform_template_guard on public."PlatformCommunicationTemplate";
create trigger comm_platform_template_guard before insert or update or delete on public."PlatformCommunicationTemplate"
  for each row execute function public.comm_platform_template_guard();
alter table public."PlatformCommunicationTemplate" enable always trigger comm_platform_template_guard;

-- Row security: enabled, NOT forced (the migration owner seeds below; the owner pool writes through
-- crm_app, which has BYPASSRLS). The restricted tenant runtime login reads published rows only and
-- has no write policy, so it can't change the catalogue.
alter table public."PlatformCommunicationTemplate" enable row level security;
drop policy if exists platform_template_read on public."PlatformCommunicationTemplate";
create policy platform_template_read on public."PlatformCommunicationTemplate"
  for select using ("status" = 'PUBLISHED');

revoke all on table public."PlatformCommunicationTemplate" from public;

-- ---------------------------------------------------------------------------------------------
-- Folders (tenant scope)
-- ---------------------------------------------------------------------------------------------
create table if not exists public."CommunicationTemplateFolder" (
  "id" text primary key check ("id" ~ '^[A-Za-z0-9_-]{8,64}$'),
  "tenantId" text not null references public."Tenant"("id") on delete cascade,
  "name" text not null check (char_length(btrim("name")) between 1 and 80 and "name" !~ '[[:cntrl:]]'),
  "createdBy" text references public."User"("id") on delete set null,
  "updatedBy" text references public."User"("id") on delete set null,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "CommunicationTemplateFolder_tenant_id_key" unique ("tenantId", "id")
);
create unique index if not exists "CommunicationTemplateFolder_tenant_name_key"
  on public."CommunicationTemplateFolder" ("tenantId", lower(btrim("name")));

alter table public."CommunicationTemplateFolder" enable row level security;
alter table public."CommunicationTemplateFolder" force row level security;
drop policy if exists tenant_scope on public."CommunicationTemplateFolder";
create policy tenant_scope on public."CommunicationTemplateFolder"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));

revoke all on table public."CommunicationTemplateFolder" from public;

-- ---------------------------------------------------------------------------------------------
-- "CommunicationTemplate" extension
-- ---------------------------------------------------------------------------------------------
alter table public."CommunicationTemplate"
  add column if not exists "editorType" text not null default 'plain',
  add column if not exists "designJson" jsonb,
  add column if not exists "designSchemaVersion" smallint,
  add column if not exists "htmlBody" text,
  add column if not exists "textBody" text,
  add column if not exists "purpose" text,
  add column if not exists "folderId" text,
  add column if not exists "variableSchema" jsonb not null default '[]'::jsonb,
  add column if not exists "sanitizerVersion" text,
  add column if not exists "contentHash" text,
  add column if not exists "usedAt" timestamptz,
  add column if not exists "sourcePlatformTemplateId" text,
  add column if not exists "description" text;

alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_editor_type";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_editor_type"
  check ("editorType" in ('blocks', 'rich_text', 'custom_html', 'plain'));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_editor_channel";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_editor_channel"
  check ("editorType" = 'plain' or "channel" = 'EMAIL');
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_design_pair";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_design_pair"
  check (("editorType" in ('blocks', 'rich_text')) = ("designJson" is not null));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_design_version";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_design_version"
  check (("designJson" is null) = ("designSchemaVersion" is null) and ("designSchemaVersion" is null or "designSchemaVersion" between 1 and 100));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_design_shape";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_design_shape"
  check ("designJson" is null or (jsonb_typeof("designJson") = 'object' and octet_length("designJson"::text) <= 2097152));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_html_parts";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_html_parts"
  check (("htmlBody" is null or ("editorType" <> 'plain' and octet_length("htmlBody") <= 524288))
     and ("editorType" <> 'custom_html' or ("htmlBody" is not null and "textBody" is not null)));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_text_size";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_text_size"
  check ("textBody" is null or octet_length("textBody") <= 262144);
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_purpose";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_purpose"
  check ("purpose" is null or "purpose" in ('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING'));
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_variables_shape";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_variables_shape"
  check (jsonb_typeof("variableSchema") = 'array' and jsonb_array_length("variableSchema") <= 100);
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_sanitizer_version";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_sanitizer_version"
  check ("sanitizerVersion" is null or "sanitizerVersion" ~ '^[A-Za-z0-9._@+-]{1,64}$');
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_content_hash";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_content_hash"
  check ("contentHash" is null or "contentHash" ~ '^[0-9a-f]{64}$');
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_description";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_description"
  check ("description" is null or (char_length("description") <= 500 and "description" !~ '[[:cntrl:]]'));

-- The folder belongs to the same workspace (composite key); removing a folder empties "folderId" only.
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_folder_fkey";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_folder_fkey"
  foreign key ("tenantId", "folderId") references public."CommunicationTemplateFolder" ("tenantId", "id") on delete set null ("folderId");
alter table public."CommunicationTemplate" drop constraint if exists "CommunicationTemplate_platform_source_fkey";
alter table public."CommunicationTemplate" add constraint "CommunicationTemplate_platform_source_fkey"
  foreign key ("sourcePlatformTemplateId") references public."PlatformCommunicationTemplate" ("id");

create index if not exists "CommunicationTemplate_tenant_folder"
  on public."CommunicationTemplate" ("tenantId", "folderId") where "folderId" is not null;

create or replace function public.comm_template_version_guard() returns trigger
language plpgsql security invoker set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old."usedAt" is not null then
      raise exception 'COMM_TEMPLATE_VERSION_IN_USE: a used template version can''t be removed' using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'UPDATE' then
    -- Identity never changes.
    if (new."id", new."tenantId", new."channel", new."name", new."locale", new."version", new."createdBy", new."createdAt", new."sourcePlatformTemplateId")
       is distinct from
       (old."id", old."tenantId", old."channel", old."name", old."locale", old."version", old."createdBy", old."createdAt", old."sourcePlatformTemplateId") then
      raise exception 'COMM_TEMPLATE_IDENTITY_IMMUTABLE' using errcode = '42501';
    end if;
    -- Content changes only while DRAFT and unused.
    if not (old."approvalStatus" = 'DRAFT' and old."usedAt" is null)
       and (new."subject", new."body", new."tokens", new."metadata", new."declaredTokens", new."tokenDefaults", new."lockedHeader",
            new."lockedFooter", new."editorType", new."designJson", new."designSchemaVersion", new."htmlBody", new."textBody",
            new."purpose", new."variableSchema", new."sanitizerVersion")
           is distinct from
           (old."subject", old."body", old."tokens", old."metadata", old."declaredTokens", old."tokenDefaults", old."lockedHeader",
            old."lockedFooter", old."editorType", old."designJson", old."designSchemaVersion", old."htmlBody", old."textBody",
            old."purpose", old."variableSchema", old."sanitizerVersion") then
      raise exception 'COMM_TEMPLATE_VERSION_IMMUTABLE: create a new version to change this template' using errcode = '42501';
    end if;
    -- APPROVED is final, with its approver and time.
    if old."approvalStatus" = 'APPROVED'
       and (new."approvalStatus", new."approvedBy", new."approvedAt") is distinct from (old."approvalStatus", old."approvedBy", old."approvedAt") then
      raise exception 'COMM_TEMPLATE_APPROVAL_FINAL' using errcode = '42501';
    end if;
    -- "used" is recorded once.
    if old."usedAt" is not null and new."usedAt" is distinct from old."usedAt" then
      raise exception 'COMM_TEMPLATE_USED_AT_IMMUTABLE' using errcode = '42501';
    end if;
  end if;
  new."contentHash" := encode(sha256(convert_to(jsonb_build_array(
    new."channel", new."locale", new."subject", new."body", to_jsonb(new."tokens"), new."metadata", to_jsonb(new."declaredTokens"),
    new."tokenDefaults", new."lockedHeader", new."lockedFooter", new."editorType", new."designJson", new."designSchemaVersion",
    new."htmlBody", new."textBody", new."purpose", new."variableSchema", new."sanitizerVersion")::text, 'UTF8')), 'hex');
  return new;
end $$;
revoke all on function public.comm_template_version_guard() from public;

drop trigger if exists comm_template_version_guard on public."CommunicationTemplate";
create trigger comm_template_version_guard before insert or update or delete on public."CommunicationTemplate"
  for each row execute function public.comm_template_version_guard();
alter table public."CommunicationTemplate" enable always trigger comm_template_version_guard;

-- Existing rows get their hash now (the trigger computes it; content is unchanged).
update public."CommunicationTemplate" set "contentHash" = null where "contentHash" is null;

-- ---------------------------------------------------------------------------------------------
-- Starter templates (system catalogue, published version 1). Only standard field ids are used, so
-- a clone validates in every workspace. Fixed ids: re-running inserts nothing.
-- ---------------------------------------------------------------------------------------------
insert into public."PlatformCommunicationTemplate"
  ("id", "templateKey", "version", "status", "locale", "name", "description", "purpose", "editorType", "subject",
   "designJson", "designSchemaVersion", "textBody", "variableSchema", "createdBy", "publishedAt")
values
  ('starter_newsletter_v1', 'starter.newsletter', 1, 'PUBLISHED', 'en', 'Newsletter',
   'A simple newsletter: heading, greeting, a paragraph, a button and the compliance footer.', 'MARKETING', 'blocks',
   'News from us',
   $json${"schemaVersion":1,"type":"email","settings":{"width":600,"backgroundColor":"#f1f3f4","contentBackgroundColor":"#ffffff","textColor":"#202124","linkColor":"#1a73e8","fontFamily":"arial","lang":"en","preheader":"Our latest news"},"blocks":[{"type":"heading","id":"h1","level":1,"content":[{"type":"text","text":"Our latest news"}],"align":"left"},{"type":"text","id":"t1","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hi "},{"type":"variable","attrs":{"key":"lead_name"}},{"type":"text","text":","}]},{"type":"paragraph","content":[{"type":"text","text":"Here is what is new this month."}]}]},"align":"left"},{"type":"button","id":"b1","label":"Read more","href":"https://example.com/news","backgroundColor":"#1a73e8","textColor":"#ffffff","fullWidth":false,"align":"center"},{"type":"divider","id":"d1","color":"#dadce0","thickness":1,"paddingY":16},{"type":"footer","id":"f1","unsubscribeLabel":"Unsubscribe","showPreferences":true,"preferencesLabel":"Email preferences","showAddress":true,"align":"center"}]}$json$::jsonb,
   1,
   E'Our latest news\n\nHi {{lead_name}},\n\nHere is what is new this month.\n\nRead more: https://example.com/news\n\n----------\n\nUnsubscribe: {{system.unsubscribe_url}}\nEmail preferences: {{system.preference_url}}\n{{system.postal_address}}\n',
   $json$[{"key":"lead_name","source":"lead","fieldId":"lead_name","label":"Lead name","required":false,"default":"there"}]$json$::jsonb,
   null, now()),
  ('starter_event_invitation_v1', 'starter.event_invitation', 1, 'PUBLISHED', 'en', 'Event invitation',
   'Invite people to an event or webinar, with a registration button and the compliance footer.', 'MARKETING', 'blocks',
   'You are invited',
   $json${"schemaVersion":1,"type":"email","settings":{"width":600,"backgroundColor":"#f1f3f4","contentBackgroundColor":"#ffffff","textColor":"#202124","linkColor":"#1a73e8","fontFamily":"arial","lang":"en"},"blocks":[{"type":"heading","id":"h1","level":1,"content":[{"type":"text","text":"You are invited"}],"align":"center"},{"type":"text","id":"t1","content":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Hi "},{"type":"variable","attrs":{"key":"lead_name"}},{"type":"text","text":", join us for our next event."}]},{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Date: add the date"}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Place: add the place or link"}]}]}]}]},"align":"left"},{"type":"button","id":"b1","label":"Register","href":"https://example.com/register","backgroundColor":"#1a73e8","textColor":"#ffffff","fullWidth":false,"align":"center"},{"type":"spacer","id":"s1","height":24},{"type":"footer","id":"f1","unsubscribeLabel":"Unsubscribe","showPreferences":true,"preferencesLabel":"Email preferences","showAddress":true,"align":"center"}]}$json$::jsonb,
   1,
   E'You are invited\n\nHi {{lead_name}}, join us for our next event.\n\n- Date: add the date\n- Place: add the place or link\n\nRegister: https://example.com/register\n\nUnsubscribe: {{system.unsubscribe_url}}\nEmail preferences: {{system.preference_url}}\n{{system.postal_address}}\n',
   $json$[{"key":"lead_name","source":"lead","fieldId":"lead_name","label":"Lead name","required":false,"default":"there"}]$json$::jsonb,
   null, now()),
  ('starter_follow_up_v1', 'starter.follow_up', 1, 'PUBLISHED', 'en', 'Follow-up',
   'A short plain-text follow-up from the record owner.', 'BUSINESS_COMMUNICATION', 'plain',
   'Following up',
   null, null,
   E'Hi {{lead_name}},\n\nThank you for your interest. I wanted to follow up and see whether you have any questions.\n\nRegards,\n{{owner_name}}\n',
   $json$[{"key":"lead_name","source":"lead","fieldId":"lead_name","label":"Lead name","required":false,"default":"there"},{"key":"owner_name","source":"owner","fieldId":"owner_name","label":"Record owner name","required":true}]$json$::jsonb,
   null, now())
on conflict ("id") do nothing;

-- ---------------------------------------------------------------------------------------------
-- Explicit grants
-- ---------------------------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'crm_app') then
    execute 'grant select, insert, update, delete on table public."CommunicationTemplateFolder" to crm_app';
    execute 'grant select, insert, update, delete on table public."PlatformCommunicationTemplate" to crm_app';
  end if;
end $$;

comment on table public."CommunicationTemplateFolder" is 'P3 WP-3B: a workspace''s template folders (flat).';
comment on table public."PlatformCommunicationTemplate" is 'P3 WP-3B system template catalogue: platform starter templates, one row per version (DRAFT -> PUBLISHED -> RETIRED, content frozen once published). Tenants read published rows only and clone them.';
comment on column public."CommunicationTemplate"."contentHash" is 'SHA-256 of the version content, computed by comm_template_version_guard (never by the app).';
comment on column public."CommunicationTemplate"."usedAt" is 'Set once when a send, campaign or workflow binds this version; the version is then frozen and can''t be deleted.';
