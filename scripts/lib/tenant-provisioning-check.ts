// Generated P0 PostgreSQL fixture only. No server, provider or developer database access.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import bcrypt from "bcryptjs";
import type { Client } from "pg";
import { createTenantWithAdmin } from "../../src/lib/repositories/auth-admin-postgres";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { query } from "../../src/lib/db/query";
import { signAuthToken } from "../../src/lib/server/auth";

type Subject = { id: string; tenantId: string };
const SEEDED = ["StageDefinition", "OpportunityType", "ObjectDefinition", "TenantModuleAuditLog", "TenantModuleEntitlement", "TenantUsageLimit", "LeadStatusDefinition", "TenantFeature", "User", "Role"];
export async function checkTenantProvisioning({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const actor = { id: randomUUID(), tenantId: null as string | null };
  const roleId = randomUUID(), membership = randomUUID(), policyId = randomUUID();
  const ids = new Set<string>(), sessionIds: string[] = [];
  const originalPolicies = (await target.query('select id,"minPasswordLength" from "SecurityPolicy" where "tenantId" is null')).rows;
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const strong = () => `Generated-Only-Aa9!${randomUUID()}`;
  const input = () => ({ name: `Generated B09-B ${randomUUID()}`, adminName: "Generated tenant admin", adminEmail: `${randomUUID()}@test.invalid`, adminPassword: strong(), plan: "ENTERPRISE" as const,
    modules: { AI_COPILOT: false, OPPORTUNITIES: false, PAYOUTS: false }, features: { apiAccessEnabled: true, salesGroupsEnabled: false },
    limits: { maxActiveUsers: 1, maxPartnerLogins: 0, maxStorageMb: 64, maxMonthlyMessages: 0 } });
  const create = async (creator: { id: string } | undefined = actor, data = input(), tenantId = randomUUID()) => {
    ids.add(tenantId);
    return createTenantWithAdmin(data, creator, { tenantId });
  };
  const noSeeds = async (id: string) => {
    for (const table of SEEDED) assert.equal((await target.query(`select 1 from "${table}" where "tenantId"=$1`, [id])).rowCount, 0, `${table} must roll back`);
    assert.equal((await target.query('select id from "Tenant" where id=$1', [id])).rowCount, 0);
    assert.equal((await target.query('select id from "PlatformAuditLog" where "targetTenantId"=$1', [id])).rowCount, 0, "B21 platform audit must roll back with the tenant");
  };
  const clear = async () => {
    for (const table of SEEDED) await target.query(`delete from "${table}" where "tenantId"=any($1::text[])`, [[...ids]]);
    await target.query('delete from "Tenant" where id=any($1::text[])', [[...ids]]);
  };
  const verify = async (id: string, userId: string, password: string, creator: string | null) => {
    const tenant = await one('select name,status,plan from "Tenant" where id=$1', [id]);
    assert.equal(tenant.status, "ACTIVE"); assert.equal(tenant.plan, "ENTERPRISE");
    const user = await one('select u.*,r."tenantId" as "roleTenant",r.permissions from "User" u join "Role" r on r.id=u."roleId" where u.id=$1', [userId]);
    assert.equal(user.tenantId, id); assert.equal(user.roleTenant, id); assert.equal(user.status, "ACTIVE"); assert.ok(await bcrypt.compare(password, user.password));
    assert.equal(user.permissions.modules.admin, "full");
    const catalog = (await target.query('select key,"isCore" from "PlatformModule" order by key')).rows;
    const modules = (await target.query('select "moduleKey",status,"updatedBy" from "TenantModuleEntitlement" where "tenantId"=$1 order by "moduleKey"', [id])).rows;
    assert.deepEqual(modules.map(row => row.moduleKey), catalog.map(row => row.key));
    for (const entry of catalog.filter(row => row.isCore)) assert.equal(modules.find(row => row.moduleKey === entry.key).status, "ENABLED");
    for (const key of ["AI_COPILOT", "OPPORTUNITIES", "PAYOUTS", "VOICE_BOT", "COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS", "MCP"]) assert.equal(modules.find(row => row.moduleKey === key).status, "DISABLED");
    assert.ok(modules.every(row => row.updatedBy === creator));
    const audit = (await target.query('select "performedBy",reason from "TenantModuleAuditLog" where "tenantId"=$1', [id])).rows;
    assert.equal(audit.length, catalog.length); assert.ok(audit.every(row => row.performedBy === creator && row.reason === "Initial tenant provisioning"));
    const limits = await one('select "maxActiveUsers","maxPartnerLogins","maxStorageMb","maxMonthlyMessages","updatedBy" from "TenantUsageLimit" where "tenantId"=$1', [id]);
    assert.deepEqual(limits, { maxActiveUsers: 1, maxPartnerLogins: 0, maxStorageMb: 64, maxMonthlyMessages: 0, updatedBy: creator });
    // B21: exactly one platform audit row, in the same transaction, with no password or email.
    const created = (await target.query('select * from "PlatformAuditLog" where action=\'TENANT_CREATED\' and "targetTenantId"=$1', [id])).rows;
    assert.equal(created.length, 1); assert.equal(created[0].actorType, creator ? "PLATFORM_ADMIN" : "SYSTEM"); assert.equal(created[0].actorUserId, creator);
    assert.equal(created[0].after.adminUserId, userId); assert.equal(created[0].after.plan, "ENTERPRISE");
    assert.ok(!JSON.stringify(created[0]).includes(password) && !JSON.stringify(created[0]).includes(user.email) && !JSON.stringify(created[0]).includes(user.password));
    const features = await one('select "opportunityEnabled","payoutsEnabled","salesGroupsEnabled","apiAccessEnabled" from "TenantFeature" where "tenantId"=$1', [id]);
    assert.deepEqual(features, { opportunityEnabled: false, payoutsEnabled: false, salesGroupsEnabled: false, apiAccessEnabled: true });
    assert.deepEqual((await target.query('select key from "LeadStatusDefinition" where "tenantId"=$1 order by "order"', [id])).rows.map(row => row.key), ["NEW", "CONTACTED", "QUALIFIED", "CONVERTED", "LOST"]);
    assert.deepEqual((await target.query('select name from "ObjectDefinition" where "tenantId"=$1 order by name', [id])).rows.map(row => row.name), ["activity", "application", "lead", "opportunity"]);
    const opportunity = await one('select t.id,o.name from "OpportunityType" t join "ObjectDefinition" o on o.id=t."objectId" and o."tenantId"=t."tenantId" where t."tenantId"=$1', [id]);
    assert.equal(opportunity.name, "opportunity");
    assert.deepEqual((await target.query('select name from "StageDefinition" where "tenantId"=$1 and "opportunityTypeId"=$2 order by "order"', [id, opportunity.id])).rows.map(row => row.name), ["New", "Qualified", "Won", "Lost"]);
  };
  const dropFault = async () => {
    for (const table of SEEDED) await target.query(`drop trigger if exists comm_p0_provision_fault on "${table}"`);
    await target.query('drop trigger if exists comm_p0_provision_fault on "Tenant"; drop function if exists comm_p0_provision_fault()');
  };
  const bearer = async (subject: { id: string; tenantId: string | null }, forged = false) => {
    const id = randomUUID(); sessionIds.push(id);
    await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [id, subject.id, subject.tenantId]);
    return signAuthToken({ sub: subject.id, tenantId: subject.tenantId, email: `${subject.id}@test.invalid`, sid: id, isPlatformAdmin: forged });
  };
  try {
    await target.query(`grant select,insert,update,delete on "Tenant",${SEEDED.map(table => `"${table}"`).join(",")} to "${runtimeRole}"`);
    await target.query(`grant select on "PlatformModule","SecurityPolicy" to "${runtimeRole}"; revoke all on "PlatformAdmin" from "${runtimeRole}"`);
    await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated provisioning actor\',\'{}\',now())', [roleId]);
    await target.query('insert into "User" (id,email,name,password,"roleId","mfaEnabled","updatedAt") values ($1,$2,\'Generated provisioning actor\',\'not-a-login-password\',$3,true,now())', [actor.id, `${actor.id}@test.invalid`, roleId]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, actor.id]);
    if (originalPolicies.length) await target.query('update "SecurityPolicy" set "minPasswordLength"=28 where "tenantId" is null');
    else await target.query('insert into "SecurityPolicy" (id,"minPasswordLength","updatedAt") values ($1,28,now())', [policyId]);
    const token = await bearer(actor), forged = await bearer(a, true);
    const { POST } = await import("../../src/app/api/platform-admin/tenants/route");
    const request = (body: unknown, bearerToken = token) => new Request("http://localhost/api/platform-admin/tenants", { method: "POST", headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const mode of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = mode;
      assert.equal((await empty(() => POST(request(input(), forged)))).status, 403);
      // Global policy must not disappear into permissive defaults under null RLS context.
      assert.equal((await empty(() => POST(request({ ...input(), adminPassword: "Shorter-Aa9!12345" })))).status, 400);
      assert.equal((await empty(() => POST(request({ ...input(), tenantId: b.tenantId, actorId: a.id })))).status, 400);
      const body = input(); const response = await empty(() => POST(request(body)));
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json(); ids.add(result.tenantId);
      await verify(result.tenantId, result.userId, body.adminPassword, actor.id);
      for (const creator of [a, { ...a, isPlatformAdmin: true }, { id: randomUUID() }]) await assert.rejects(empty(() => create(creator)), /FORBIDDEN/);
      for (const change of ['update "PlatformAdmin" set "isActive"=false where "userId"=$1', 'update "User" set status=\'INACTIVE\' where id=$1', 'update "User" set "deletedAt"=now() where id=$1']) {
        await target.query(change, [actor.id]); await assert.rejects(empty(() => create(actor)), /FORBIDDEN/);
        await target.query('update "PlatformAdmin" set "isActive"=true where "userId"=$1', [actor.id]);
        await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=null where id=$1', [actor.id]);
      }
      const parallel = await empty(() => Promise.all([create(actor), create(actor)]));
      assert.notEqual(parallel[0].tenantId, parallel[1].tenantId);
      const email = `${randomUUID()}@test.invalid`, raceInputs = [input(), input()];
      for (const entry of raceInputs) entry.adminEmail = email;
      const race = await empty(() => Promise.allSettled(raceInputs.map(entry => create(actor, entry))));
      assert.equal(race.filter(row => row.status === "fulfilled").length, 1);
      assert.equal((race.find(row => row.status === "rejected") as PromiseRejectedResult).reason.code, "23505");
      // Critical seed failures, including the final stage after every other seed, are atomic.
      for (const table of ["TenantUsageLimit", "User", "TenantModuleAuditLog", "StageDefinition"]) {
        const id = randomUUID(); ids.add(id);
        await target.query(`create function comm_p0_provision_fault() returns trigger language plpgsql as $$ begin raise exception 'injected provisioning fault'; end $$; create trigger comm_p0_provision_fault before insert on "${table}" for each row execute function comm_p0_provision_fault()`);
        await assert.rejects(empty(() => create(actor, input(), id)), /injected provisioning fault/);
        await noSeeds(id); await dropFault();
      }
      // Revocation committed during a genuinely blocked seed must prevent commit of all seeds.
      const id = randomUUID(); ids.add(id); const barrier = `comm-p0-provision:${id}`;
      await target.query(`create function comm_p0_provision_fault() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(hashtextextended('${barrier}',0)); return new; end $$; create trigger comm_p0_provision_fault before insert on "StageDefinition" for each row execute function comm_p0_provision_fault()`);
      await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [barrier]);
      let settled = false;
      const pending = empty(() => create(actor, input(), id)).then(() => { settled = true; return null; }, error => { settled = true; return error; });
      try {
        const deadline = Date.now() + 10000;
        for (;;) {
          await target.query("select pg_stat_clear_snapshot()");
          if ((await one(`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event='advisory' and query like '%insert into "StageDefinition"%') as waiting`)).waiting) break;
          assert.ok(!settled && Date.now() < deadline, "Provisioning must reach the held seed lock");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]); await target.query("commit");
      } catch (error) { await target.query("rollback"); await pending; throw error; }
      assert.match(String(await pending), /FORBIDDEN/); await noSeeds(id); await dropFault();
      await target.query('update "PlatformAdmin" set "isActive"=true where id=$1', [membership]);
    }
    process.env.ENFORCE_TENANT_RLS = "true";
    // Exercise the actual actorless repository call, without the fixture helper's default.
    await assert.rejects(empty(() => createTenantWithAdmin(input())), /FORBIDDEN/);
    const { createTenantWithAdmin: serverCreate } = await import("../../src/lib/server/admin");
    await assert.rejects(empty(() => serverCreate(input(), undefined as never)), /FORBIDDEN/);
    await runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: null, requestId: "B09-B-parent" }, async () => {
      const created = await create(actor);
      assert.equal(getTenantContext()?.tenantId, b.tenantId); assert.equal(getTenantContext()?.requestId, "B09-B-parent");
      assert.equal((await query('select id from "User" where id=$1', [created.userId])).length, 0);
    });
    process.env.ENFORCE_TENANT_RLS = "false";
    await assert.rejects(runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestScoped: true }, () => createTenantWithAdmin(input())), /FORBIDDEN/);
    const data = input(), fixed = randomUUID(); ids.add(fixed);
    const demo = await empty(() => createTenantWithAdmin(data, undefined, { tenantId: fixed }));
    await verify(fixed, demo.userId, data.adminPassword, null);
    await assert.rejects(empty(() => createTenantWithAdmin(input(), actor, { tenantId: fixed })), error => (error as { code: string }).code === "23505");
    await verify(fixed, demo.userId, data.adminPassword, null);
    // Real legacy actor-based provisioning smoke now uses a saved platform member too.
    const smoke = spawnSync(process.execPath, ["--import", "tsx", "scripts/tenant-provisioning-smoke.ts"], { env: { ...process.env, NODE_ENV: "test", ENFORCE_TENANT_RLS: "false", TENANT_DATABASE_URL: "", REDIS_URL: "" }, encoding: "utf8", timeout: 60000, maxBuffer: 1024 * 1024 });
    if (smoke.status !== 0) throw new Error(`Generated provisioning smoke failed: ${smoke.error?.message ?? smoke.stderr.slice(-1800)}`);
    console.log(smoke.stdout.trim());
    console.log("PASS: B09-B real provisioning handler/global password policy, saved creator denial, exact target/seeds/limits/module audit, both RLS modes, duplicate-email and parallel creates, four SQL faults, seed-wait revocation rollback, parent restoration and owner actorless fixed-ID compatibility. Bootstrap/emergency remain open.");
  } finally {
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
    await dropFault(); await clear();
    for (const original of originalPolicies) await target.query('update "SecurityPolicy" set "minPasswordLength"=$2 where id=$1', [original.id, original.minPasswordLength]);
    if (!originalPolicies.length) await target.query('delete from "SecurityPolicy" where id=$1', [policyId]);
    await target.query('delete from "UserSession" where id=any($1::text[])', [sessionIds]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [actor.id]);
    await target.query('delete from "Role" where id=$1', [roleId]);
  }
}
