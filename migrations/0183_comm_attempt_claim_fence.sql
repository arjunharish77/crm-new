-- Communications P1, review finding M-3 (docs/communications-p1/reports/P1-CRM-REVIEW.md; proposal and
-- race analysis in REVIEW-FIXES-REPORT.md "M-3"; owner approval 13 Dec 2026). Additive only: one
-- trigger function in schema comm and one trigger on comm.attempt. No table, column, grant or policy
-- changes. Report: docs/communications-p1/reports/M3-FENCE-REPORT.md.
--
-- The claim fence where the communications service writes its attempt. Before this, a worker that
-- stalled after fetching the payload could insert its attempt (and send) after its lease expired and
-- a newer claim had been handed out. Now the database refuses that row: comm.attempt accepts an insert
-- only while the message it names is SENDING under exactly that claim id and generation, with a lease
-- that the DATABASE clock (clock_timestamp(), the same clock the CRM's reclaim uses) has not passed:
--   PLATFORM scope: public."PlatformMessageIntent" (id = platformIntentId);
--   TENANT scope:   public."CommunicationOutbox" ("tenantId", id), dispatcher COMM_SERVICE.
-- Otherwise the insert fails with SQLSTATE P0001 and the stable message prefix COMM_ATTEMPT_FENCE
-- (one message for every reason, so the service learns nothing about rows it cannot read). The
-- service maps it to "claim lost": no provider call, no attempt row, the job is dropped and the newer
-- claim owns the message (apps/communications/src/dispatch/attempts.ts).
--
-- Locking: FOR SHARE on the message row, held until the attempt row commits. It conflicts with the
-- CRM's FOR NO KEY UPDATE, so
--   * an in-flight reclaim makes the insert wait, and READ COMMITTED then re-checks the committed new
--     version (other generation) and refuses;
--   * a reclaim (FOR NO KEY UPDATE SKIP LOCKED) skips a row whose attempt insert is in flight, and its
--     next pass sees that attempt committed (the CRM's open-attempt rule).
-- That closes the sub-millisecond lease-boundary window the review's FOR KEY SHARE proposal left to
-- the CRM's open-attempt check. The service's insert is one autocommit statement, so the CRM's fenced
-- operations wait at most for that statement (comm-rows.ts: "the fenced operations wait").
--
-- Why SECURITY DEFINER (G2 delta, owner-approved): comm_service has no right in schema public, so an
-- invoker trigger would refuse every insert. The function runs as its owner, the migration owner (the
-- owner of public."SchemaMigration"), which also owns both public tables. RLS on them is enabled and
-- not forced, so the owner reads them without a policy in every world:
--   world A  before the restricted-login release: crm_app, a superuser;
--            after it: crm_bootstrap (renamed superuser) until deploy/vps/sql/comm-service-role.sql
--            realigns comm to crm_owner, who owns the public tables;
--   world B  migrations run as crm_owner (NOBYPASSRLS), who owns the public tables.
-- No narrow owner-read path is needed. The block below refuses to install the fence where its owner
-- could NOT read both tables (it would refuse every attempt and stop all sending), and the service's
-- readiness check (apps/communications/src/dispatch/attempt-fence.ts) and
-- deploy/vps/sql/comm-service-role-check.sql check 19 re-check the same condition at run time.
-- The function lives in schema comm (the B06 runtime guard, src/lib/db/runtime-role.ts, refuses
-- callable public-schema definers); EXECUTE is revoked from PUBLIC, and firing a trigger needs none,
-- so nobody can call it directly. search_path is fixed to pg_catalog, pg_temp and every relation is
-- schema-qualified. It reads only the columns the fence compares and returns NEW unchanged.
-- The trigger is ENABLE ALWAYS like the other comm triggers (session_replication_role = replica
-- does not skip it).
--
-- Release order: apply this migration BEFORE the communications image that checks it starts; a
-- sender that started without it never starts dispatch (restart it after migrating).
-- Timeouts as 0165-0178. The runner applies this file in one transaction.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- The owner must be able to read both message tables, or the fence would refuse every attempt.
do $$
declare
  me record;
  t record;
begin
  select rolsuper, rolbypassrls into me from pg_catalog.pg_roles where rolname = current_user;
  for t in
    select c.oid, c.relname, c.relowner, c.relforcerowsecurity from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname in ('PlatformMessageIntent', 'CommunicationOutbox')
  loop
    if not (me.rolsuper or me.rolbypassrls
            or (pg_catalog.pg_has_role(current_user, t.relowner, 'USAGE') and not t.relforcerowsecurity)) then
      raise exception 'COMM_ATTEMPT_FENCE_OWNER: % can''t read public.% past row security; run the migration as the table owner', current_user, t.relname;
    end if;
    if not (pg_catalog.has_table_privilege(current_user, t.oid, 'SELECT') and pg_catalog.has_table_privilege(current_user, t.oid, 'UPDATE')) then
      raise exception 'COMM_ATTEMPT_FENCE_OWNER: % lacks SELECT/UPDATE on public.%', current_user, t.relname;
    end if;
  end loop;
end $$;

create or replace function comm.attempt_claim_fence() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $fence$
declare
  current_claim boolean;
begin
  if new.scope = 'PLATFORM' then
    select true into current_claim
      from public."PlatformMessageIntent" i
     where i.id = new."platformIntentId"
       and i.status = 'SENDING'
       and i."claimId" = new."claimId"
       and i."claimGeneration" = new."claimGeneration"
       and i."leaseExpiresAt" > pg_catalog.clock_timestamp()
       for share of i;
  elsif new.scope = 'TENANT' then
    select true into current_claim
      from public."CommunicationOutbox" o
     where o."tenantId" = new."tenantId"
       and o.id = new."outboxId"
       and o.dispatcher = 'COMM_SERVICE'
       and o.status = 'SENDING'
       and o."claimId" = new."claimId"
       and o."claimGeneration" = new."claimGeneration"
       and o."leaseExpiresAt" > pg_catalog.clock_timestamp()
       for share of o;
  end if;
  if current_claim is null then
    raise exception using errcode = 'P0001', message = 'COMM_ATTEMPT_FENCE: the claim is not the current lease of its message';
  end if;
  return new;
end $fence$;

revoke all on function comm.attempt_claim_fence() from public;
comment on function comm.attempt_claim_fence() is 'Review M-3 claim fence on comm.attempt (migration 0183). SECURITY DEFINER as the migration owner, which owns the public message tables; EXECUTE revoked from PUBLIC.';

drop trigger if exists comm_claim_fence on comm.attempt;
create trigger comm_claim_fence before insert on comm.attempt
  for each row execute function comm.attempt_claim_fence();
alter table comm.attempt enable always trigger comm_claim_fence;
