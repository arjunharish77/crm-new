-- Phase B B2-5: the restricted CRM database login (Communications P0 group 2, decision 3; owner
-- decision D5 = A). Run ONLY through deploy/vps/scripts/harden-db-roles.sh (production, B2-6 runbook
-- docs/runbooks/RESTRICTED_LOGIN_RELEASE.md) or scripts/db-restricted-login-smoke.ts (disposable
-- databases). The smoke runs this exact file. Reviewed line by line before B2-6 (security-critical).
--
-- Connect to the CRM database as a superuser that is NOT the app login (crm_admin), with psql:
--   psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm -v app_role=crm_app ... -f -   (stdin)
-- Passwords never go on a command line: the wrapper sends `\set app_password '...'` and
-- `\set owner_password '...'` on stdin ahead of this file.
--
-- Target state (D5 = A: no superuser, no DDL or ownership, no other-database access, no TEMP; row
-- filtering stays bypassed until phase F):
--   app_role   (crm_app)   LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS, owns
--                          nothing, member of no role. CONNECT on the CRM database; USAGE on schemas
--                          public and auth; SELECT/INSERT/UPDATE/DELETE on every public table (not
--                          UPDATE/DELETE/TRUNCATE on the append-only tables; SchemaMigration: SELECT
--                          only); USAGE/SELECT/UPDATE on
--                          every sequence; EXECUTE on crm_lead_status_category(text,text) and
--                          auth.jwt(); default privileges for what owner_role creates later.
--   owner_role (crm_owner) LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS. Owns
--                          the CRM database, schemas public and auth and every table, view, sequence,
--                          function and type in them (extension members stay with the extension).
--                          Used only by migrations (the `migrate` compose service, .env.db-admin).
--   PUBLIC                 loses TEMPORARY and CONNECT on the CRM database, CONNECT on cluster_dbs
--                          (postgres, template1) and on website_db (re-granted to website_role only),
--                          and CREATE and USAGE on schema public. Nobody gets TEMP back.
--
-- The bootstrap superuser. In the postgres image POSTGRES_USER is the role initdb created (OID 10),
-- and today that is crm_app. PostgreSQL never lets that role lose SUPERUSER ("The bootstrap user must
-- have the SUPERUSER attribute") and refuses REASSIGN OWNED BY it. So when app_role is the bootstrap
-- role, this file renames it to bootstrap_role (crm_bootstrap), makes that NOLOGIN with no password
-- (it keeps owning the system databases), and creates a fresh app_role. Everything that referred to
-- the old role by OID (ownership, grants) stays with crm_bootstrap; the new crm_app starts with
-- exactly the grants below. Ownership is moved object by object, which works for both shapes.
--
-- Idempotent: a second run changes nothing. One transaction: any error leaves everything as it was.
\set ON_ERROR_STOP on
\if :{?app_role}
\else
  \set app_role crm_app
\endif
\if :{?owner_role}
\else
  \set owner_role crm_owner
\endif
\if :{?bootstrap_role}
\else
  \set bootstrap_role crm_bootstrap
\endif
\if :{?cluster_dbs}
\else
  \set cluster_dbs 'postgres template1'
\endif
\if :{?website_db}
\else
  \set website_db ''
\endif
\if :{?website_role}
\else
  \set website_role ''
\endif
\if :{?app_password}
\else
  \set app_password ''
\endif
\if :{?owner_password}
\else
  \set owner_password ''
\endif

begin;
-- Fail fast instead of queueing behind a long-running query (the clients should be stopped anyway).
set local lock_timeout = '10s';

-- Hand the psql variables to the DO blocks (psql doesn't expand variables inside dollar quotes).
-- Transaction-local settings; the passwords themselves are never stored, only whether they're valid.
select set_config('harden.app_role', :'app_role', true) as a,
       set_config('harden.owner_role', :'owner_role', true) as b,
       set_config('harden.bootstrap_role', :'bootstrap_role', true) as c,
       set_config('harden.cluster_dbs', :'cluster_dbs', true) as d,
       set_config('harden.website_db', :'website_db', true) as e,
       set_config('harden.website_role', :'website_role', true) as f,
       set_config('harden.app_password_ok', (:'app_password' ~ '^[A-Za-z0-9._~-]{24,}$' and :'app_password' !~* 'replace-with')::text, true) as g,
       set_config('harden.owner_password_ok', (:'owner_password' ~ '^[A-Za-z0-9._~-]{24,}$' and :'owner_password' !~* 'replace-with' and :'owner_password' <> :'app_password')::text, true) as h
\gset harden_ignored_

-- 1. Preconditions.
do $harden$
declare
  app text := current_setting('harden.app_role');
  owner_name text := current_setting('harden.owner_role');
  boot text := current_setting('harden.bootstrap_role');
  web_db text := current_setting('harden.website_db');
  web_role text := current_setting('harden.website_role');
  name text;
begin
  if not coalesce((select rolsuper from pg_roles where rolname = current_user), false) then
    raise exception 'harden-db-roles: run this as a superuser (POSTGRES_ADMIN_USER, crm_admin), not %', current_user;
  end if;
  foreach name in array array[app, owner_name, boot] loop
    if name !~ '^[a-z_][a-z0-9_]{0,62}$' then
      raise exception 'harden-db-roles: role names must be lower-case identifiers: "%"', name;
    end if;
    if name in (current_user, session_user) then
      raise exception 'harden-db-roles: connected as %, which this file changes; connect as the admin login (crm_admin)', name;
    end if;
  end loop;
  if app = owner_name or app = boot or owner_name = boot then
    raise exception 'harden-db-roles: app_role, owner_role and bootstrap_role must be three different names';
  end if;
  if current_setting('harden.app_password_ok') <> 'true' or current_setting('harden.owner_password_ok') <> 'true' then
    raise exception 'harden-db-roles: app_password and owner_password must be set, differ, not be the env-file placeholders (replace-with-...), and be at least 24 characters of A-Z a-z 0-9 . _ ~ - (they go into connection URLs)';
  end if;
  -- An open session of the app login would keep running with its current rights; after the bootstrap
  -- rename that would be a superuser session (as crm_bootstrap). Stop web, worker and ml-service first.
  -- Client backends only: the logical replication launcher reports the bootstrap superuser as its user.
  if exists (select 1 from pg_stat_activity where usename = app and backend_type = 'client backend' and pid <> pg_backend_pid()) then
    raise exception 'harden-db-roles: % session(s) of % are open (%); stop web, worker and ml-service first',
      (select count(*) from pg_stat_activity where usename = app and backend_type = 'client backend' and pid <> pg_backend_pid()), app,
      (select string_agg(distinct coalesce(nullif(application_name, ''), '?') || '@' || coalesce(host(client_addr), 'local'), ', ') from pg_stat_activity where usename = app and backend_type = 'client backend' and pid <> pg_backend_pid());
  end if;
  -- Settings stored on the role (ALTER ROLE ... SET) stay with the renamed bootstrap role.
  if exists (select 1 from pg_roles where rolname = app and oid = 10)
     and exists (select 1 from pg_db_role_setting where setrole = 10) then
    raise warning 'harden-db-roles: % has per-role settings (%); they stay with % after the rename. Re-apply any the app needs with ALTER ROLE % SET ...',
      app, (select string_agg(array_to_string(setconfig, ', '), '; ') from pg_db_role_setting where setrole = 10), boot, app;
  end if;
  -- Only schemas public and auth are moved to the owner and granted to the app login.
  if exists (select 1 from pg_namespace where nspname !~ '^pg_' and nspname not in ('public', 'auth', 'information_schema')) then
    raise warning 'harden-db-roles: other schemas exist (%); their objects keep their owner and the app login gets no USAGE on them',
      (select string_agg(nspname, ', ' order by nspname) from pg_namespace where nspname !~ '^pg_' and nspname not in ('public', 'auth', 'information_schema'));
  end if;
  if exists (select 1 from pg_roles where rolname = owner_name and oid = 10) then
    raise exception 'harden-db-roles: owner_role % is the bootstrap superuser; choose another name', owner_name;
  end if;
  if exists (select 1 from pg_roles where rolname = app and oid = 10) and exists (select 1 from pg_roles where rolname = boot) then
    raise exception 'harden-db-roles: % is the bootstrap superuser and must be renamed to %, but that role already exists', app, boot;
  end if;
  if web_db <> '' and exists (select 1 from pg_database where datname = web_db) then
    if web_role = '' or not exists (select 1 from pg_roles where rolname = web_role) then
      raise exception 'harden-db-roles: the website database % exists, so website_role must name its existing login (it keeps CONNECT)', web_db;
    end if;
    if web_role in (app, owner_name, boot) then
      raise exception 'harden-db-roles: website_role must be the website''s own login';
    end if;
  end if;
  if current_database() in (web_db) or current_database() = any (regexp_split_to_array(btrim(current_setting('harden.cluster_dbs')), '\s+')) then
    raise exception 'harden-db-roles: connect to the CRM database, not %', current_database();
  end if;
end
$harden$;

-- 2. Roles and their attributes.
do $harden$
declare
  app text := current_setting('harden.app_role');
  owner_name text := current_setting('harden.owner_role');
  boot text := current_setting('harden.bootstrap_role');
  r record;
begin
  if exists (select 1 from pg_roles where rolname = app and oid = 10) then
    execute format('alter role %I rename to %I', app, boot);
    execute format('alter role %I nologin password null', boot);
    raise notice 'harden-db-roles: % was the bootstrap superuser; renamed to % (NOLOGIN, keeps SUPERUSER and the system databases); creating a new %', app, boot, app;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    execute format('create role %I', app);
  end if;
  execute format('alter role %I login nosuperuser nocreatedb nocreaterole noreplication bypassrls inherit connection limit -1', app);
  if not exists (select 1 from pg_roles where rolname = owner_name) then
    execute format('create role %I', owner_name);
  end if;
  execute format('alter role %I login nosuperuser nocreatedb nocreaterole noreplication nobypassrls inherit connection limit -1', owner_name);
  -- No memberships: the app login can't SET ROLE to the owner (or anything else), and nobody but a
  -- superuser can act as the owner.
  for r in
    select g.rolname as granted, m.rolname as member
    from pg_auth_members am
    join pg_roles g on g.oid = am.roleid
    join pg_roles m on m.oid = am.member
    where m.rolname in (app, owner_name) or g.rolname in (app, owner_name)
  loop
    execute format('revoke %I from %I cascade', r.granted, r.member);
  end loop;
end
$harden$;

-- Terse errors here, so psql never prints the statement text (with the password) as error context.
\set VERBOSITY terse
alter role :"app_role" with password :'app_password';
alter role :"owner_role" with password :'owner_password';
\set VERBOSITY default

-- 3. Ownership: the CRM database, schemas public and auth, and every object in them.
do $harden$
declare
  owner_name text := current_setting('harden.owner_role');
  owner_oid oid := (select oid from pg_roles where rolname = current_setting('harden.owner_role'));
  app text := current_setting('harden.app_role');
  r record;
  moved integer := 0;
begin
  if (select datdba from pg_database where datname = current_database()) <> owner_oid then
    execute format('alter database %I owner to %I', current_database(), owner_name);
  end if;
  for r in select nspname from pg_namespace where nspname in ('public', 'auth') and nspowner <> owner_oid loop
    execute format('alter schema %I owner to %I', r.nspname, owner_name);
  end loop;
  -- Tables first (their owned and identity sequences and indexes follow), then the rest.
  for r in
    select c.relkind, format('%I.%I', n.nspname, c.relname) as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('public', 'auth')
      and c.relkind in ('r', 'p', 'f', 'v', 'm', 'S', 'c')
      and c.relowner <> owner_oid
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      and not (c.relkind = 'S' and exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a', 'i')))
    order by case c.relkind when 'r' then 0 when 'p' then 0 when 'f' then 0 else 1 end, 2
  loop
    execute format('alter %s %s owner to %I',
      case r.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'c' then 'type' when 'f' then 'foreign table' else 'table' end,
      r.name, owner_name);
    moved := moved + 1;
  end loop;
  for r in
    select p.prokind, p.oid::regprocedure::text as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'auth')
      and p.proowner <> owner_oid
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    execute format('alter %s %s owner to %I', case r.prokind when 'a' then 'aggregate' when 'p' then 'procedure' else 'function' end, r.signature, owner_name);
    moved := moved + 1;
  end loop;
  for r in
    select t.typtype, format('%I.%I', n.nspname, t.typname) as name
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname in ('public', 'auth')
      and t.typtype in ('e', 'd', 'r')
      and t.typowner <> owner_oid
      and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e')
  loop
    execute format('alter %s %s owner to %I', case r.typtype when 'd' then 'domain' else 'type' end, r.name, owner_name);
    moved := moved + 1;
  end loop;
  -- Anything else the app login still owns in this database (and any database it owns). After the
  -- bootstrap rename the new app login owns nothing and this is a no-op.
  execute format('reassign owned by %I to %I', app, owner_name);
  -- Default privileges the app login set for its own future objects (the migration runner did this
  -- while it ran as the app login). Inert once it can't create anything; removed so it owns nothing.
  -- A per-schema entry disappears when its ACL is empty.
  for r in
    select distinct d.defaclnamespace::regnamespace::text as nsp, d.defaclobjtype as objtype,
           case when x.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(x.grantee)) end as grantee
    from pg_default_acl d cross join lateral aclexplode(d.defaclacl) x
    where d.defaclrole = (select oid from pg_roles where rolname = app) and d.defaclnamespace <> 0
  loop
    execute format('alter default privileges for role %I in schema %s revoke all on %s from %s', app, r.nsp,
      case r.objtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' else 'schemas' end,
      r.grantee);
  end loop;
  raise notice 'harden-db-roles: % objects moved to %', moved, owner_name;
end
$harden$;

-- 4. Grants for the app login, the append-only exceptions and default privileges.
do $harden$
declare
  app text := current_setting('harden.app_role');
  owner_name text := current_setting('harden.owner_role');
  db text := current_database();
  t text;
  s text;
begin
  execute format('revoke all on database %I from public', db);
  execute format('revoke all on database %I from %I', db, app);
  execute format('grant connect on database %I to %I', db, app);
  foreach s in array array['public', 'auth'] loop
    if to_regnamespace(s) is not null then
      execute format('revoke all on schema %I from public', s);
      execute format('revoke all on schema %I from %I', s, app);
      execute format('grant usage on schema %I to %I', s, app);
    end if;
  end loop;
  execute format('revoke all on all tables in schema public from %I', app);
  execute format('grant select, insert, update, delete on all tables in schema public to %I', app);
  -- Append-only tables: insert and read only (their triggers refuse changes anyway). Keep this list in
  -- step with APPEND_ONLY_TABLES in scripts/db-migrate-local.js (tests/append-only-lists.test.ts checks).
  foreach t in array array['PlatformAuditLog', 'SecretAccess', 'CommunicationCreditEntry', 'MarketingCampaignVersion', 'MarketingCampaignVariant', 'CommunicationConsentEvent', 'CommunicationPurposeBasisChange', 'MarketingCampaignAudienceDefinition', 'MarketingCampaignAudienceSnapshotMember', 'MarketingCampaignAudienceExclusion', 'CommunicationSendingStateEvent', 'MarketingCampaignRunEvent', 'LeadContactFlagChange', 'CommunicationLinkCatalogue', 'CommunicationRoutingRuleVersion', 'CommunicationDomainCheck', 'CommissionLedger', 'GamificationPointsLedger', 'PortalPaymentLedger', 'PortalReceipt'] loop
    if to_regclass(format('public.%I', t)) is not null then
      -- P3E-F1: the owner keeps its full rights (FK checks run as the owner with FOR KEY SHARE, which
      -- needs UPDATE); a bootstrap that once revoked them from the owning app login is repaired here.
      execute format('grant select, insert, update, delete, truncate, references, trigger on public.%I to %I', t, owner_name);
      execute format('revoke update, delete, truncate on public.%I from %I', t, app);
    end if;
  end loop;
  -- The migration ledger: the app reads it (platform admin schema status), only migrations write it.
  if to_regclass('public."SchemaMigration"') is not null then
    execute format('revoke insert, update, delete on public."SchemaMigration" from %I', app);
  end if;
  execute format('revoke all on all sequences in schema public from %I', app);
  execute format('grant usage, select, update on all sequences in schema public to %I', app);
  -- Functions keep the EXECUTE rules the migrations set (PUBLIC by default; 0167 and 0169 revoked
  -- some on purpose). The two the app calls are granted explicitly as well.
  if to_regprocedure('public.crm_lead_status_category(text,text)') is not null then
    execute format('grant execute on function public.crm_lead_status_category(text,text) to %I', app);
  end if;
  if to_regprocedure('auth.jwt()') is not null then
    execute format('grant execute on function auth.jwt() to %I', app);
  end if;
  -- Tables and sequences the owner creates in later migrations.
  execute format('alter default privileges for role %I in schema public grant select, insert, update, delete on tables to %I', owner_name, app);
  execute format('alter default privileges for role %I in schema public grant usage, select, update on sequences to %I', owner_name, app);
end
$harden$;

-- 5. Other databases: the app login (and PUBLIC) can't connect to them.
do $harden$
declare
  app text := current_setting('harden.app_role');
  web_db text := current_setting('harden.website_db');
  web_role text := current_setting('harden.website_role');
  db text;
begin
  foreach db in array regexp_split_to_array(btrim(current_setting('harden.cluster_dbs')), '\s+') loop
    if db <> '' and exists (select 1 from pg_database where datname = db) then
      execute format('revoke connect on database %I from public', db);
      execute format('revoke all on database %I from %I', db, app);
    end if;
  end loop;
  if web_db <> '' and exists (select 1 from pg_database where datname = web_db) then
    execute format('grant connect on database %I to %I', web_db, web_role);
    execute format('revoke connect on database %I from public', web_db);
    execute format('revoke all on database %I from %I', web_db, app);
  end if;
end
$harden$;

commit;
\echo 'harden-db-roles: committed'
