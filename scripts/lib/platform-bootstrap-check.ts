// Generated PostgreSQL P0 fixture only. No external services or running HTTP server.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Client } from "pg";
import { bootstrapPlatformAdmin } from "../../src/lib/repositories/auth-admin-postgres";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { query } from "../../src/lib/db/query";

type Subject = { id: string; tenantId: string };
export async function checkPlatformBootstrap({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  assert.equal((await target.query('select id from "PlatformAdmin" where "isActive"=true')).rowCount, 0);
  const previous = { flag: process.env.ENFORCE_TENANT_RLS, token: process.env.BOOTSTRAP_TOKEN, mode: process.env.NODE_ENV };
  const policyId = randomUUID(), setup = randomUUID(), emails: string[] = [];
  const policies = (await target.query('select id,"minPasswordLength" from "SecurityPolicy" where "tenantId" is null')).rows;
  const input = () => {
    const email = `b09c-${randomUUID()}@test.invalid`; emails.push(email);
    return { name: "Generated bootstrap", email, password: `Generated-Only-Aa9!${randomUUID()}` };
  };
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const snapshot = async () => {
    const rows = [];
    for (const table of ["Role", "User", "PlatformAdmin"]) rows.push((await target.query(`select * from "${table}" order by id`)).rows);
    return JSON.stringify(rows);
  };
  const clear = async () => {
    const users = (await target.query('select id,"roleId" from "User" where email=any($1::text[])', [emails])).rows;
    await target.query('delete from "PlatformAdmin" where "userId"=any($1::text[])', [users.map(row => row.id)]);
    await target.query('delete from "User" where id=any($1::text[])', [users.map(row => row.id)]);
    await target.query('delete from "Role" where id=any($1::text[])', [users.map(row => row.roleId)]);
  };
  const dropFault = async () => {
    for (const table of ["Role", "User", "PlatformAdmin"]) await target.query(`drop trigger if exists comm_p0_bootstrap_fault on "${table}"`);
    await target.query('drop function if exists comm_p0_bootstrap_fault(); drop trigger if exists comm_p0_bootstrap_scope on "User"; drop function if exists comm_p0_bootstrap_scope()');
  };
  const verify = async (email: string, password: string) => {
    const row = (await target.query('select u.*,r."tenantId" as "roleTenant",r.permissions as "rolePermissions",p."isActive",p."canImpersonate" from "User" u join "Role" r on r.id=u."roleId" join "PlatformAdmin" p on p."userId"=u.id where u.email=$1', [email.toLowerCase()])).rows[0];
    assert.ok(row); assert.equal(row.tenantId, null); assert.equal(row.roleTenant, null); assert.equal(row.status, "ACTIVE");
    assert.equal(row.rolePermissions.platform, true); assert.equal(row.isActive, true); assert.equal(row.canImpersonate, true);
    assert.ok(await bcrypt.compare(password, row.password));
    assert.equal((await target.query('select id from "PlatformAdmin" where "isActive"=true')).rowCount, 1);
    // B21: the setup and the membership it created are both recorded, attributed to the setup.
    const audit = (await target.query('select action,"actorType","actorUserId",channel from "PlatformAuditLog" where "actorUserId"=$1 order by action', [row.id])).rows;
    assert.deepEqual(audit, [
      { action: "PLATFORM_ADMIN_MEMBERSHIP_CHANGED", actorType: "BOOTSTRAP", actorUserId: row.id, channel: "SETUP" },
      { action: "PLATFORM_BOOTSTRAP_COMPLETED", actorType: "BOOTSTRAP", actorUserId: row.id, channel: "SETUP" },
    ]);
  };
  try {
    if (policies.length) await target.query('update "SecurityPolicy" set "minPasswordLength"=28 where "tenantId" is null');
    else await target.query('insert into "SecurityPolicy" (id,"minPasswordLength","updatedAt") values ($1,28,now())', [policyId]);
    const { POST } = await import("../../src/app/api/auth/bootstrap/route");
    const { GET } = await import("../../src/app/api/auth/bootstrap/status/route");
    const request = (data: ReturnType<typeof input>, token: string | undefined = setup) => new Request("http://localhost/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...data, setupToken: token }) });
    const original = await snapshot();
    Object.assign(process.env, { NODE_ENV: "production" }); process.env.BOOTSTRAP_TOKEN = "";
    assert.equal((await empty(() => POST(request(input())))).status, 403);
    Object.assign(process.env, { NODE_ENV: previous.mode }); process.env.BOOTSTRAP_TOKEN = setup;
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      assert.deepEqual(await (await empty(() => GET())).json(), { needsBootstrap: true });
      assert.equal((await empty(() => POST(request(input(), "wrong")))).status, 403);
      assert.equal((await empty(() => POST(request(input(), "")))).status, 403);
      assert.equal((await empty(() => POST(request({ ...input(), password: "Shorter-Aa9!12345" })))).status, 400);
      assert.equal(await snapshot(), original, "Invalid token/password must leave no platform seeds");
      const chosen = input(); const response = await empty(() => POST(request(chosen)));
      assert.equal(response.status, 200, await response.clone().text()); assert.deepEqual(await response.json(), { success: true });
      assert.equal(response.headers.get("set-cookie"), null); await verify(chosen.email, chosen.password);
      assert.deepEqual(await (await empty(() => GET())).json(), { needsBootstrap: false });
      const complete = await snapshot(); assert.equal((await empty(() => POST(request(input())))).status, 400);
      assert.equal(await snapshot(), complete); await clear(); assert.equal(await snapshot(), original);
      for (const table of ["Role", "User", "PlatformAdmin"]) {
        await target.query(`create function comm_p0_bootstrap_fault() returns trigger language plpgsql as $$ begin raise exception 'injected bootstrap fault'; end $$; create trigger comm_p0_bootstrap_fault before insert on "${table}" for each row execute function comm_p0_bootstrap_fault()`);
        await assert.rejects(empty(() => bootstrapPlatformAdmin(input())), /injected bootstrap fault/);
        assert.equal(await snapshot(), original); await dropFault();
      }
      const candidates = [input(), input()];
      const race = await empty(() => Promise.allSettled(candidates.map(data => bootstrapPlatformAdmin(data))));
      assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
      assert.match(String((race.find(result => result.status === "rejected") as PromiseRejectedResult).reason), /BOOTSTRAP_ALREADY_COMPLETE/);
      const winner = candidates[(race[0].status === "fulfilled") ? 0 : 1]; await verify(winner.email, winner.password);
      await clear(); assert.equal(await snapshot(), original);
      // A genuinely queued bootstrap must recheck the saved one-time condition after the lock.
      await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended('platform-bootstrap',0))");
      const outsider = input(), outsiderRole = randomUUID(), outsiderId = randomUUID();
      let settled = false;
      const queued = empty(() => bootstrapPlatformAdmin(input())).then(() => { settled = true; return null; }, error => { settled = true; return error; });
      try {
        const deadline = Date.now() + 10000;
        for (;;) {
          await target.query("select pg_stat_clear_snapshot()");
          const waiting = (await target.query("select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event='advisory') as waiting")).rows[0].waiting;
          if (waiting) break;
          assert.ok(!settled && Date.now() < deadline, "Bootstrap must actually reach the held lock");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        await target.query('insert into "Role" (id,name,permissions,"updatedAt") values ($1,\'Generated competing setup\',\'{}\',now())', [outsiderRole]);
        await target.query('insert into "User" (id,email,name,password,"roleId","updatedAt") values ($1,$2,\'Generated competing setup\',\'not-a-login-password\',$3,now())', [outsiderId, outsider.email, outsiderRole]);
        await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [randomUUID(), outsiderId]);
        await target.query("commit");
      } catch (error) { await target.query("rollback"); await queued; throw error; }
      assert.match(String(await queued), /BOOTSTRAP_ALREADY_COMPLETE/);
      assert.equal((await target.query('select id from "PlatformAdmin" where "isActive"=true')).rowCount, 1);
      await clear(); assert.equal(await snapshot(), original);
    }
    // Neither a foreign parent nor stale settings on a borrowed owner connection may be
    // attributed to the new account. Block both runtime clients and one owner client too.
    process.env.ENFORCE_TENANT_RLS = "true";
    await target.query(`create function comm_p0_bootstrap_scope() returns trigger language plpgsql as $$ begin
      if new.email like 'b09c-%' and (coalesce(current_setting('app.tenant_id',true),'')<>'' or coalesce(current_setting('app.user_id',true),'')<>'' or coalesce(current_setting('app.role_id',true),'')<>'') then raise exception 'bootstrap inherited context'; end if; return new; end $$;
      create trigger comm_p0_bootstrap_scope before insert on "User" for each row execute function comm_p0_bootstrap_scope()`);
    const heldOwner = await getPool().connect(), reusable = await getPool().connect();
    const old = (await reusable.query("select pg_backend_pid() as pid,current_setting('app.tenant_id',true) as tenant,current_setting('app.user_id',true) as actor,current_setting('app.role_id',true) as role")).rows[0];
    await reusable.query("select set_config('app.tenant_id',$1,false),set_config('app.user_id',$2,false),set_config('app.role_id',$3,false)", [b.tenantId, b.id, randomUUID()]); reusable.release();
    const runtime = await Promise.all([getRuntimePool().connect(), getRuntimePool().connect()]);
    let pending: Promise<unknown> | undefined; let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const chosen = input();
      pending = runWithTenantContext({ tenantId: a.tenantId, userId: a.id, roleId: null, requestId: "bootstrap-parent" }, async () => {
        await bootstrapPlatformAdmin(chosen);
        assert.equal(getTenantContext()?.tenantId, a.tenantId); assert.equal(getTenantContext()?.requestId, "bootstrap-parent");
      });
      await Promise.race([pending, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Bootstrap required another pooled connection")), 10000); })]);
      await verify(chosen.email, chosen.password);
    } finally {
      if (timeout) clearTimeout(timeout);
      runtime.forEach(client => client.release());
      heldOwner.release();
      await pending?.catch(() => undefined);
      const clients = await Promise.all([getPool().connect(), getPool().connect()]);
      try {
        for (const client of clients) if ((await client.query("select pg_backend_pid() as pid")).rows[0].pid === old.pid) {
          await client.query("select set_config('app.tenant_id',$1,false),set_config('app.user_id',$2,false),set_config('app.role_id',$3,false)", [old.tenant ?? "", old.actor ?? "", old.role ?? ""]);
        }
      } finally { clients.forEach(client => client.release()); }
    }
    await runWithTenantContext({ tenantId: a.tenantId, userId: a.id, roleId: null }, async () => {
      assert.equal((await query('select id from "User" where email=any($1::text[])', [emails])).length, 0);
    });
    await clear(); assert.equal(await snapshot(), original);
    console.log("PASS: B09-C bootstrap real setup/status handlers, token/production guard, same-client global password policy, both RLS modes, complete three-seed rollback, one-winner setup race and under-lock recheck, stale owner settings/foreign parent denial, held runtime/owner pool completion. Emergency controls checked separately.");
  } finally {
    await dropFault(); await clear();
    for (const policy of policies) await target.query('update "SecurityPolicy" set "minPasswordLength"=$2 where id=$1', [policy.id, policy.minPasswordLength]);
    if (!policies.length) await target.query('delete from "SecurityPolicy" where id=$1', [policyId]);
    for (const [key, value] of [["ENFORCE_TENANT_RLS", previous.flag], ["BOOTSTRAP_TOKEN", previous.token], ["NODE_ENV", previous.mode]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
}
