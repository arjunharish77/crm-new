// Generated P0 PostgreSQL fixture only. Never run against a development or production database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { query } from "../../src/lib/db/query";
import { setTenantModuleStatus } from "../../src/lib/server/module-entitlements";
import { liftModuleEmergency, listModuleEmergencies, resolvePlatformAdminActor, suspendModuleEmergency } from "../../src/lib/server/module-emergency";

type Subject = { id: string; tenantId: string };
export async function checkModuleEmergencies({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const enforcement = process.env.ENFORCE_TENANT_RLS;
  const actor = { id: randomUUID(), email: `${randomUUID()}@test.invalid`, tenantId: null, isPlatformAdmin: true };
  const roleId = randomUUID(), membership = randomUUID(), automation = randomUUID();
  const tenants = [a.tenantId, b.tenantId];
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const scoped = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: null, requestId: "B09-D-parent" }, work);
  const suspend = (ids = [a.tenantId], moduleKey = "MARKETPLACE", dryRun = false) => suspendModuleEmergency(actor, { moduleKey, tenantIds: ids, reason: "Generated private incident reason", includeDependents: true, dryRun });
  const lift = (ids: string[] | "ALL" = "ALL", moduleKey = "MARKETPLACE", dryRun = false) => liftModuleEmergency(actor, { moduleKey, tenantIds: ids, reason: "Generated incident resolved", dryRun });
  const tracked = ["ModulePausedItem", "TenantModuleAuditLog", "TenantModuleEntitlement", "ModuleEmergencyTenant"];
  const clear = async () => {
    await target.query('delete from "Notification" where "userId"=$1 or ("tenantId"=any($2) and data->>\'event\' in (\'MODULE_EMERGENCY_SUSPENDED\',\'MODULE_EMERGENCY_LIFTED\'))', [actor.id, tenants]);
    await target.query('delete from "ModuleEmergency" where "startedBy"=$1', [actor.id]);
    for (const table of tracked) await target.query(`delete from "${table}" where "tenantId"=any($1)`, [tenants]);
    await target.query('delete from "AutomationV2" where id=$1', [automation]);
  };
  const fingerprint = async () => {
    const rows = [];
    for (const table of tracked) rows.push((await target.query(`select * from "${table}" where "tenantId"=any($1) order by "tenantId","moduleKey"`, [tenants])).rows);
    rows.push((await target.query('select * from "AutomationV2" where id=$1', [automation])).rows);
    rows.push((await target.query('select * from "ModuleEmergency" where "startedBy"=$1 order by id', [actor.id])).rows);
    rows.push((await target.query('select * from "Notification" where "userId"=$1 or ("tenantId"=any($2) and data->>\'event\' like \'MODULE_EMERGENCY_%\') order by id', [actor.id, tenants])).rows);
    return JSON.stringify(rows);
  };
  const dropFault = async () => {
    for (const table of ["ModuleEmergencyTenant", "TenantModuleAuditLog", "ModulePausedItem", "Notification"]) await target.query(`drop trigger if exists comm_p0_emergency_fault on "${table}"`);
    await target.query('drop function if exists comm_p0_emergency_fault()');
  };
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/module-emergency.ts", ...args], { encoding: "utf8", timeout: 30000, env: { ...process.env, DOTENV_CONFIG_QUIET: "true" } });
    assert.ifError(result.error); return result;
  };
  const cliArgs = ["--module", "MARKETPLACE", "--actor", actor.email, "--reason", "Generated CLI incident"];
  const waitForTenantLock = async (settled: () => boolean) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      await target.query("select pg_stat_clear_snapshot()");
      if ((await one("select exists(select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event='advisory') as waiting")).waiting) return;
      assert.ok(!settled() && Date.now() < deadline, "Emergency must actually queue on held tenant lock");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const adminRole = await one('select r.id,r.permissions from "Role" r join "User" u on u."roleId"=r.id where u.id=$1', [a.id]);
  try {
    for (const table of tracked) assert.equal((await target.query(`select 1 from "${table}" where "tenantId"=any($1)`, [tenants])).rowCount, 0, table);
    await target.query(`grant select,insert,update,delete on "ModuleEmergencyTenant","TenantModuleEntitlement","TenantModuleAuditLog","ModulePausedItem","AutomationV2","Notification" to "${runtimeRole}"`);
    await target.query(`grant select on "PlatformModule","Tenant","Role","User" to "${runtimeRole}"`);
    await target.query(`revoke all on "ModuleEmergency","PlatformAdmin" from "${runtimeRole}"`);
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated emergency operator\',\'{}\',now())', [roleId]);
    await target.query('insert into "User" (id,email,name,password,"roleId","updatedAt") values ($1,$2,\'Generated emergency operator\',\'not-a-login-password\',$3,now())', [actor.id, actor.email, roleId]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, actor.id]);
    await target.query('update "Role" set permissions=\'{"modules":{"admin":"full"}}\' where id=$1', [adminRole.id]);
    assert.equal((await resolvePlatformAdminActor(` ${actor.email.toUpperCase()} `)).id, actor.id);
    for (const mode of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      const original = await fingerprint();
      await scoped(async () => {
        const parent = getTenantContext();
        assert.equal((await suspend(undefined, undefined, true)).results[0].outcome, "SUSPENDED");
        assert.equal(getTenantContext(), parent);
        assert.equal(parent?.requestId, "B09-D-parent");
      });
      assert.equal(await fingerprint(), original, "Dry run must leave every tracked table unchanged");
      for (const operation of [() => suspendModuleEmergency({ id: a.id, email: actor.email }, { moduleKey: "MARKETPLACE", tenantIds: [a.tenantId], reason: "Forged operator", includeDependents: false, dryRun: false }), () => liftModuleEmergency({ id: a.id, email: actor.email }, { moduleKey: "MARKETPLACE", tenantIds: "ALL", reason: "Forged operator", dryRun: false })]) await assert.rejects(scoped<unknown>(operation), /FORBIDDEN/);
      for (const change of ['update "PlatformAdmin" set "isActive"=false where "userId"=$1', 'update "User" set status=\'INACTIVE\' where id=$1', 'update "User" set "deletedAt"=now() where id=$1']) {
        await target.query(change, [actor.id]);
        await assert.rejects(resolvePlatformAdminActor(actor.email), /ACTOR_NOT_PLATFORM_ADMIN/);
        await assert.rejects(suspend(), /FORBIDDEN/); await assert.rejects(lift(), /FORBIDDEN/);
        assert.equal(await fingerprint(), original);
        await target.query('update "PlatformAdmin" set "isActive"=true where "userId"=$1', [actor.id]);
        await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=null where id=$1', [actor.id]);
      }
      await assert.rejects(suspend([randomUUID()]), /TENANT_NOT_FOUND/);
      await assert.rejects(suspend(undefined, "LEADS"), /CORE_MODULE/);
      const end = new Date(Date.now() + 86400000).toISOString();
      await setTenantModuleStatus(actor, b.tenantId, "MARKETPLACE", "TRIAL", "Generated trial", { trialEndsAt: end });
      const result = await scoped(() => suspend(tenants));
      assert.ok(result.results.every(row => row.outcome === "SUSPENDED"));
      assert.equal((await one('select "previousStatus","previousTrialEndsAt" from "ModuleEmergencyTenant" where "tenantId"=$1', [b.tenantId])).previousStatus, "TRIAL");
      assert.equal((await one('select count(*)::int n from "TenantModuleAuditLog" where "tenantId"=any($1) and action=\'EMERGENCY_SUSPENDED\' and "performedBy"=$2', [tenants, actor.id])).n, 2);
      const tenantNotice = await one('select message from "Notification" where "userId"=$1 and data->>\'event\'=\'MODULE_EMERGENCY_SUSPENDED\'', [a.id]);
      assert.ok(tenantNotice && !tenantNotice.message.includes("private incident"));
      assert.equal((await one('select count(*)::int n from "Notification" where "userId"=$1', [actor.id])).n, 1);
      assert.equal((await suspend()).results[0].outcome, "ALREADY_IN_EMERGENCY");
      const dryBefore = await fingerprint(); assert.equal((await lift("ALL", "MARKETPLACE", true)).closed, false);
      assert.equal(await fingerprint(), dryBefore);
      await setTenantModuleStatus(actor, a.tenantId, "MARKETPLACE", "DISABLED", "Generated manual change");
      const restored = await lift();
      assert.equal(restored.results.find(row => row.tenantId === a.tenantId)?.modules[0].outcome, "CHANGED_SINCE");
      assert.equal(restored.results.find(row => row.tenantId === b.tenantId)?.modules[0].outcome, "RESTORED");
      assert.equal(new Date((await one('select "trialEndsAt" from "TenantModuleEntitlement" where "tenantId"=$1', [b.tenantId])).trialEndsAt).toISOString(), end);
      assert.ok(restored.closed);
      // B21: global start/lift, one row per tenant transaction and the command summaries.
      const b21 = (await target.query(`select action, count(*)::int n from "PlatformAuditLog" where "actorUserId"=$1 and channel='CLI'
        and (metadata->>'emergencyId'=$2 or "targetId"=$2) group by action order by action`, [actor.id, result.emergency!.id])).rows;
      assert.deepEqual(b21, [
        { action: "MODULE_EMERGENCY_COMMAND_COMPLETED", n: 3 }, { action: "MODULE_EMERGENCY_LIFTED", n: 1 }, { action: "MODULE_EMERGENCY_STARTED", n: 1 },
        { action: "MODULE_EMERGENCY_TENANT_RESTORED", n: 2 }, { action: "MODULE_EMERGENCY_TENANT_SUSPENDED", n: 2 },
      ], `${mode}: B21 emergency audit rows`);
      await clear();
      // One failed tenant does not hide another committed lift; retry resolves only pending rows.
      await suspend(tenants);
      await target.query(`create function comm_p0_emergency_fault() returns trigger language plpgsql as $$ begin if new."tenantId"='${a.tenantId}' then raise exception 'injected emergency fault'; end if; return new; end $$; create trigger comm_p0_emergency_fault before update on "ModuleEmergencyTenant" for each row execute function comm_p0_emergency_fault()`);
      const partial = await lift();
      assert.match(partial.results.find(row => row.tenantId===a.tenantId)?.failed ?? "", /injected emergency fault/);
      assert.equal(partial.results.find(row => row.tenantId===b.tenantId)?.modules[0].outcome, "RESTORED");
      assert.equal(partial.closed, false); await dropFault();
      assert.ok((await lift()).closed); await clear();
      // A tied latest audit is ambiguous: preserve the suspension rather than arbitrary restore.
      await suspend();
      await target.query('insert into "TenantModuleAuditLog" (id,"tenantId","moduleKey",action,"performedBy","performedAt") select $1,"tenantId","moduleKey",\'SUSPENDED\',"performedBy","performedAt" from "TenantModuleAuditLog" where "tenantId"=$2 order by "performedAt" desc limit 1', [randomUUID(), a.tenantId]);
      assert.equal((await lift()).results[0].modules[0].outcome, "CHANGED_SINCE"); await clear();
      // A trial that expires during suspension is not restarted.
      await setTenantModuleStatus(actor, a.tenantId, "MARKETPLACE", "TRIAL", "Generated trial", { trialEndsAt: end }); await suspend();
      await target.query('update "ModuleEmergencyTenant" set "previousTrialEndsAt"=now()-interval \'1 second\' where "tenantId"=$1', [a.tenantId]);
      assert.equal((await lift()).results[0].modules[0].outcome, "TRIAL_ENDED"); await clear();
      // Existing lifecycle and dependency rules operate on the same target transaction.
      await target.query('insert into "AutomationV2" (id,"tenantId",name,trigger,"isActive","updatedAt") values ($1,$2,\'Generated emergency automation\',\'{}\',true,now())', [automation, a.tenantId]);
      const blocked = await suspendModuleEmergency(actor, { moduleKey: "AUTOMATIONS", tenantIds: [a.tenantId], reason: "Generated dependent block", includeDependents: false, dryRun: false });
      assert.equal(blocked.results[0].outcome, "BLOCKED_BY_DEPENDENTS");
      assert.equal((await suspend(undefined, "AUTOMATIONS")).results[0].pausedItems, 1);
      assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, false);
      const deps = await lift("ALL", "AUTOMATIONS");
      assert.deepEqual(deps.results[0].modules.map(row => `${row.moduleKey}:${row.outcome}`), ["AUTOMATIONS:RESTORED", "JOURNEY_ORCHESTRATION:RESTORED"]);
      assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, true); await clear();
      // Faults after prior writes roll back the entire tenant, then permit a safe rerun.
      for (const table of ["ModuleEmergencyTenant", "TenantModuleAuditLog", "ModulePausedItem"]) {
        await target.query('insert into "AutomationV2" (id,"tenantId",name,trigger,"isActive","updatedAt") values ($1,$2,\'Generated rollback\',\'{}\',true,now())', [automation, a.tenantId]);
        await target.query(`create function comm_p0_emergency_fault() returns trigger language plpgsql as $$ begin raise exception 'injected emergency fault'; end $$; create trigger comm_p0_emergency_fault before insert on "${table}" for each row execute function comm_p0_emergency_fault()`);
        const failed = await suspend(undefined, "AUTOMATIONS");
        assert.equal(failed.results[0].outcome, "FAILED"); assert.match(failed.results[0].detail ?? "", /injected emergency fault/);
        for (const name of tracked) assert.equal((await target.query(`select 1 from "${name}" where "tenantId"=$1`, [a.tenantId])).rowCount, 0, name);
        assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, true);
        await dropFault(); assert.equal((await suspend(undefined, "AUTOMATIONS")).results[0].outcome, "SUSPENDED");
        const beforeLift = await fingerprint();
        await target.query(`create function comm_p0_emergency_fault() returns trigger language plpgsql as $$ begin raise exception 'injected emergency fault'; end $$; create trigger comm_p0_emergency_fault before ${table === "TenantModuleAuditLog" ? "insert" : "update"} on "${table}" for each row execute function comm_p0_emergency_fault()`);
        assert.match((await lift("ALL", "AUTOMATIONS")).results[0].failed ?? "", /injected emergency fault/);
        assert.equal(await fingerprint(), beforeLift); await dropFault(); await clear();
      }
      // Force a lifecycle row wait, revoke membership, then allow writes to finish. The final
      // authority check must roll back entitlement/audit/paused state before commit, in both modes.
      await target.query('insert into "AutomationV2" (id,"tenantId",name,trigger,"isActive","updatedAt") values ($1,$2,\'Generated late revoke\',\'{}\',true,now())', [automation, a.tenantId]);
      await target.query("begin"); await target.query('select id from "AutomationV2" where id=$1 for update', [automation]);
      let lateSettled = false;
      const late = suspend(undefined, "AUTOMATIONS").then(value => { lateSettled = true; return value; }, error => { lateSettled = true; return error; });
      try {
        const deadline = Date.now() + 10000;
        for (;;) {
          await target.query("select pg_stat_clear_snapshot()");
          if ((await one("select exists(select 1 from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock' and wait_event<>'advisory') as waiting")).waiting) break;
          assert.ok(!lateSettled && Date.now() < deadline, "Lifecycle write must really wait");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]); await target.query("commit");
      } catch (error) { await target.query("rollback"); await late; throw error; }
      assert.match(String(await late), /FORBIDDEN/);
      for (const name of tracked) assert.equal((await target.query(`select 1 from "${name}" where "tenantId"=$1`, [a.tenantId])).rowCount, 0, name);
      assert.equal((await one('select "isActive" from "AutomationV2" where id=$1', [automation])).isActive, true);
      await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]); await clear();
      // Legacy owner transactions need no spare owner slot; restricted authority reuses owner.
      const held = await getPool().connect();
      try { assert.equal((await suspend(undefined, undefined, true)).results[0].outcome, "SUSPENDED"); }
      finally { held.release(); }
      // Commands for distinct roots and the same root complete with two owner/runtime slots.
      const different = await Promise.all([suspend(undefined, "MARKETPLACE", true), suspend(undefined, "GAMIFICATION", true)]);
      assert.ok(different.every(result => result.results[0].outcome === "SUSPENDED"));
      const racers = await Promise.all([suspend(), suspend()]);
      assert.deepEqual(racers.map(result => result.results[0].outcome).sort(), ["ALREADY_IN_EMERGENCY", "SUSPENDED"]);
      assert.equal(racers[0].emergency?.id, racers[1].emergency?.id); await clear();
      if (mode === "true") {
        await scoped(async () => {
          assert.equal((await query('select id from "TenantModuleEntitlement" where "tenantId"=$1', [a.tenantId])).length, 0);
        });
        const poisoned = await Promise.all([getRuntimePool().connect(), getRuntimePool().connect()]);
        try { for (const client of poisoned) await client.query("select set_config('app.tenant_id',$1,false)", [b.tenantId]); }
        finally { poisoned.forEach(client => client.release()); }
        assert.equal((await suspend(undefined, undefined, true)).results[0].outcome, "SUSPENDED");
      }
      // Actual CLI guard, dry-run, partial and status protocols are unchanged.
      assert.equal(cli("suspend", ...cliArgs, "--all-tenants").status, 1);
      const dryCLI = cli("suspend", ...cliArgs, "--tenant", a.tenantId, "--dry-run", "--json");
      assert.equal(dryCLI.status, 0, dryCLI.stderr); assert.equal(JSON.parse(dryCLI.stdout).results[0].outcome, "SUSPENDED");
      const partialCLI = cli("suspend", "--module", "AUTOMATIONS", "--tenant", a.tenantId, "--actor", actor.email, "--reason", "Generated blocked CLI", "--json");
      assert.equal(partialCLI.status, 2, partialCLI.stderr); assert.equal(JSON.parse(partialCLI.stdout).results[0].outcome, "BLOCKED_BY_DEPENDENTS");
      assert.equal(cli("suspend", ...cliArgs, "--tenant", a.tenantId, "--actor", "missing@test.invalid").status, 1);
      const realCLI = cli("suspend", ...cliArgs, "--tenant", a.tenantId, "--json");
      assert.equal(realCLI.status, 0, realCLI.stderr); assert.equal(JSON.parse(realCLI.stdout).results[0].outcome, "SUSPENDED");
      const statusCLI = cli("status", "--all", "--json"); assert.equal(statusCLI.status, 0);
      assert.ok(JSON.parse(statusCLI.stdout).some((row: { id: string }) => row.id === JSON.parse(realCLI.stdout).emergency.id));
      const liftedCLI = cli("lift", ...cliArgs, "--tenant", a.tenantId, "--json");
      assert.equal(liftedCLI.status, 0, liftedCLI.stderr); assert.ok(JSON.parse(liftedCLI.stdout).closed);
      await clear();
    }
    // Real module-lock wait, then membership revocation: roll back every tenant write.
    process.env.ENFORCE_TENANT_RLS = "true";
    await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    let settled = false;
    const revoked = suspend().then(result => { settled = true; return result; }, error => { settled = true; return error; });
    try {
      await waitForTenantLock(() => settled);
      await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]); await target.query("commit");
    } catch (error) { await target.query("rollback"); await revoked; throw error; }
    assert.match(String(await revoked), /FORBIDDEN/);
    assert.equal((await target.query('select 1 from "TenantModuleEntitlement" where "tenantId"=$1', [a.tenantId])).rowCount, 0);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]); await clear();
    // A revoked lifting operator also leaves the exact pre-lift state intact.
    await suspend(); const beforeRevokedLift = await fingerprint();
    await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    settled = false;
    const revokedLift = lift().then(value => { settled = true; return value; }, error => { settled = true; return error; });
    try {
      await waitForTenantLock(() => settled);
      await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]); await target.query("commit");
    } catch (error) { await target.query("rollback"); await revokedLift; throw error; }
    assert.match(String(await revokedLift), /FORBIDDEN/);
    assert.equal(await fingerprint(), beforeRevokedLift);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]); await clear();
    // A lift holds the root lifetime lock while waiting for A. A queued addition of B must
    // discover a fresh emergency AFTER close, never append to the now-closed old record.
    const old = await suspend();
    await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    settled = false;
    const closing = lift().then(result => { settled = true; return result; });
    let added: ReturnType<typeof suspend> | undefined;
    try {
      await waitForTenantLock(() => settled);
      added = suspend([b.tenantId]);
      await new Promise(resolve => setTimeout(resolve, 100));
      await target.query("commit");
    } catch (error) { await target.query("rollback"); await Promise.allSettled([closing, ...(added ? [added] : [])]); throw error; }
    assert.ok((await closing).closed);
    const addition = await added!;
    assert.notEqual(addition.emergency?.id, old.emergency?.id); assert.equal(addition.results[0].outcome, "SUSPENDED");
    assert.equal((await one('select count(*)::int n from "ModuleEmergencyTenant" t join "ModuleEmergency" e on e.id=t."emergencyId" where e."liftedAt" is not null and t."restoredAt" is null')).n, 0);
    assert.ok((await listModuleEmergencies()).some(row => row.id === addition.emergency?.id));
    await clear();
    // Global lifetime locks must be released on error as well as success.
    assert.equal((await one("select count(*)::int n from pg_locks where locktype='advisory' and pid in (select pid from pg_stat_activity where datname=current_database())")).n, 0);
    console.log("PASS: B09-D real restricted/legacy emergency suspend/lift/dry-run, saved actor/target, notices, prior state/dependents, rollback faults, finite pools, CLI, revoked waiter and close-versus-add serialization. No production/provider changes.");
  } finally {
    await target.query("rollback"); await dropFault(); await clear();
    await target.query('update "Role" set permissions=$2 where id=$1', [adminRole.id, adminRole.permissions]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [actor.id]); await target.query('delete from "Role" where id=$1', [roleId]);
    if (enforcement === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = enforcement;
  }
}
