// Generated P0 PostgreSQL fixture only; no providers, server or normal database changes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { query } from "../../src/lib/db/query";
import { getRuntimePool } from "../../src/lib/db/pool";
import { setTenantModuleStatus } from "../../src/lib/server/module-entitlements";
import { resolveModuleAccessRequest } from "../../src/lib/server/module-access";
import { signAuthToken } from "../../src/lib/server/auth";

type Subject = { id: string; tenantId: string };
export async function checkPlatformModules({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const originalFlag = process.env.ENFORCE_TENANT_RLS;
  const actor = { id: randomUUID(), tenantId: null, isPlatformAdmin: true };
  const platformRole = randomUUID(), membership = randomUUID(), automation = randomUUID();
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const scoped = <T>(subject: Subject | null, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject?.tenantId ?? null, userId: subject?.id ?? null, roleId: null, requestId: "B09-parent" }, work);
  const tenants = [a.tenantId, b.tenantId];
  const tracked = ["ModulePausedItem", "TenantModuleAuditLog", "TenantModuleEntitlement", "ModuleAccessRequest", "TenantFeature"];
  const fingerprint = async () => {
    const result = [];
    for (const table of tracked) result.push((await target.query(`select * from "${table}" where "tenantId"=any($1::text[]) order by id`, [tenants])).rows);
    result.push((await target.query('select * from "AutomationV2" where id=$1', [automation])).rows);
    return JSON.stringify(result);
  };
  const clear = async () => {
    await target.query('delete from "Notification" where "tenantId"=any($1::text[]) and data->>\'event\'=\'MODULE_ACCESS_RESOLVED\'', [tenants]);
    for (const table of tracked) await target.query(`delete from "${table}" where "tenantId"=any($1::text[])`, [tenants]);
    await target.query('delete from "AutomationV2" where id=$1', [automation]);
  };
  const seed = async (moduleKey: string, status: string) => target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status) values ($1,$2,$3,$4)', [randomUUID(), a.tenantId, moduleKey, status]);
  const newRequest = async (moduleKey = "AI_COPILOT") => {
    const id = randomUUID();
    await target.query('insert into "ModuleAccessRequest" (id,"tenantId","moduleKey","requestedBy") values ($1,$2,$3,$4)', [id, a.tenantId, moduleKey, a.id]);
    return id;
  };
  const dropFault = () => target.query('drop trigger if exists comm_p0_fail_module on "TenantModuleAuditLog"; drop trigger if exists comm_p0_fail_module on "ModulePausedItem"; drop trigger if exists comm_p0_fail_module on "ModuleAccessRequest"; drop trigger if exists comm_p0_fail_module on "TenantFeature"; drop function if exists comm_p0_fail_module()');
  const sessionIds: string[] = [];
  const bearer = async (subject: { id: string; tenantId: string | null }, claims: Record<string, unknown> = {}) => {
    const sid = randomUUID(); sessionIds.push(sid);
    await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [sid, subject.id, subject.tenantId]);
    return signAuthToken({ sub: subject.id, tenantId: subject.tenantId, email: `${subject.id}@test.invalid`, sid, ...claims });
  };
  const request = (path: string, token: string, body?: unknown) => new Request(`http://localhost/api/platform-admin/${path}`, {
    method: body === undefined ? "GET" : "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // Hold the real module lock, observe a waiting runtime transaction, revoke authority, release.
  const revokeWhileWaiting = async () => {
    await target.query("begin");
    await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`tenant-modules:${a.tenantId}`]);
    let finished = false;
    const pending = scoped(null, () => setTenantModuleStatus(actor, a.tenantId, "AI_COPILOT", "DISABLED"))
      .then(() => { finished = true; return null; }, error => { finished = true; return error; });
    try {
      const deadline = Date.now() + 10000;
      for (;;) {
        await target.query("select pg_stat_clear_snapshot()");
        if ((await one("select exists(select 1 from pg_stat_activity where datname=current_database() and usename=$1 and wait_event='advisory') as waiting", [runtimeRole])).waiting) break;
        assert.ok(!finished && Date.now() < deadline, "Platform change must actually wait on the module lock");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
      await target.query("commit");
    } catch (error) { await target.query("rollback"); await pending; throw error; }
    assert.match(String(await pending), /FORBIDDEN/);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
  };
  try {
    // Existing generated tenants must be empty of this slice's mutable module fixtures.
    for (const table of tracked) assert.equal((await target.query(`select id from "${table}" where "tenantId"=any($1::text[])`, [tenants])).rowCount, 0, table);
    await target.query(`grant select,insert,update,delete on "TenantModuleEntitlement","TenantModuleAuditLog","ModulePausedItem","ModuleAccessRequest","TenantFeature","AutomationV2" to "${runtimeRole}"`);
    await target.query(`grant select on "PlatformModule","Tenant" to "${runtimeRole}"`);
    await target.query(`revoke all on "PlatformAdmin" from "${runtimeRole}"`);
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated B09 platform\',\'{}\',now())', [platformRole]);
    await target.query('insert into "User" (id,email,name,password,"roleId","mfaEnabled","updatedAt") values ($1,$2,\'Generated B09 platform\',\'not-a-login-password\',$3,true,now())', [actor.id, `${actor.id}@test.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, actor.id]);
    const adminToken = await bearer(actor), forgedToken = await bearer(a, { isPlatformAdmin: true });
    const { PATCH: modulePatch } = await import("../../src/app/api/platform-admin/tenants/[id]/modules/[moduleKey]/route");
    const { GET: modulesGet } = await import("../../src/app/api/platform-admin/tenants/[id]/modules/route");
    const { PATCH: flagsPatch, GET: flagsGet } = await import("../../src/app/api/platform-admin/tenants/[id]/feature-flags/route");
    const { PATCH: decisionPatch } = await import("../../src/app/api/platform-admin/module-requests/[id]/route");
    const params = { params: Promise.resolve({ id: a.tenantId, moduleKey: "AI_COPILOT" }) };
    for (const mode of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      assert.equal((await scoped(null, () => modulePatch(request("modules", forgedToken, { status: "DISABLED" }), params))).status, 403);
      const response = await scoped(null, () => modulePatch(request("modules", adminToken, { status: "TRIAL", trialEndsAt: new Date(Date.now() + 86400000).toISOString(), tenantId: b.tenantId }), params));
      assert.equal(response.status, 200, await response.text());
      assert.equal((await one('select status from "TenantModuleEntitlement" where "tenantId"=$1 and "moduleKey"=\'AI_COPILOT\'', [a.tenantId])).status, "TRIAL");
      assert.equal((await one('select "performedBy" from "TenantModuleAuditLog" where "tenantId"=$1 order by "performedAt" desc limit 1', [a.tenantId])).performedBy, actor.id);
      const get = await scoped(null, () => modulesGet(request("modules", adminToken), params));
      assert.equal(get.status, 200); assert.equal((await get.json()).find((row: { key: string }) => row.key === "AI_COPILOT").status, "TRIAL");
      const flags = await scoped(null, () => flagsPatch(request("feature-flags", adminToken, { gamificationEnabled: false, apiAccessEnabled: true }), params));
      assert.equal(flags.status, 200, await flags.text());
      assert.equal((await scoped(null, () => flagsGet(request("feature-flags", adminToken), params))).status, 200);
      const rid = await newRequest();
      assert.equal((await scoped(null, () => decisionPatch(request("module-requests", forgedToken, { decision: "APPROVED" }), { params: Promise.resolve({ id: rid }) }))).status, 403);
      assert.equal((await scoped(null, () => decisionPatch(request("module-requests", adminToken, { decision: "APPROVED" }), { params: Promise.resolve({ id: rid }) }))).status, 200);
      assert.equal((await one('select status,"resolvedBy" from "ModuleAccessRequest" where id=$1', [rid])).resolvedBy, actor.id);
      assert.equal((await target.query('select id from "Notification" where "tenantId"=$1 and "userId"=$2 and data->>\'requestId\'=$3', [a.tenantId, a.id, rid])).rowCount, 1);
      assert.equal((await target.query('select id from "TenantModuleEntitlement" where "tenantId"=$1', [b.tenantId])).rowCount, 0);
      await clear();
      // RLS off does not permit an unverified caller to use the owner pool for module writes.
      for (const wrong of [a, { ...a, isPlatformAdmin: true }, { ...actor, id: randomUUID() }]) await assert.rejects(scoped(null, () => setTenantModuleStatus(wrong, a.tenantId, "AI_COPILOT", "DISABLED")), /FORBIDDEN/);
    }
    process.env.ENFORCE_TENANT_RLS = "true";
    for (const statement of ['update "PlatformAdmin" set "isActive"=false where "userId"=$1', 'update "User" set status=\'INACTIVE\' where id=$1', 'update "User" set "deletedAt"=now() where id=$1']) {
      await target.query(statement, [actor.id]);
      await assert.rejects(scoped(a, () => setTenantModuleStatus(actor, a.tenantId, "AI_COPILOT", "DISABLED")), /FORBIDDEN/);
      await target.query('update "PlatformAdmin" set "isActive"=true where "userId"=$1', [actor.id]);
      await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=null where id=$1', [actor.id]);
    }
    // Even a real platform account with a saved tenant uses the exact target, not its home.
    await target.query('update "User" set "tenantId"=$2 where id=$1', [actor.id, a.tenantId]);
    await scoped(b, async () => {
      await setTenantModuleStatus({ ...actor, tenantId: a.tenantId }, a.tenantId, "AI_COPILOT", "DISABLED");
      assert.equal(getTenantContext()?.tenantId, b.tenantId); assert.equal(getTenantContext()?.requestId, "B09-parent");
      assert.equal((await query('select id from "TenantModuleEntitlement" where "tenantId"=$1', [a.tenantId])).length, 0);
    });
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
    await assert.rejects(scoped(a, () => setTenantModuleStatus({ ...actor, tenantId: a.tenantId }, a.tenantId, "AI_COPILOT", "ENABLED")), /FORBIDDEN/);
    await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    await target.query('update "User" set "tenantId"=null where id=$1', [actor.id]);
    await clear();
    const unchanged = await fingerprint(); await revokeWhileWaiting(); assert.equal(await fingerprint(), unchanged);
    await assert.rejects(scoped(null, () => setTenantModuleStatus(actor, randomUUID(), "AI_COPILOT", "DISABLED")), /TENANT_NOT_FOUND/);
    // Audit/lifecycle failures after an entitlement write must roll the whole operation back.
    await seed("JOURNEY_ORCHESTRATION", "DISABLED");
    await target.query('insert into "AutomationV2" (id,"tenantId",name,trigger,"isActive","updatedAt") values ($1,$2,\'Generated B09 automation\',\'{}\',true,now())', [automation, a.tenantId]);
    const beforeFlags = await fingerprint();
    await target.query("create function comm_p0_fail_module() returns trigger language plpgsql as $$ begin raise exception 'injected B09 failure'; end $$; create trigger comm_p0_fail_module before insert on \"TenantFeature\" for each row execute function comm_p0_fail_module()");
    const failedFlags = await scoped(null, () => flagsPatch(request("feature-flags", adminToken, { automationEnabled: false, apiAccessEnabled: true }), params));
    assert.equal(failedFlags.status, 500); assert.equal(await fingerprint(), beforeFlags); await dropFault();
    for (const table of ["TenantModuleAuditLog", "ModulePausedItem"]) {
      const before = await fingerprint();
      await target.query(`create function comm_p0_fail_module() returns trigger language plpgsql as $$ begin raise exception 'injected B09 failure'; end $$; create trigger comm_p0_fail_module before insert on "${table}" for each row execute function comm_p0_fail_module()`);
      await assert.rejects(scoped(null, () => setTenantModuleStatus(actor, a.tenantId, "AUTOMATIONS", "DISABLED")), /injected B09 failure/);
      assert.equal(await fingerprint(), before); await dropFault();
    }
    assert.equal((await scoped(null, () => setTenantModuleStatus(actor, a.tenantId, "AUTOMATIONS", "DISABLED"))).paused, 1);
    assert.equal((await scoped(null, () => setTenantModuleStatus(actor, a.tenantId, "AUTOMATIONS", "ENABLED"))).restored, 1);
    // A failed decision write must roll back approval's entitlement/audit too.
    const rid = await newRequest(); const before = await fingerprint();
    await target.query("create function comm_p0_fail_module() returns trigger language plpgsql as $$ begin raise exception 'injected B09 failure'; end $$; create trigger comm_p0_fail_module before update on \"ModuleAccessRequest\" for each row execute function comm_p0_fail_module()");
    await assert.rejects(scoped(null, () => resolveModuleAccessRequest(actor, rid, { decision: "APPROVED" })), /injected B09 failure/);
    assert.equal(await fingerprint(), before); await dropFault();
    const race = await scoped(null, () => Promise.allSettled([resolveModuleAccessRequest(actor, rid, { decision: "APPROVED" }), resolveModuleAccessRequest(actor, rid, { decision: "DECLINED" })]));
    assert.equal(race.filter(row => row.status === "fulfilled").length, 1);
    assert.match(String((race.find(row => row.status === "rejected") as PromiseRejectedResult).reason), /MODULE_REQUEST_ALREADY_RESOLVED/);
    await clear();
    await seed("PARTNERS", "ENABLED"); await seed("PAYOUTS", "DISABLED");
    const dependencies = await scoped(null, () => Promise.allSettled([setTenantModuleStatus(actor, a.tenantId, "PAYOUTS", "ENABLED"), setTenantModuleStatus(actor, a.tenantId, "PARTNERS", "DISABLED")]));
    assert.equal(dependencies.filter(row => row.status === "fulfilled").length, 1);
    const states = (await target.query('select "moduleKey",status from "TenantModuleEntitlement" where "tenantId"=$1', [a.tenantId])).rows;
    assert.ok(!(states.find(row => row.moduleKey === "PARTNERS").status === "DISABLED" && states.find(row => row.moduleKey === "PAYOUTS").status === "ENABLED"));
    await clear();
    // Finishing with both runtime connections held proves operations do not nest runtime checkouts.
    const runtime = getRuntimePool(); const held = await Promise.all([runtime.connect(), runtime.connect()]);
    try {
      let finished = false;
      const pending = scoped(null, () => Promise.all([setTenantModuleStatus(actor, a.tenantId, "AI_COPILOT", "DISABLED"), setTenantModuleStatus(actor, b.tenantId, "AI_COPILOT", "DISABLED")])).finally(() => { finished = true; });
      await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(finished, false);
      held.splice(0).forEach(client => client.release());
      await pending;
    } finally { held.forEach(client => client.release()); }
    for (const script of ["scripts/module-switches-smoke.ts", "scripts/module-lifecycle-smoke.ts"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", script], { env: { ...process.env, NODE_ENV: "test", ENFORCE_TENANT_RLS: "false", TENANT_DATABASE_URL: "", REDIS_URL: "" }, encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024 });
      if (result.status !== 0) throw new Error(`Generated legacy module smoke failed (${script}): ${result.error?.message ?? result.stderr.slice(-1800)}`);
      console.log(result.stdout.trim());
    }
    console.log("PASS: B09-A saved platform authority, exact target scoped/legacy module and feature handlers, atomic access decisions, dependency/concurrent decision races, revoked-after-wait denial, lifecycle/audit rollback, parent restoration, two-connection runtime completion and legacy module scripts. Provisioning/bootstrap/emergency checked separately.");
  } finally {
    if (originalFlag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = originalFlag;
    await dropFault(); await clear();
    await target.query('delete from "UserSession" where id=any($1::text[])', [sessionIds]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [actor.id]);
    await target.query('delete from "Role" where id=$1', [platformRole]);
  }
}
