-- Communications P1 WP-2: read-only report on the communications service database role. Changes nothing.
-- Connect to the CRM database as a superuser (crm_admin; it reads pg_authid for "has a password"):
--   psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm [-v service_role=comm_service] [-v app_role=crm_app] -f comm-service-role-check.sql
-- The last line is READY when every check passes, otherwise NOT READY. Lines starting with "info"
-- are facts that don't decide the verdict (the login itself is the operator's last step).
\set ON_ERROR_STOP on
\set QUIET on
\if :{?service_role}
\else
  \set service_role comm_service
\endif
\if :{?app_role}
\else
  \set app_role crm_app
\endif
\pset footer off
\pset tuples_only on
\pset format unaligned

select exists (select 1 from pg_roles where rolname = :'service_role') as service_exists,
       to_regnamespace('comm') is not null as comm_exists
\gset

\if :service_exists
\if :comm_exists
with svc as (select * from pg_authid where rolname = :'service_role'),
     mig as (select relowner as oid from pg_class where oid = 'public."SchemaMigration"'::regclass),
     comm_tables as (select c.oid, c.relname from pg_class c where c.relnamespace = 'comm'::regnamespace and c.relkind in ('r', 'p')),
     intake as (select * from comm_tables where relname in ('attempt', 'attempt_result', 'provider_event_inbox')),
     expected(relname, privilege, allowed) as (values
       ('attempt', 'SELECT', true), ('attempt', 'INSERT', true),
       ('attempt_result', 'SELECT', true), ('attempt_result', 'INSERT', true),
       ('provider_event_inbox', 'SELECT', true), ('provider_event_inbox', 'INSERT', true),
       ('service_heartbeat', 'SELECT', true), ('service_heartbeat', 'INSERT', true)
     ),
     checks(n, name, ok) as (values
  (1, 'service role ' || :'service_role' || ' exists and is not a superuser and has no CREATEDB, CREATEROLE, BYPASSRLS or REPLICATION',
      (select not (rolsuper or rolcreatedb or rolcreaterole or rolbypassrls or rolreplication) from svc)),
  (2, 'service role is NOINHERIT', (select not rolinherit from svc)),
  (3, 'service role is a member of no role and has no members',
      not exists (select 1 from pg_auth_members m where m.member = (select oid from svc) or m.roleid = (select oid from svc))),
  (4, 'service role owns no object and no database',
      not exists (select 1 from pg_shdepend s where s.refclassid = 'pg_authid'::regclass and s.refobjid = (select oid from svc) and s.deptype = 'o')
      and not exists (select 1 from pg_database d where d.datdba = (select oid from svc))),
  (5, 'schema comm and every object in it belong to the migration owner (the owner of SchemaMigration)',
      (select nspowner from pg_namespace where nspname = 'comm') = (select oid from mig)
      and not exists (select 1 from pg_class c where c.relnamespace = 'comm'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and c.relowner <> (select oid from mig))
      and not exists (select 1 from pg_proc p where p.pronamespace = 'comm'::regnamespace and p.proowner <> (select oid from mig))),
  (6, 'service role has CONNECT on this database and USAGE (no CREATE) on schema comm',
      has_database_privilege(:'service_role', current_database(), 'CONNECT')
      and has_schema_privilege(:'service_role', 'comm', 'USAGE') and not has_schema_privilege(:'service_role', 'comm', 'CREATE')),
  (7, 'service role has exactly SELECT and INSERT on attempt, attempt_result, provider_event_inbox and service_heartbeat',
      not exists (select 1 from expected e join comm_tables t using (relname) where not has_table_privilege(:'service_role', t.oid, e.privilege))
      and not exists (
        select 1 from comm_tables t cross join unnest(array['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(privilege)
        where has_table_privilege(:'service_role', t.oid, p.privilege))),
  (8, 'service role may UPDATE only seenAt, queueAgesMs and version of service_heartbeat',
      has_column_privilege(:'service_role', 'comm.service_heartbeat', 'seenAt', 'UPDATE')
      and has_column_privilege(:'service_role', 'comm.service_heartbeat', 'queueAgesMs', 'UPDATE')
      and has_column_privilege(:'service_role', 'comm.service_heartbeat', 'version', 'UPDATE')
      and not has_column_privilege(:'service_role', 'comm.service_heartbeat', 'worker', 'UPDATE')
      and not has_column_privilege(:'service_role', 'comm.service_heartbeat', 'dbRole', 'UPDATE')
      and not exists (select 1 from intake t cross join pg_attribute a where a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
                      and has_column_privilege(:'service_role', t.oid, a.attnum, 'UPDATE'))),
  (9, 'service role has no privilege on any relation outside schema comm (system catalogs excepted)',
      not exists (
        select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p(privilege)
        where n.nspname not in ('comm', 'pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast' and c.relkind in ('r', 'p', 'v', 'm', 'f')
          and has_table_privilege(:'service_role', c.oid, p.privilege))
      and not exists (
        select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname not in ('pg_catalog', 'information_schema') and c.relkind = 'S'
          and (has_sequence_privilege(:'service_role', c.oid, 'USAGE') or has_sequence_privilege(:'service_role', c.oid, 'UPDATE')))),
  (10, 'service role has CREATE in no schema and on no database',
      not exists (select 1 from pg_namespace n where n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and has_schema_privilege(:'service_role', n.oid, 'CREATE'))
      and not has_database_privilege(:'service_role', current_database(), 'CREATE')),
  (11, 'service role can execute no function in schemas comm and public (beyond what PUBLIC is granted by the migrations)',
      not exists (select 1 from pg_proc p where p.pronamespace in ('comm'::regnamespace, 'public'::regnamespace)
                  and p.proname like 'comm\_%' and has_function_privilege(:'service_role', p.oid, 'EXECUTE'))
      and not exists (select 1 from pg_proc p where p.pronamespace = 'comm'::regnamespace and has_function_privilege(:'service_role', p.oid, 'EXECUTE'))),
  (12, 'every comm table has row security enabled and FORCED',
      not exists (select 1 from comm_tables t join pg_class c on c.oid = t.oid where not (c.relrowsecurity and c.relforcerowsecurity))),
  (13, 'no UPDATE, DELETE or ALL policy on comm tables except UPDATE on service_heartbeat',
      not exists (select 1 from pg_policies p where p.schemaname = 'comm'
                  and (p.cmd in ('DELETE', 'ALL') or (p.cmd = 'UPDATE' and p.tablename <> 'service_heartbeat')))),
  (14, 'append-only triggers are ENABLE ALWAYS on attempt, attempt_result and provider_event_inbox',
      (select count(*) from pg_trigger g join intake t on t.oid = g.tgrelid where g.tgname in ('comm_no_change', 'comm_no_truncate', 'comm_stamp') and g.tgenabled = 'A') = 9),
  (15, 'CRM login ' || :'app_role' || ' can read every comm table (USAGE on comm, SELECT), or is a superuser/the owner',
      not exists (select 1 from pg_roles where rolname = :'app_role')
      or (select rolsuper from pg_roles where rolname = :'app_role')
      or ((select nspowner from pg_namespace where nspname = 'comm') = (select oid from pg_roles where rolname = :'app_role'))
      or (has_schema_privilege(:'app_role', 'comm', 'USAGE')
          and not exists (select 1 from comm_tables t where not has_table_privilege(:'app_role', t.oid, 'SELECT')))),
  (16, 'CRM login has no write on comm tables', not exists (select 1 from pg_roles where rolname = :'app_role')
      or (select rolsuper from pg_roles where rolname = :'app_role')
      or ((select nspowner from pg_namespace where nspname = 'comm') = (select oid from pg_roles where rolname = :'app_role'))
      or not exists (select 1 from comm_tables t cross join unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p(privilege)
                     where has_table_privilege(:'app_role', t.oid, p.privilege))),
  (17, 'service role has no access to the platform tables (PlatformMessageIntent, PlatformEmailSuppression, PlatformCommunicationSettings, CommunicationEventProjection, CommServiceNonce)',
      not exists (select 1 from unnest(array['PlatformMessageIntent', 'PlatformEmailSuppression', 'PlatformCommunicationSettings', 'CommunicationEventProjection', 'CommServiceNonce']) t(name)
                  where to_regclass(format('public.%I', t.name)) is not null
                    and has_table_privilege(:'service_role', to_regclass(format('public.%I', t.name)), 'SELECT,INSERT,UPDATE,DELETE'))),
  (18, 'when the login is enabled it has a password and a connection limit (1-50)',
      (select not rolcanlogin or (rolpassword is not null and rolconnlimit between 1 and 50) from svc)),
  -- Review M-3 (migration 0183). The body is pinned (md5 of prosrc, asserted against the migration by
  -- tests/comm-0183-attempt-fence.test.ts): the migration owner could replace it (review I-3), and a
  -- replaced fence must show up here. The owner must read both message tables past row security, or
  -- the fence refuses every attempt (sending stops; the service's readiness reports it too).
  (19, 'claim fence on comm.attempt (0183): BEFORE INSERT row trigger comm_claim_fence, ENABLE ALWAYS, function comm.attempt_claim_fence() SECURITY DEFINER with search_path pg_catalog, pg_temp, unchanged body, not executable by PUBLIC or the service role, owner reads PlatformMessageIntent and CommunicationOutbox past row security',
      exists (
        select 1 from pg_trigger g join pg_proc p on p.oid = g.tgfoid join pg_roles o on o.oid = p.proowner
        where g.tgrelid = 'comm.attempt'::regclass and g.tgname = 'comm_claim_fence' and not g.tgisinternal
          and g.tgenabled = 'A' and (g.tgtype::int & 7) = 7
          and p.oid = to_regprocedure('comm.attempt_claim_fence()') and p.prosecdef
          and coalesce(p.proconfig, '{}'::text[]) = array['search_path=pg_catalog, pg_temp']::text[]
          and md5(p.prosrc) = '0e1c548632d303962844056e10df076a'
          and not has_function_privilege('public', p.oid, 'EXECUTE')
          and not has_function_privilege(:'service_role', p.oid, 'EXECUTE')
          and (select count(*) = 2 and bool_and((o.rolsuper or o.rolbypassrls or (pg_has_role(p.proowner, t.relowner, 'USAGE') and not t.relforcerowsecurity))
                                                and has_table_privilege(p.proowner, t.oid, 'SELECT') and has_table_privilege(p.proowner, t.oid, 'UPDATE'))
               from pg_class t where t.oid in ('public."PlatformMessageIntent"'::regclass, 'public."CommunicationOutbox"'::regclass))))
)
select line from (
  select n, (case when ok then 'ok    ' else 'FAIL  ' end) || name as line from checks
  union all
  select 900, 'info  login: ' || case when rolcanlogin then 'ENABLED' else 'not enabled (NOLOGIN)' end
              || ', password: ' || case when rolpassword is null then 'not set' else 'set' end
              || ', connection limit: ' || rolconnlimit from svc
  union all
  select 901, 'info  TEMPORARY on this database: ' || case when has_database_privilege(:'service_role', current_database(), 'TEMP')
              then 'yes (PUBLIC default; removed by the restricted-login release, G2 section 3)' else 'no' end
  union all
  select 902, 'info  USAGE on schema public: ' || case when has_schema_privilege(:'service_role', 'public', 'USAGE')
              then 'yes (PUBLIC default; no table grant, see check 9)' else 'no' end
  union all
  select 1000, case when bool_and(coalesce(ok, false)) then 'READY' else 'NOT READY' end from checks
) report order by n;
\else
\echo 'info  schema comm is not migrated yet (migration 0172); the role exists and gets its grants when it runs'
\echo 'NOT READY'
\endif
\else
\echo 'FAIL  service role' :'service_role' 'does not exist: run deploy/vps/scripts/comm-service-role.sh'
\echo 'NOT READY'
\endif
