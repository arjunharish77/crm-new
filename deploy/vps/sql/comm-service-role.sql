-- Communications P1 WP-2: the communications service database role (G2 design §3; owner decision:
-- the role is NOT created by a migration). Run ONLY through deploy/vps/scripts/comm-service-role.sh
-- (production) or the disposable-database checks (scripts/lib/comm-service-db-probe.ts and
-- scripts/comm-p1-migration-roles-smoke.ts run this exact file). Idempotent; one transaction.
--
-- Connect to the CRM database as a superuser that is NOT one of the CRM logins (crm_admin; before the
-- restricted-login release the superuser crm_app also works), with psql:
--   psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm [-v service_role=comm_service] [-v app_role=crm_app] -f -
--
-- What it does:
--   1. Creates service_role (default comm_service) if absent: NOLOGIN NOSUPERUSER NOCREATEDB
--      NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION, member of nothing. If it exists, it forces
--      those attributes again, removes every membership in either direction and per-role settings,
--      and keeps LOGIN, the password and the connection limit exactly as the operator set them.
--   2. When schema `comm` exists: makes the migration owner (the owner of public."SchemaMigration":
--      crm_app before the restricted-login release, crm_owner after it) own `comm` and everything in
--      it. Needed once after the restricted-login release on the production (bootstrap) shape, where
--      harden-db-roles.sql moves only schemas public/auth and `comm` would stay with crm_bootstrap.
--   3. When schema `comm` exists: applies the grants from the migrations' single source,
--      public.comm_admin_grant_service_role(service_role), and the CRM read grant,
--      public.comm_admin_grant_crm_reader(app_role). When it doesn't exist yet, the migration applies
--      them when it runs (it calls the same functions when the roles exist).
--
-- What it never does: set LOGIN, a password or a connection limit. No secret is in this file, in its
-- arguments or in its output. The operator enables the login afterwards (comm-service-role.sh
-- --enable-login), which uses psql's \password (the password is typed at a prompt and sent as a SCRAM
-- verifier, never as text on a command line, in a file or in the server log).
\set ON_ERROR_STOP on
\if :{?service_role}
\else
  \set service_role comm_service
\endif
\if :{?app_role}
\else
  \set app_role crm_app
\endif

begin;
set local lock_timeout = '10s';

select set_config('commrole.service_role', :'service_role', true) as a,
       set_config('commrole.app_role', :'app_role', true) as b
\gset commrole_ignored_

-- 1. Preconditions.
do $comm$
declare
  svc text := current_setting('commrole.service_role');
  app text := current_setting('commrole.app_role');
begin
  if not coalesce((select rolsuper from pg_roles where rolname = current_user), false) then
    raise exception 'comm-service-role: run this as a superuser (POSTGRES_ADMIN_USER, crm_admin), not %', current_user;
  end if;
  if svc !~ '^[a-z_][a-z0-9_]{0,62}$' or app !~ '^[a-z_][a-z0-9_]{0,62}$' then
    raise exception 'comm-service-role: role names must be lower-case identifiers';
  end if;
  if svc in (current_user::text, session_user::text, app, 'crm_app', 'crm_owner', 'crm_admin', 'crm_bootstrap', 'postgres', 'public') then
    raise exception 'comm-service-role: "%" can''t be the communications service role', svc;
  end if;
  if current_database() in ('postgres', 'template0', 'template1') then
    raise exception 'comm-service-role: connect to the CRM database, not %', current_database();
  end if;
  if to_regclass('public."SchemaMigration"') is null then
    raise exception 'comm-service-role: % has no migration ledger; is this the CRM database?', current_database();
  end if;
  if exists (select 1 from pg_roles where rolname = svc and oid = 10) then
    raise exception 'comm-service-role: "%" is the bootstrap superuser', svc;
  end if;
end
$comm$;

-- 2. The role and its attributes. LOGIN, password and connection limit are left alone.
do $comm$
declare
  svc text := current_setting('commrole.service_role');
  r record;
