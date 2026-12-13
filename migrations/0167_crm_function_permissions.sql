-- B06: these eight bootstrap helpers have no current application callers. Keep their
-- signatures for owner-side compatibility, but remove non-owner execution and any definer
-- authority. Inspect external SQL consumers/ACLs before an approved production rollout.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $permissions$
declare
  signature text;
  function_oid oid;
  recipient record;
begin
  foreach signature in array array[
    'public.ack_automation_event(text)',
    'public.ack_domain_event(text)',
    'public.ack_search_event(text)',
    'public.fetch_pending_automation_events(integer)',
    'public.fetch_pending_domain_events(integer)',
    'public.fetch_pending_search_events(integer)',
    'public.get_user_by_email(text)',
    'public.get_user_by_id(text)'
  ] loop
    function_oid := pg_catalog.to_regprocedure(signature);
    if function_oid is null then
      raise exception 'B06 expected CRM helper is missing: %', signature;
    end if;
    execute pg_catalog.format('alter function %s security invoker', signature);
    execute pg_catalog.format('alter function %s set search_path = pg_catalog, public, pg_temp', signature);
    execute pg_catalog.format('revoke all privileges on function %s from public cascade', signature);
    -- PUBLIC alone is insufficient: remove direct grants and grants on group roles, including
    -- grant-option chains. No hardcoded application/service role or ownership change.
    for recipient in
      select distinct roles.rolname
      from pg_catalog.pg_proc p
      cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
      join pg_catalog.pg_roles roles on roles.oid = acl.grantee
      where p.oid = function_oid and acl.grantee <> p.proowner
    loop
      execute pg_catalog.format('revoke all privileges on function %s from %I cascade', signature, recipient.rolname);
    end loop;
  end loop;
end
$permissions$;

-- Reports, retention, call queues and NBA actively use this helper. Retain its signature,
-- ownership/EXECUTE ACL, normalization and legacy fallback; table grants and tenant RLS now
-- apply to the CALLER. Owner-side background queries still see their authorized global data.
create or replace function public.crm_lead_status_category(p_tenant text, p_status text) returns text
language sql stable security invoker set search_path = pg_catalog, public, pg_temp as $category$
  select coalesce(
    (select d.category from public."LeadStatusDefinition" d
      where d."tenantId" = p_tenant and d.key = public.crm_lead_status_key(p_status) limit 1),
    case public.crm_lead_status_key(p_status)
      when 'CONVERTED' then 'CONVERTED'
      when 'LOST' then 'LOST'
      when 'DISQUALIFIED' then 'LOST'
      else 'OPEN'
    end)
$category$;

-- Do not change database-wide/creator default privileges here. Future SECURITY DEFINER
-- functions need explicit permission review; the restricted runtime guard rejects any
-- public-schema definer routine it can execute, including PUBLIC/inherited privileges.
