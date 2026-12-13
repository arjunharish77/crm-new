// B05 proof runs only inside the generated P0 database/roles. Never use normal tenant data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext, getTenantContext } from "../../src/lib/db/tenant-context";
import { withTransaction } from "../../src/lib/db/transaction";
import { query } from "../../src/lib/db/query";
import { processModuleTrials, lockTenantModules, writeEntitlement } from "../../src/lib/server/module-entitlements";
import { PLATFORM_ALERT_EVENT } from "../../src/lib/server/platform-alert-contract";

type Subject = { id: string; tenantId: string };
export async function checkModuleTrials({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const tenants = [a.tenantId, b.tenantId];
  const now = new Date();
  const at = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const one = async <T = any>(sql: string, params: unknown[] = []) => (await target.query(sql, params)).rows[0] as T;
  const count = async (table: string) => Number((await one(`select count(*) as n from "${table}" where "tenantId"=any($1::text[])`, [tenants])).n);
  const previousFlag = process.env.ENFORCE_TENANT_RLS;
  const roles = (await target.query('select r.id,r.permissions from "Role" r join "User" u on u."roleId"=r.id where u.id=any($1::text[])', [[a.id, b.id]])).rows;
  const automation = randomUUID();
  const seed = async (subject: Subject, moduleKey: string, days: number, status = "TRIAL") => {
    const id = randomUUID();
    await target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status,"trialEndsAt") values ($1,$2,$3,$4,$5)', [id, subject.tenantId, moduleKey, status, status === "TRIAL" ? at(days) : null]);
    return id;
  };
  const dropFault = () => target.query('drop trigger if exists comm_p0_fail_trial_intent on "DomainEventOutbox"; drop function if exists comm_p0_fail_trial_intent()');
  const clear = async () => {
    await target.query('delete from "DomainEventOutbox" where "tenantId"=any($1::text[]) and "eventType"=$2 and payload->>\'kind\'=\'MODULE_TRIAL\'', [tenants, PLATFORM_ALERT_EVENT]);
    await target.query('delete from "Notification" where "tenantId"=any($1::text[]) and data->>\'event\' in (\'MODULE_TRIAL_ENDING\',\'MODULE_TRIAL_EXPIRED\')', [tenants]);
    for (const table of ["ModulePausedItem", "TenantModuleAuditLog", "TenantModuleEntitlement"]) await target.query(`delete from "${table}" where "tenantId"=any($1::text[])`, [tenants]);
    await target.query('delete from "AutomationV2" where id=$1', [automation]);
  };
  const noEffects = async () => {
    for (const table of ["ModulePausedItem", "TenantModuleAuditLog"]) assert.equal(await count(table), 0, `${table} must not reflect a stale/failed trial`);
    assert.equal(Number((await one('select count(*) as n from "DomainEventOutbox" where "tenantId"=any($1::text[]) and "eventType"=$2 and payload->>\'kind\'=\'MODULE_TRIAL\'', [tenants, PLATFORM_ALERT_EVENT])).n), 0);
    assert.equal(Number((await one('select count(*) as n from "Notification" where "tenantId"=any($1::text[]) and data->>\'event\' in (\'MODULE_TRIAL_ENDING\',\'MODULE_TRIAL_EXPIRED\')', [tenants])).n), 0);
  };
  // Hold the same lock used by real admin changes. Wait for the runtime worker to reach it,
  // mutate the saved trial, then release: this is a real DB race, with no production test hook.
  const changeWhileWorkerWaits = async (change: () => Promise<unknown>) => {
    await target.query("begin");
    await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    let settled = false;
    const pending = empty(() => processModuleTrials(now)).then(value => { settled = true; return { value, error: null }; }, error => { settled = true; return { value: null, error }; });
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        // Statistics may be cached within our open admin transaction; observe the current
        // wait state rather than relying on the timing of the first polling snapshot.
        await target.query("select pg_stat_clear_snapshot()");
        const waiting = await one(`select exists (select 1 from pg_stat_activity where datname=current_database() and usename=$1 and wait_event='advisory') as waiting`, [runtimeRole]);
        if (waiting.waiting) break;
        assert.ok(!settled && Date.now() < deadline, "Worker must reach the held tenant lock before changing the trial");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await change();
      await target.query("commit");
    } catch (error) {
      await target.query("rollback");
      await pending;
      throw error;
    }
    const outcome = await pending;
    if (outcome.error) throw outcome.error;
    return outcome.value;
  };
  try {
    process.env.ENFORCE_TENANT_RLS = "true";
    await target.query(`grant select,insert,update,delete on "TenantModuleEntitlement","TenantModuleAuditLog","ModulePausedItem","Notification","DomainEventOutbox","AutomationV2","MarketingJourney" to "${runtimeRole}"`);
    await target.query(`grant select on "PlatformModule","User","Role" to "${runtimeRole}"`);
    await target.query(`revoke all on "PlatformAdmin" from "${runtimeRole}"`);
    for (const role of roles) await target.query('update "Role" set permissions=\'{"modules":{"admin":"full"}}\' where id=$1', [role.id]);
    await clear();
    const expired = await seed(a, "AUTOMATIONS", -1);
    await seed(a, "JOURNEY_ORCHESTRATION", 0, "ENABLED");
    const warning = await seed(b, "PARTNERS", 2);
    const future = await seed(b, "REPORTS", 14);
    const core = await seed(a, "LEADS", -1);
    await target.query('insert into "AutomationV2" (id,"tenantId",name,trigger,"isActive","updatedAt") values ($1,$2,\'B05 generated fixture\',\'{}\',true,now())', [automation, a.tenantId]);

    // A SQL failure after lifecycle/audit/tenant notice must roll every effect back.
    await target.query(`create function comm_p0_fail_trial_intent() returns trigger language plpgsql as $$ begin
      if new."eventType"='${PLATFORM_ALERT_EVENT}' and new.payload->'data'->>'moduleKey'='AUTOMATIONS' then raise exception 'injected trial intent failure'; end if; return new; end $$;
      create trigger comm_p0_fail_trial_intent before insert on "DomainEventOutbox" for each row execute function comm_p0_fail_trial_intent()`);
    await assert.rejects(empty(() => processModuleTrials(now)), /injected trial intent failure/);
    assert.equal((await one('select status from "TenantModuleEntitlement" where id=$1', [expired])).status, "TRIAL");
    assert.equal((await one('select status from "TenantModuleEntitlement" where "tenantId"=$1 and "moduleKey"=\'JOURNEY_ORCHESTRATION\'', [a.tenantId])).status, "ENABLED");
    assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, true);
    await noEffects();
    await dropFault();

    const results = await empty(() => Promise.all([processModuleTrials(now), processModuleTrials(now)]));
    assert.equal(results.reduce((sum, result) => sum + result.expired, 0), 1);
    assert.equal(results.reduce((sum, result) => sum + result.warned, 0), 1);
    assert.equal((await one('select status from "TenantModuleEntitlement" where id=$1', [expired])).status, "SUSPENDED");
    assert.equal((await one('select status from "TenantModuleEntitlement" where "tenantId"=$1 and "moduleKey"=\'JOURNEY_ORCHESTRATION\'', [a.tenantId])).status, "SUSPENDED");
    assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, false);
    assert.equal(await count("TenantModuleAuditLog"), 2);
    assert.equal(await count("ModulePausedItem"), 1);
    assert.ok((await one('select "trialWarningSentAt" from "TenantModuleEntitlement" where id=$1', [warning])).trialWarningSentAt);
    for (const id of [future, core]) assert.equal((await one('select status from "TenantModuleEntitlement" where id=$1', [id])).status, "TRIAL");
    assert.deepEqual(await empty(() => processModuleTrials(now)), { warned: 0, expired: 0 });
    await withTransaction(a, async tx => {
      assert.equal((await tx.query('select id from "TenantModuleEntitlement" where id=$1', [warning])).rowCount, 0);
      assert.equal((await tx.query('update "TenantModuleEntitlement" set status=\'SUSPENDED\' where id=$1 returning id', [future])).rowCount, 0);
    });
    const intentCount = Number((await one('select count(*) as n from "DomainEventOutbox" where "tenantId"=any($1::text[]) and "eventType"=$2 and payload->>\'kind\'=\'MODULE_TRIAL\'', [tenants, PLATFORM_ALERT_EVENT])).n);
    assert.equal(intentCount, 2);
    assert.equal(Number((await one('select count(*) as n from "Notification" where "tenantId"=any($1::text[]) and data->>\'event\' in (\'MODULE_TRIAL_ENDING\',\'MODULE_TRIAL_EXPIRED\')', [tenants])).n), 2);

    for (const mode of ["extend", "convert", "delete", "replace"] as const) {
      await clear();
      const id = await seed(a, "PARTNERS", -1);
      let replacement: string | undefined;
      const result = await changeWhileWorkerWaits(async () => {
        if (mode === "extend") await target.query('update "TenantModuleEntitlement" set "trialEndsAt"=$2 where id=$1', [id, at(14)]);
        else if (mode === "convert") await target.query('update "TenantModuleEntitlement" set status=\'ENABLED\',"trialEndsAt"=null where id=$1', [id]);
        else {
          await target.query('delete from "TenantModuleEntitlement" where id=$1', [id]);
          if (mode === "replace") replacement = await seed(a, "PARTNERS", -1);
        }
      });
      assert.deepEqual(result, { warned: 0, expired: 0 }, `Selected trial changed by ${mode} must not cause stale effects`);
      await noEffects();
      if (replacement) {
        assert.equal((await one('select status from "TenantModuleEntitlement" where id=$1', [replacement])).status, "TRIAL");
        assert.equal((await empty(() => processModuleTrials(now))).expired, 1, "A new saved occurrence is discovered on the next tick");
      }
    }

    await clear();
    const extended = await seed(a, "PARTNERS", -1);
    assert.deepEqual(await changeWhileWorkerWaits(() => target.query('update "TenantModuleEntitlement" set "trialEndsAt"=$2 where id=$1', [extended, at(2)])), { warned: 1, expired: 0 });
    const first = await one('select id from "DomainEventOutbox" where "tenantId"=$1 and "eventType"=$2', [a.tenantId, PLATFORM_ALERT_EVENT]);
    await withTransaction(a, async tx => {
      await lockTenantModules(tx, a.tenantId);
      await writeEntitlement(tx, a.tenantId, "PARTNERS", "TRIAL", "Generated extension", a.id, "TRIAL_STARTED", at(3));
    });
    assert.deepEqual(await empty(() => processModuleTrials(now)), { warned: 1, expired: 0 });
    const occurrences = (await target.query('select id from "DomainEventOutbox" where "tenantId"=$1 and "eventType"=$2 and payload->>\'kind\'=\'MODULE_TRIAL\'', [a.tenantId, PLATFORM_ALERT_EVENT])).rows;
    assert.equal(occurrences.length, 2); assert.ok(occurrences.some(row => row.id !== first.id));
    await clear();
    const otherTenant = await seed(a, "PARTNERS", 2);
    await runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: null, requestId: "b05-parent" }, async () => {
      assert.deepEqual(await processModuleTrials(now), { warned: 1, expired: 0 });
      assert.equal(getTenantContext()?.tenantId, b.tenantId);
      assert.equal(getTenantContext()?.requestId, "b05-parent");
      assert.deepEqual(await query('select id from "TenantModuleEntitlement" where id=$1', [otherTenant]), [], "Ordinary reads still use parent tenant B after a trusted job processes A");
    });
    console.log("PASS: B05 bounded headless discovery, two tenants, competing expiry/warning, non-core guard, locked extension/conversion/deletion/replacement races, re-warning, dependency lifecycle/audit/intent rollback, foreign RLS denial and parent context preservation. No provider or production changes.");
  } finally {
    await target.query("rollback");
    await dropFault(); await clear();
    for (const role of roles) await target.query('update "Role" set permissions=$2 where id=$1', [role.id, role.permissions]);
    process.env.ENFORCE_TENANT_RLS = previousFlag;
  }
}