begin
  if not exists (select 1 from pg_roles where rolname = svc) then
    execute format('create role %I nologin nosuperuser nocreatedb nocreaterole nobypassrls noinherit noreplication', svc);
    raise notice 'comm-service-role: created % (NOLOGIN; enable the login with comm-service-role.sh --enable-login)', svc;
  end if;
  execute format('alter role %I nosuperuser nocreatedb nocreaterole nobypassrls noinherit noreplication', svc);
  execute format('alter role %I reset all', svc);
  for r in
    select g.rolname as granted, m.rolname as member
    from pg_auth_members am
    join pg_roles g on g.oid = am.roleid
    join pg_roles m on m.oid = am.member
    where m.rolname = svc or g.rolname = svc
  loop
    execute format('revoke %I from %I cascade', r.granted, r.member);
    raise notice 'comm-service-role: removed membership % -> %', r.member, r.granted;
  end loop;
end
$comm$;

-- 3. Ownership of schema comm follows the migration owner (no-op when it already does).
do $comm$
declare
  target oid := (select relowner from pg_class where oid = 'public."SchemaMigration"'::regclass);
  target_name text := (select rolname from pg_roles where oid = (select relowner from pg_class where oid = 'public."SchemaMigration"'::regclass));
  svc text := current_setting('commrole.service_role');
  r record;
  moved integer := 0;
begin
  if to_regnamespace('comm') is null then
    return;
  end if;
  if target_name = svc then
    raise exception 'comm-service-role: the migration ledger is owned by %, the service role; repair ownership first', svc;
  end if;
  if (select nspowner from pg_namespace where nspname = 'comm') <> target then
    execute format('alter schema comm owner to %I', target_name);
    moved := moved + 1;
  end if;
  for r in
    select c.relkind, format('comm.%I', c.relname) as name
    from pg_class c
    where c.relnamespace = 'comm'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and c.relowner <> target
      and not (c.relkind = 'S' and exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i')))
    order by case when c.relkind in ('r', 'p') then 0 else 1 end, 2
  loop
    execute format('alter %s %s owner to %I',
      case r.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end,
      r.name, target_name);
    moved := moved + 1;
  end loop;
  for r in
    select p.oid::regprocedure::text as signature from pg_proc p
    where p.pronamespace = 'comm'::regnamespace and p.proowner <> target
  loop
    execute format('alter function %s owner to %I', r.signature, target_name);
    moved := moved + 1;
  end loop;
  if moved > 0 then
    raise notice 'comm-service-role: % object(s) in schema comm now owned by % (the migration owner)', moved, target_name;
  end if;
end
$comm$;

-- 4. Grants, from the migrations' single source.
-- Review I-3 (2026-12-13): the two grant functions live in schema public, which the migration owner
-- (crm_owner after the restricted-login release, a NOSUPERUSER login) owns and could redefine. They
-- are therefore run AS the migration owner (SET LOCAL ROLE), never with this script's superuser
-- rights: the owner owns schema comm, its tables and the database, so it holds every grant the
-- functions make; a redefined body can do no more than the owner already can.
do $comm$
declare
  svc text := current_setting('commrole.service_role');
  app text := current_setting('commrole.app_role');
  owner_name text := (select rolname from pg_roles where oid = (select relowner from pg_class where oid = 'public."SchemaMigration"'::regclass));
begin
  if to_regnamespace('comm') is null or to_regprocedure('public.comm_admin_grant_service_role(text)') is null then
    raise notice 'comm-service-role: schema comm is not migrated yet; the migration grants % when it runs', svc;
    return;
  end if;
  if owner_name is null or owner_name = svc then
    raise exception 'comm-service-role: unexpected migration owner %; repair ownership first', coalesce(owner_name, '(none)');
  end if;
  execute format('set local role %I', owner_name);
  perform public.comm_admin_grant_service_role(svc);
  if exists (select 1 from pg_roles where rolname = app) then
    perform public.comm_admin_grant_crm_reader(app);
  else
    raise notice 'comm-service-role: CRM login % does not exist; no read grant applied', app;
  end if;
  reset role;
end
$comm$;

commit;
\echo 'comm-service-role: committed'
