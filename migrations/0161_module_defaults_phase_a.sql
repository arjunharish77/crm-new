-- Modules that must be off: the three unbuilt catalogue modules everywhere, and Voice bots where no
-- bot was ever built. Same shape as 0126: update an existing row, add one where none exists ("no
-- row" means enabled), and write a TenantModuleAuditLog row for every change. Safe to run twice.
--
-- 1. The three unbuilt catalogue modules (src/lib/module-availability.ts NOT_BUILT_MODULE_KEYS)
--    are DISABLED for every workspace, and any pending requests for them are declined.
with targets as (
  select t.id as "tenantId", m.key as "moduleKey"
  from "Tenant" t
  cross join "PlatformModule" m
  where m.key in ('COUNSELING', 'QUALITY_MANAGEMENT', 'DEVOPS_OPS')
),
changed as (
  update "TenantModuleEntitlement" e
     set status = 'DISABLED', reason = 'Not built yet', "effectiveAt" = now(), "updatedAt" = now(), "trialEndsAt" = null
    from targets
   where e."tenantId" = targets."tenantId" and e."moduleKey" = targets."moduleKey" and e.status <> 'DISABLED'
  returning e."tenantId", e."moduleKey"
),
added as (
  insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, targets."tenantId", targets."moduleKey", 'DISABLED', 'Not built yet'
    from targets
   where not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = targets."tenantId" and e."moduleKey" = targets."moduleKey")
  returning "tenantId", "moduleKey"
)
insert into "TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", "moduleKey", 'DISABLED', 'Not built yet'
  from (select "tenantId", "moduleKey" from changed union all select "tenantId", "moduleKey" from added) moved;

update "ModuleAccessRequest"
   set status = 'DECLINED', "resolvedAt" = now(), "resolutionNote" = 'This module isn''t built yet.'
 where status = 'PENDING' and "moduleKey" in ('COUNSELING', 'QUALITY_MANAGEMENT', 'DEVOPS_OPS');

-- 2. Voice bots (migration 0142) is not offered at launch: switch it off for every workspace
--    that has never created a bot. Workspaces with a bot (archived ones count) keep it as it is.
with targets as (
  select t.id as "tenantId"
  from "Tenant" t
  where exists (select 1 from "PlatformModule" m where m.key = 'VOICE_BOT')
    and not exists (select 1 from "VoiceBot" b where b."tenantId" = t.id)
),
changed as (
  update "TenantModuleEntitlement" e
     set status = 'DISABLED', reason = 'Voice bots is off by default; no bot had been built', "effectiveAt" = now(), "updatedAt" = now(), "trialEndsAt" = null
    from targets
   where e."tenantId" = targets."tenantId" and e."moduleKey" = 'VOICE_BOT' and e.status <> 'DISABLED'
  returning e."tenantId"
),
added as (
  insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, targets."tenantId", 'VOICE_BOT', 'DISABLED', 'Voice bots is off by default; no bot had been built'
    from targets
   where not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = targets."tenantId" and e."moduleKey" = 'VOICE_BOT')
  returning "tenantId"
)
insert into "TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", 'VOICE_BOT', 'DISABLED', 'Voice bots is off by default; no bot had been built'
  from (select "tenantId" from changed union all select "tenantId" from added) moved;
