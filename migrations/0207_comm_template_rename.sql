-- Email template rename (Piece 3 UI audit TB-22, owner decision 21 Dec 2026: "Add rename with a migration").
--
-- 0187's trigger comm_template_version_guard keeps a version's identity fixed, including its name. A
-- template ("family") is every version with the same workspace, channel, name and locale, and the
-- builder could only offer Duplicate + archive to change a name. This replaces the trigger function so
-- the NAME may change, and only in a pure rename: an UPDATE that changes the name must leave every
-- other column as it was (updatedAt and the trigger-computed contentHash aside). Content, versions,
-- approvals, usage and the rest of the identity stay exactly as frozen as before. The content hash
-- never covered the name, so it doesn't change. The app renames every version of a family in one
-- statement (renameTemplate in communication-template-catalogue.ts) and audits it; campaigns and
-- workflows point at version ids, so they keep working.
--
-- Only the function body changes (CREATE OR REPLACE); the trigger, grants and policies are untouched.
-- No data is rewritten. No role, password or LOGIN appears here. Works when run by the non-superuser
-- migration owner. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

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
    -- Identity never changes, except the name in a pure rename (0207).
    if (new."id", new."tenantId", new."channel", new."locale", new."version", new."createdBy", new."createdAt", new."sourcePlatformTemplateId")
       is distinct from
       (old."id", old."tenantId", old."channel", old."locale", old."version", old."createdBy", old."createdAt", old."sourcePlatformTemplateId") then
      raise exception 'COMM_TEMPLATE_IDENTITY_IMMUTABLE' using errcode = '42501';
    end if;
    if new."name" is distinct from old."name" then
      if (to_jsonb(new) - 'name' - 'updatedAt' - 'contentHash') is distinct from (to_jsonb(old) - 'name' - 'updatedAt' - 'contentHash') then
        raise exception 'COMM_TEMPLATE_RENAME_ONLY: a rename can''t change anything else' using errcode = '42501';
      end if;
      if new."name" is null or char_length(btrim(new."name")) not between 1 and 120 or new."name" ~ '[[:cntrl:]]' then
        raise exception 'COMM_TEMPLATE_NAME_INVALID' using errcode = '22023';
      end if;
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
