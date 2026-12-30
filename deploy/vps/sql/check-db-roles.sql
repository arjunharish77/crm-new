-- Phase B B2-5: read-only report on the CRM database roles and grants. Changes nothing.
-- Connect to the CRM database as a superuser (crm_admin, or crm_app before the release; it reads pg_authid):
--   psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm -v app_role=crm_app -v owner_role=crm_owner -v admin_role=crm_admin -f check-db-roles.sql
-- The last line is HARDENED when every check passes (the target state in harden-db-roles.sql),
-- otherwise NOT HARDENED. Before the release, NOT HARDENED is expected.
\set ON_ERROR_STOP on
\set QUIET on
-- ignore_dbs (test harnesses only; empty in production): comma-separated databases that existed on the
-- test server before the check, left out of check 17. Never pass it on the VPS.
\if :{?ignore_dbs}
\else
  \set ignore_dbs ''
\endif
\if :{?app_role}
\else
  \set app_role crm_app
\endif
\if :{?owner_role}
\else
  \set owner_role crm_owner
\endif
\if :{?admin_role}
\else
  \set admin_role crm_admin
\endif
\pset footer off
\pset null '-'

\echo '== roles (excluding pg_*)'
select rolname, rolsuper as super, rolbypassrls as bypassrls, rolcreaterole as createrole, rolcreatedb as createdb,
       rolreplication as replication, rolcanlogin as login, oid = 10 as bootstrap,
       (select string_agg(g.rolname, ',' order by g.rolname) from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid) as member_of
from pg_roles r where rolname !~ '^pg_' order by 1;

\echo '== owners of objects in schemas public and auth (this database; extension members excluded)'
select pg_get_userbyid(owner) as owner, kind, count(*) as objects
from (
  select n.nspowner as owner, 'schema' as kind from pg_namespace n where n.nspname in ('public', 'auth')
  union all
  select c.relowner, 'relation' from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p', 'f', 'v', 'm', 'S', 'c')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
  union all
  select p.proowner, 'function' from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'auth')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
) objects group by 1, 2 order by 1, 2;

\echo '== databases'
select datname, pg_get_userbyid(datdba) as owner, datallowconn as allow_conn, datacl from pg_database order by 1;

\echo '== schemas'
select nspname, pg_get_userbyid(nspowner) as owner, nspacl from pg_namespace where nspname in ('public', 'auth') order by 1;

\echo '== PUBLIC defaults'
select has_database_privilege('public', current_database(), 'TEMP') as public_temp,
       has_database_privilege('public', current_database(), 'CONNECT') as public_connect,
       has_schema_privilege('public', 'public', 'CREATE') as public_create,
       has_schema_privilege('public', 'public', 'USAGE') as public_usage;

\echo '== other databases the app login can connect to (should be none; scratch restores get PUBLIC CONNECT by default)'
select d.datname from pg_database d
where d.datname <> current_database() and d.datallowconn
  and d.datname <> all(string_to_array(:'ignore_dbs', ','))
  and exists (select 1 from pg_roles where rolname = :'app_role') and has_database_privilege(:'app_role', d.oid, 'CONNECT')
order by 1;

select exists (select 1 from pg_roles where rolname = :'app_role') as check_app_exists,
       exists (select 1 from pg_roles where rolname = :'owner_role') as check_owner_exists
\gset

