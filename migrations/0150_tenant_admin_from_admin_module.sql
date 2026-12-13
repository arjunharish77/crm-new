-- "All records" stops meaning "workspace admin"; only
-- Role.permissions.modules.admin = 'full' will. Before that:
--   1. All-records roles that never set the Admin module (seeded or scripted before the setting
--      existed) become explicit admins, so nobody who really is an admin loses Settings.
--   2. All-records roles whose Admin module was set to none/read/write are NOT promoted: the
--      person who built them chose "not an admin". That is exactly the escalation SEC-1 closes.
--   3. Lock-out guard: a workspace left with no active admin keeps its active All-records roles
--      as admins.
-- Partner roles are never touched. Idempotent: a second run finds nothing to change.
do $$
declare
  promoted_unset integer := 0;
  promoted_lockout integer := 0;
  no_longer_admin integer := 0;
begin
  update "Role" r
     set permissions = jsonb_set(r.permissions, '{modules}', coalesce(r.permissions -> 'modules', '{}'::jsonb) || '{"admin": "full"}'::jsonb, true),
         "updatedAt" = now()
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(jsonb_typeof(r.permissions -> 'modules'), 'object') = 'object'
     and nullif(r.permissions #>> '{modules,admin}', '') is null;
  get diagnostics promoted_unset = row_count;

  update "Role" r
     set permissions = jsonb_set(r.permissions, '{modules}', coalesce(r.permissions -> 'modules', '{}'::jsonb) || '{"admin": "full"}'::jsonb, true),
         "updatedAt" = now()
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(jsonb_typeof(r.permissions -> 'modules'), 'object') = 'object'
     and coalesce(r.permissions #>> '{modules,admin}', '') <> 'full'
     and exists (
       select 1 from "User" u
        where u."roleId" = r.id and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
     )
     and not exists (
       select 1 from "User" u
         join "Role" ar on ar.id = u."roleId"
        where u."tenantId" = r."tenantId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
          and ar.permissions #>> '{modules,admin}' = 'full'
          and coalesce(ar.permissions ->> 'isPartnerRole', 'false') <> 'true'
     );
  get diagnostics promoted_lockout = row_count;

  select count(*) into no_longer_admin
    from "Role" r
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(r.permissions #>> '{modules,admin}', '') <> 'full';

  raise notice '0150: % role(s) made explicit admins (Admin module was unset); % role(s) kept admin so a workspace is not left without one; % All-records role(s) are no longer admins',
    promoted_unset, promoted_lockout, no_longer_admin;
end $$;
