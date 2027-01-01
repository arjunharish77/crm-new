// Generated P0 database only. No configured network provider is used by these scenarios.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { processCommunicationOutbox } from "../../src/lib/server/communications";

type Subject = { id: string; tenantId: string };
export async function checkCommunicationWorker({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const tenants = [a.tenantId, b.tenantId];
  const messages: string[] = [], reports: string[] = [];
  const now = new Date();
  const due = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 60000).toISOString();
  const quietNow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12));
  const quiet = { deliveryControls: { quietHours: { enabled: true, start: "00:00", end: "23:59" } } };
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const seed = async (tenantId = a.tenantId, payload: unknown = quiet, status = "QUEUED") => {
    const id = randomUUID(); messages.push(id);
    await target.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,payload,status,"nextAttemptAt","leaseExpiresAt","claimId")
      values ($1,$2,'SMS','+919876543210','Generated B10',$3,$4,$5,case when $4='SENDING' then $5::timestamptz end,case when $4='SENDING' then $1 end)`, [id, tenantId, payload, status, due]);
    return id;
  };
  const row = (id: string) => one('select * from "CommunicationOutbox" where id=$1', [id]);
  const clear = async () => {
    await target.query('delete from "CommunicationDeliveryEvent" where "outboxId"=any($1)', [messages]);
    await target.query('delete from "CommunicationOutbox" where id=any($1) or "sourceId"=any($2)', [messages, reports]);
    await target.query('delete from "ReportEmailDelivery" where id=any($1)', [reports]);
  };
  const dropFaults = () => target.query(`drop trigger if exists comm_p0_worker_event_fault on "CommunicationDeliveryEvent";
    drop trigger if exists comm_p0_worker_report_fault on "ReportEmailDelivery";
    drop trigger if exists comm_p0_worker_defer_fault on "CommunicationOutbox";
    drop trigger if exists comm_p0_worker_recipient_fault on "CommunicationOutbox";
    drop function if exists comm_p0_worker_fault()`);
  // Block the actual tenant recheck, then change the saved row before the lock is released.
  const race = async (change: () => Promise<unknown>, tick = quietNow) => {
    await target.query("begin");
    await target.query('select id from "Tenant" where id=$1 for update', [a.tenantId]);
    let settled = false;
    const pending = empty(() => processCommunicationOutbox(10, tick)).then(value => { settled = true; return { value, error: null }; }, error => { settled = true; return { value: null, error }; });
    try {
      const until = Date.now() + 10000;
      for (;;) {
        await target.query("select pg_stat_clear_snapshot()");
        // The generated database name isolates this fixture; legacy mode connects as the
        // local admin (any name, e.g. CI's postgres), so do not filter on the role name.
        const waiting = await one(`select exists(select 1 from pg_stat_activity where datname=current_database()
          and pid<>pg_backend_pid() and query like '/* communication worker target */%' and wait_event_type='Lock') as waiting`);
        if (waiting.waiting) break;
        assert.ok(!settled && Date.now() < until, "Worker must wait for the actual tenant lock");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await change(); await target.query("commit");
    } catch (error) { await target.query("rollback"); await pending; throw error; }
    const result = await pending; if (result.error) throw result.error; return result.value!;
  };
  try {
    assert.equal((await one('select count(*)::int n from "CommunicationOutbox" where status in (\'QUEUED\',\'SENDING\')')).n, 0);
    assert.equal((await one('select count(*)::int n from "ReportEmailDelivery" where status=\'PENDING\'')).n, 0);
    assert.equal((await one('select count(*)::int n from "CommunicationProviderConfig" where "tenantId"=any($1) and channel=\'SMS\' and "isActive"', [tenants])).n, 0);
    // Fixture rights are explicit, not a proposal to give a future service these grants.
    await target.query(`grant select,insert,update on "CommunicationOutbox","CommunicationDeliveryEvent","ReportEmailDelivery" to "${runtimeRole}";
      grant select,update on "Tenant" to "${runtimeRole}";
      grant select on "TenantConfig","MarketingCampaign","CommunicationProviderConfig","SenderIdentity" to "${runtimeRole}"`);
    await target.query(`create function comm_p0_worker_scope() returns trigger language plpgsql as $$ begin
      if current_user ~ '^comm_p0_(runtime|owner)_' and (current_setting('app.tenant_id',true) is distinct from new."tenantId"
        or coalesce(current_setting('app.user_id',true),'') <> '' or coalesce(current_setting('app.role_id',true),'') <> '')
      then raise exception 'worker borrowed foreign scope or actor'; end if; return new; end $$;
      create trigger comm_p0_worker_scope before insert or update on "CommunicationOutbox" for each row execute function comm_p0_worker_scope();
      create trigger comm_p0_worker_scope before insert or update on "CommunicationDeliveryEvent" for each row execute function comm_p0_worker_scope();
      create trigger comm_p0_worker_scope before insert or update on "ReportEmailDelivery" for each row execute function comm_p0_worker_scope()`);
    for (const mode of ["true", "false"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      // Contaminate both pooled sessions. Worker transactions must replace all actor GUCs.
      const clients = await Promise.all([...(mode === "true" ? [getRuntimePool(), getRuntimePool()] : [getPool(), getPool()])].map(pool => pool.connect()));
      try { await Promise.all(clients.map(client => client.query("select set_config('app.tenant_id',$1,false),set_config('app.user_id',$2,false),set_config('app.role_id','foreign-role',false)", [b.tenantId, b.id]))); }
      finally { clients.forEach(client => client.release()); }
      const first = await seed(), second = await seed(b.tenantId, quiet, "SENDING");
      await runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: "foreign-role", requestId: "B10-parent" }, async () => {
        const parent = getTenantContext();
        const results = await Promise.all([processCommunicationOutbox(10, quietNow), processCommunicationOutbox(10, quietNow)]);
        assert.equal(getTenantContext(), parent);
        assert.equal(results.flatMap(r => r.processed).filter(r => r.status === "DEFERRED").length, 2);
      });
      for (const id of [first, second]) {
        const saved = await row(id); assert.equal(saved.status, "QUEUED"); assert.equal(saved.leaseExpiresAt, null);
        assert.equal(saved.attempts, 0); assert.ok(new Date(saved.nextAttemptAt) > quietNow);
      }
      await clear();
      // SKIP LOCKED avoids waiting on another worker's message; no claim or false deferral.
      const locked = await seed(); await target.query("begin"); await target.query('select id from "CommunicationOutbox" where id=$1 for update', [locked]);
      try { assert.equal((await empty(() => processCommunicationOutbox(10, quietNow))).processed.length, 0); }
      finally { await target.query("rollback"); }
      assert.equal((await row(locked)).attempts, 0); await clear();
      for (const change of ["future", "suppressed", "moved", "paused"]) {
        const id = await seed();
        const outcome = await race(async () => {
          if (change === "future") await target.query('update "CommunicationOutbox" set "nextAttemptAt"=$1 where id=$2', [new Date(quietNow.getTime()+86400000), id]);
          if (change === "suppressed") await target.query('update "CommunicationOutbox" set status=\'SUPPRESSED\' where id=$1', [id]);
          if (change === "moved") await target.query('update "CommunicationOutbox" set "tenantId"=$1 where id=$2', [b.tenantId, id]);
          if (change === "paused") await target.query('update "Tenant" set status=\'SUSPENDED\' where id=$1', [a.tenantId]);
        });
        assert.equal(outcome.processed.length, 0, change); assert.equal((await row(id)).attempts, 0);
        await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1', [a.tenantId]); await clear();
      }
      // A skipped UPDATE cannot be reported as a successful deferral.
      const deferred = await seed();
      await target.query(`create function comm_p0_worker_fault() returns trigger language plpgsql as $$ begin return null; end $$;
        create trigger comm_p0_worker_defer_fault before update on "CommunicationOutbox" for each row execute function comm_p0_worker_fault()`);
      await assert.rejects(empty(() => processCommunicationOutbox(10, quietNow)), /COMMUNICATION_DEFERRAL_NOT_SAVED/);
      assert.equal(new Date((await row(deferred)).nextAttemptAt).getTime(), new Date(due).getTime()); await dropFaults(); await clear();
      // No configured SMS provider: exercise real claim/retry and atomic local event failure.
      const failed = await seed(a.tenantId, {});
      await target.query(`create function comm_p0_worker_fault() returns trigger language plpgsql as $$ begin raise exception 'injected worker event failure'; end $$;
        create trigger comm_p0_worker_event_fault before insert on "CommunicationDeliveryEvent" for each row execute function comm_p0_worker_fault()`);
      await assert.rejects(empty(() => processCommunicationOutbox(10, now)), /injected worker event failure/);
      assert.equal((await row(failed)).status, "SENDING"); assert.equal((await row(failed)).attempts, 1);
      assert.equal((await one('select count(*)::int n from "CommunicationDeliveryEvent" where "outboxId"=$1', [failed])).n, 0);
      await dropFaults();
      await target.query('update "CommunicationOutbox" set "leaseExpiresAt"=$1 where id=$2', [due, failed]);
      const recovered = await empty(() => processCommunicationOutbox(10, now)); assert.equal(recovered.processed[0]?.status, "QUEUED");
      const retry = await row(failed); assert.equal(retry.attempts, 2); assert.equal(retry.leaseExpiresAt, null);
      assert.equal(new Date(retry.nextAttemptAt).getTime(), now.getTime()+4*60000);
      assert.equal((await one('select "eventType" from "CommunicationDeliveryEvent" where "outboxId"=$1', [failed])).eventType, "RETRY_SCHEDULED");
      await target.query('update "CommunicationOutbox" set attempts=4,"nextAttemptAt"=$1 where id=$2', [due, failed]);
      assert.equal((await empty(() => processCommunicationOutbox(10, now))).processed[0]?.status, "FAILED");
      assert.equal((await row(failed)).attempts, 5); await clear();
      // Report batch must roll back all recipients when its final state update fails.
      const report = randomUUID(); reports.push(report);
      await target.query('insert into "ReportEmailDelivery" (id,"tenantId","reportKey",recipients,subject,body) values ($1,$2,\'generated-b10\',$3,\'Generated\',\'{}\')', [report, a.tenantId, ["one@test.invalid", "two@test.invalid"]]);
      await target.query(`create function comm_p0_worker_fault() returns trigger language plpgsql as $$ begin raise exception 'injected worker report failure'; end $$;
        create trigger comm_p0_worker_report_fault before update on "ReportEmailDelivery" for each row execute function comm_p0_worker_fault()`);
      await assert.rejects(empty(() => processCommunicationOutbox(10, now)), /injected worker report failure/);
      assert.equal((await one('select count(*)::int n from "CommunicationOutbox" where "sourceId"=$1', [report])).n, 0);
      assert.equal((await one('select status from "ReportEmailDelivery" where id=$1', [report])).status, "PENDING"); await dropFaults();
      // A skipped second recipient insert must undo the first, not mark a partial
      // report batch complete even when PostgreSQL reports no SQL exception.
      await target.query(`create function comm_p0_worker_fault() returns trigger language plpgsql as $$ begin
        if new.recipient='two@test.invalid' then return null; end if; return new; end $$;
        create trigger comm_p0_worker_recipient_fault before insert on "CommunicationOutbox" for each row execute function comm_p0_worker_fault()`);
      await assert.rejects(empty(() => processCommunicationOutbox(10, now)), /REPORT_EMAIL_RECIPIENT_NOT_SAVED/);
      assert.equal((await one('select count(*)::int n from "CommunicationOutbox" where "sourceId"=$1', [report])).n, 0);
      assert.equal((await one('select status from "ReportEmailDelivery" where id=$1', [report])).status, "PENDING"); await dropFaults();
      // Move generated report sends into the future in this fixture only, so no email
      // provider can be invoked while testing concurrent report-to-outbox conversion.
      await target.query(`create function comm_p0_worker_future_report() returns trigger language plpgsql as $$ begin
        if new."sourceType"='REPORT_EMAIL_DELIVERY' then new."nextAttemptAt"=now()+interval '7 days'; end if; return new; end $$;
        create trigger comm_p0_worker_future_report before insert on "CommunicationOutbox" for each row execute function comm_p0_worker_future_report()`);
      const held = await getPool().connect();
      try { await empty(() => Promise.all([processCommunicationOutbox(10, now), processCommunicationOutbox(10, now)])); }
      finally { held.release(); }
      const queued = (await target.query('select * from "CommunicationOutbox" where "sourceId"=$1', [report])).rows;
      assert.equal(queued.length, 2); assert.ok(queued.every(r => r.tenantId === a.tenantId && r.status === "QUEUED"));
      assert.equal((await one('select status from "ReportEmailDelivery" where id=$1', [report])).status, "SENT");
      await target.query('drop trigger comm_p0_worker_future_report on "CommunicationOutbox"; drop function comm_p0_worker_future_report()'); await clear();
    }
    console.log("PASS: B10 real restricted/legacy scoped worker deferrals, expired leases, parent/pooled actor isolation, competing ticks, locks and stale/paused/moved rows; no-provider claim/retry/exhaustion, atomic result/event and report recipient rollback, concurrent reports and finite pools. No provider called.");
  } finally {
    await target.query("rollback"); await dropFaults();
    await target.query(`drop trigger if exists comm_p0_worker_future_report on "CommunicationOutbox"; drop function if exists comm_p0_worker_future_report();
      drop trigger if exists comm_p0_worker_scope on "CommunicationOutbox";
      drop trigger if exists comm_p0_worker_scope on "CommunicationDeliveryEvent";
      drop trigger if exists comm_p0_worker_scope on "ReportEmailDelivery"; drop function if exists comm_p0_worker_scope()`);
    await target.query('update "Tenant" set status=\'ACTIVE\' where id=any($1)', [tenants]); await clear();
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
}
