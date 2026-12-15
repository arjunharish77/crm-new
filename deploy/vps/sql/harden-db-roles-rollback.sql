-- Phase B B2-5: rollback for harden-db-roles.sql, kept ONLY for a failed B2-6 release. It brings
-- back today's behaviour: the app login is a superuser again and owns the CRM database and every
-- object in it, and PUBLIC gets TEMPORARY/CONNECT and schema USAGE back. Run through
-- `deploy/vps/scripts/harden-db-roles.sh --rollback`, as the admin login (crm_admin), connected to the
-- CRM database. Idempotent; one transaction.
--
-- It doesn't undo the bootstrap rename (crm_app -> crm_bootstrap) or the password change: the new
-- crm_app keeps the password in deploy/vps/.env, so web, worker and ml-service need no env change to
-- come back. Keep the current .env; don't restore the pre-release copy (its crm_app password belonged
-- to the role that is now crm_bootstrap, which can't log in).
\set ON_ERROR_STOP on
\if :{?app_role}
\else
  \set app_role crm_app
\endif
\if :{?owner_role}
\else
  \set owner_role crm_owner
\endif
\if :{?cluster_dbs}
\else
  \set cluster_dbs 'postgres template1'
\endif
\if :{?website_db}
\else
  \set website_db ''
\endif

begin;

select set_config('harden.app_role', :'app_role', true) as a,
       set_config('harden.owner_role', :'owner_role', true) as b,
       set_config('harden.cluster_dbs', :'cluster_dbs', true) as c,
       set_config('harden.website_db', :'website_db', true) as d
\gset harden_ignored_

do $rollback$
declare
  app text := current_setting('harden.app_role');
  owner_name text := current_setting('harden.owner_role');
  db text := current_database();
  other text;
begin
  if not coalesce((select rolsuper from pg_roles where rolname = current_user), false) then
    raise exception 'harden-db-roles-rollback: run this as a superuser (crm_admin), not %', current_user;
  end if;
  if app in (current_user, session_user) or owner_name in (current_user, session_user) then
    raise exception 'harden-db-roles-rollback: connect as the admin login, not %', current_user;
  end if;
  if not exists (select 1 from pg_roles where rolname = app) then
    raise exception 'harden-db-roles-rollback: role % does not exist', app;
  end if;
  execute format('alter role %I superuser bypassrls', app);
  if exists (select 1 from pg_roles where rolname = owner_name) then
    -- The owner isn't the bootstrap role, so REASSIGN works: this database, its schemas and objects.
    execute format('reassign owned by %I to %I', owner_name, app);
  end if;
  execute format('grant temporary, connect on database %I to public', db);
  execute 'grant usage on schema public to public';
  foreach other in array regexp_split_to_array(btrim(current_setting('harden.cluster_dbs')), '\s+') loop
    if other <> '' and exists (select 1 from pg_database where datname = other) then
      execute format('grant connect on database %I to public', other);
    end if;
  end loop;
  if current_setting('harden.website_db') <> '' and exists (select 1 from pg_database where datname = current_setting('harden.website_db')) then
    execute format('grant connect on database %I to public', current_setting('harden.website_db'));
  end if;
end
$rollback$;

commit;
\echo 'harden-db-roles-rollback: committed (the app login is a superuser and owner again)'