\echo '== checks'
\pset tuples_only on
\pset format unaligned
\if :check_app_exists
\if :check_owner_exists
with app as (select * from pg_roles where rolname = :'app_role'),
     own as (select * from pg_roles where rolname = :'owner_role'),
     append_only(name) as (values ('PlatformAuditLog'), ('SecretAccess'), ('CommunicationCreditEntry'), ('MarketingCampaignVersion'), ('MarketingCampaignVariant'), ('CommunicationConsentEvent'), ('CommunicationPurposeBasisChange'), ('MarketingCampaignAudienceDefinition'), ('MarketingCampaignAudienceSnapshotMember'), ('MarketingCampaignAudienceExclusion'), ('CommunicationSendingStateEvent'), ('MarketingCampaignRunEvent'), ('LeadContactFlagChange'), ('CommunicationLinkCatalogue'), ('CommunicationRoutingRuleVersion'), ('CommunicationDomainCheck'), ('CommissionLedger'), ('GamificationPointsLedger'), ('PortalPaymentLedger'), ('PortalReceipt')),
     public_tables as (
       select c.oid, c.relname, c.relname in (select name from append_only) as append_only, c.relname = 'SchemaMigration' as read_only
       from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
     ),
     checks(n, name, ok) as (values
  (1, 'app login exists, can log in, is not a superuser', (select rolcanlogin and not rolsuper from app)),
  (2, 'app login has no CREATEDB, CREATEROLE or REPLICATION', (select not (rolcreatedb or rolcreaterole or rolreplication) from app)),
  (3, 'app login keeps BYPASSRLS (row filtering stays bypassed until phase F, D5)', (select rolbypassrls from app)),
  (4, 'app login is a member of no role', not exists (select 1 from pg_auth_members m where m.member = (select oid from app))),
  (5, 'nobody is a member of the owner role', not exists (select 1 from pg_auth_members m where m.roleid = (select oid from own))),
  (6, 'owner login is not a superuser and has no BYPASSRLS, CREATEDB or CREATEROLE', (select not (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole) from own)),
  (7, 'app login owns no object and no database', not exists (select 1 from pg_shdepend s where s.refclassid = 'pg_authid'::regclass and s.refobjid = (select oid from app) and s.deptype = 'o')
                                                   and not exists (select 1 from pg_database d where d.datdba = (select oid from app))),
  (8, 'owner owns this database and schemas public and auth', (select datdba from pg_database where datname = current_database()) = (select oid from own)
                                                   and not exists (select 1 from pg_namespace where nspname in ('public', 'auth') and nspowner <> (select oid from own))),
  (9, 'owner owns every relation and function in public and auth', not exists (
        select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'auth') and c.relkind in ('r', 'p', 'f', 'v', 'm', 'S', 'c') and c.relowner <> (select oid from own)
          and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'))
      and not exists (
        select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'auth') and p.proowner <> (select oid from own)
          and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'))),
  (10, 'PUBLIC has no TEMPORARY and no CONNECT on this database', not has_database_privilege('public', current_database(), 'TEMP')
                                                   and not has_database_privilege('public', current_database(), 'CONNECT')),
  (11, 'PUBLIC has no CREATE or USAGE on schema public', not has_schema_privilege('public', 'public', 'CREATE') and not has_schema_privilege('public', 'public', 'USAGE')),
  (12, 'app login has CONNECT but no TEMPORARY or CREATE on this database', has_database_privilege(:'app_role', current_database(), 'CONNECT')
                                                   and not has_database_privilege(:'app_role', current_database(), 'TEMP')
                                                   and not has_database_privilege(:'app_role', current_database(), 'CREATE')),
  (13, 'app login has USAGE but no CREATE on schemas public and auth', has_schema_privilege(:'app_role', 'public', 'USAGE') and not has_schema_privilege(:'app_role', 'public', 'CREATE')
                                                   and (to_regnamespace('auth') is null or (has_schema_privilege(:'app_role', 'auth', 'USAGE') and not has_schema_privilege(:'app_role', 'auth', 'CREATE')))),
  (14, 'app login can SELECT, INSERT, UPDATE and DELETE every public table (append-only: SELECT and INSERT; SchemaMigration: SELECT)', not exists (
        select 1 from public_tables t
        where not has_table_privilege(:'app_role', t.oid, 'SELECT')
           or (not t.read_only and not has_table_privilege(:'app_role', t.oid, 'INSERT'))
           or (not t.append_only and not t.read_only and (not has_table_privilege(:'app_role', t.oid, 'UPDATE') or not has_table_privilege(:'app_role', t.oid, 'DELETE'))))),
  (15, 'app login has no UPDATE/DELETE on append-only tables, no write on SchemaMigration, no TRUNCATE anywhere', not exists (
        select 1 from public_tables t
        where has_table_privilege(:'app_role', t.oid, 'TRUNCATE')
           or ((t.append_only or t.read_only) and (has_table_privilege(:'app_role', t.oid, 'UPDATE') or has_table_privilege(:'app_role', t.oid, 'DELETE')))
           or (t.read_only and has_table_privilege(:'app_role', t.oid, 'INSERT')))),
  (16, 'app login can use every public sequence', not exists (
        select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
          and not (has_sequence_privilege(:'app_role', c.oid, 'USAGE') and has_sequence_privilege(:'app_role', c.oid, 'UPDATE')))),
  (17, 'app login can connect to no other database', not exists (
        select 1 from pg_database d where d.datname <> current_database() and d.datallowconn and d.datname <> all(string_to_array(:'ignore_dbs', ',')) and has_database_privilege(:'app_role', d.oid, 'CONNECT'))),
  (18, 'tables the owner creates later are granted to the app login (default privileges)', exists (
        select 1 from pg_default_acl a where a.defaclrole = (select oid from own) and a.defaclnamespace = 'public'::regnamespace and a.defaclobjtype = 'r'
          and exists (select 1 from aclexplode(a.defaclacl) x where x.grantee = (select oid from app) and x.privilege_type = 'INSERT'))),
  (20, 'owner keeps SELECT and UPDATE on every public table it owns (foreign-key checks need them; P3E-F1)', not exists (
        select 1 from public_tables t
        where not has_table_privilege(:'owner_role', t.oid, 'SELECT') or not has_table_privilege(:'owner_role', t.oid, 'UPDATE'))),
  (19, 'the admin login (' || :'admin_role' || ') is a superuser with no password: usable only through the trusted socket in the postgres container',
        exists (select 1 from pg_authid where rolname = :'admin_role' and rolsuper and rolpassword is null))
)
select line from (
  select n, (case when ok then 'ok    ' else 'FAIL  ' end) || name as line from checks
  union all
  select 1000, case when bool_and(coalesce(ok, false)) then 'HARDENED' else 'NOT HARDENED' end from checks
) report order by n;
\else
\echo 'FAIL  owner login' :'owner_role' 'does not exist'
\echo 'NOT HARDENED'
\endif
\else
\echo 'FAIL  app login' :'app_role' 'does not exist'
\echo 'NOT HARDENED'
\endif
