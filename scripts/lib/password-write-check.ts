// Generated PostgreSQL P0 fixture only. Real password handlers; no provider/server startup.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { query } from "../../src/lib/db/query";
import { changeOwnPassword, changeExpiredPassword, resetPasswordWithToken } from "../../src/lib/server/password-policy";
import { signAuthToken, signMfaPendingToken, signPasswordChangeToken } from "../../src/lib/server/auth";

type Subject = { id: string; tenantId: string };
export async function checkPasswordWrites({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select,insert,update,delete on "User","PasswordHistory","PasswordResetToken","UserSession","AuditLog" to "${runtimeRole}"`);
  await target.query(`grant select on "Tenant","SecurityPolicy" to "${runtimeRole}"`);
  // A new password also ends the person's AI app connections (0213 grants these tables to crm_app itself).
  await target.query(`grant select,delete on "McpSignInCode" to "${runtimeRole}"`);
  await target.query(`grant select,update on "McpConnection" to "${runtimeRole}"`);
  // And the alerts on their devices (0232 grants the table to crm_app itself).
  await target.query(`grant select,delete on "PushDevice" to "${runtimeRole}"`);
  await target.query(`revoke all on "PlatformAdmin" from "${runtimeRole}"`);
  const scoped = <T>(subject: Subject | null, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject?.tenantId ?? null, userId: subject?.id ?? null, roleId: null }, work);
  const flag = process.env.ENFORCE_TENANT_RLS, jwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = `generated-only-${randomUUID()}`;
  const originals = (await target.query('select id,password,"passwordChangedAt",status,"deletedAt" from "User" where id=any($1::text[])', [[a.id, b.id]])).rows;
  const auditBefore = (await target.query<{ id: string }>('select id from "AuditLog" where "userId"=any($1::text[])', [[a.id, b.id]])).rows.map(row => row.id);
  const historyBefore = (await target.query<{ id: string }>('select id from "PasswordHistory" where "userId"=any($1::text[])', [[a.id, b.id]])).rows.map(row => row.id);
  const sessionsBefore = (await target.query('select id,"revokedAt","revokedBy","revokedReason" from "UserSession" where "userId"=any($1::text[])', [[a.id, b.id]])).rows;
  const notificationsBefore = (await target.query<{ id: string }>('select id from "Notification" where "userId"=any($1::text[])', [[a.id, b.id]])).rows.map(row => row.id);
  const tokensBefore = (await target.query('select id,"usedAt" from "PasswordResetToken" where "userId"=any($1::text[])', [[a.id, b.id]])).rows;
  const policyId = randomUUID(), tokenIds: string[] = [];
  const platformId = randomUUID(), platformRole = randomUUID(), membership = randomUUID();
  const strong = () => `Generated-only-Aa9!${randomUUID()}`;
  async function seedPassword(subject: { id: string }, value = strong()) {
    await target.query('update "User" set password=$2,"passwordChangedAt"=now()-interval \'1000 days\' where id=$1', [subject.id, await bcrypt.hash(value, 10)]);
    return value;
  }
  async function token(subject: { id: string; tenantId: string | null } = a, hours = 1) {
    const id = randomUUID(), raw = randomUUID(); tokenIds.push(id);
    await target.query('insert into "PasswordResetToken" (id,"userId","tenantId","tokenHash","expiresAt","createdBy") values ($1,$2,$3,$4,now()+($5::int*interval \'1 hour\'),$2)', [id, subject.id, subject.tenantId, createHash("sha256").update(raw).digest("hex"), hours]);
    return { id, raw };
  }
  async function session(subject: Subject = a) {
    const id = randomUUID();
    await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [id, subject.id, subject.tenantId]);
    return id;
  }
  async function fingerprint() {
    const state = [];
    for (const table of ["User", "PasswordHistory", "PasswordResetToken", "UserSession", "AuditLog"]) state.push((await target.query(`select * from "${table}" where ${table === "User" ? "id" : '"userId"'}=$1 order by id`, [a.id])).rows);
    return createHash("sha256").update(JSON.stringify(state)).digest("hex");
  }
  let requestNo = 1;
  const request = (path: string, body: unknown, bearer?: string) => new Request(`http://localhost/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${requestNo++}`, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  try {
    await target.query('insert into "SecurityPolicy" (id,"tenantId","minPasswordLength","preventPasswordReuse","passwordExpiryDays","updatedAt") values ($1,$2,14,5,90,now())', [policyId, a.tenantId]);
    const { POST: reset } = await import("../../src/app/api/auth/reset-password/route");
    const { POST: expired } = await import("../../src/app/api/auth/change-expired-password/route");
    const { POST: own } = await import("../../src/app/api/auth/change-password/route");
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const old = await seedPassword(a), resetToken = await token(), sibling = await token(), sid = await session(), foreignSid = await session(b);
      const beforeWeak = await fingerprint();
      assert.equal((await scoped(null, () => reset(request("reset-password", { token: resetToken.raw, newPassword: "Short1!" })))).status, 400);
      assert.equal(await fingerprint(), beforeWeak, "Weak password must roll back token consumption too");
      const newPassword = strong();
      const response = await scoped(null, () => reset(request("reset-password", { token: resetToken.raw, newPassword, tenantId: b.tenantId })));
      assert.equal(response.status, 200); assert.deepEqual(await response.json(), { success: true });
      assert.equal(response.headers.get("set-cookie"), null, "Reset never auto-signs in");
      assert.ok(await bcrypt.compare(newPassword, (await target.query('select password from "User" where id=$1', [a.id])).rows[0].password));
      assert.ok((await target.query('select "usedAt" from "PasswordResetToken" where id=$1', [sibling.id])).rows[0].usedAt);
      assert.ok((await target.query('select "revokedAt" from "UserSession" where id=$1', [sid])).rows[0].revokedAt);
      assert.equal((await target.query('select "revokedAt" from "UserSession" where id=$1', [foreignSid])).rows[0].revokedAt, null);
      assert.equal((await scoped(null, () => reset(request("reset-password", { token: resetToken.raw, newPassword: strong() })))).status, 401);
      const invalid = await token(a, -1);
      assert.equal((await scoped(null, () => reset(request("reset-password", { token: invalid.raw, newPassword: strong() })))).status, 401);

      await seedPassword(a);
      const pending = await signPasswordChangeToken(a.id);
      const continuation = await scoped(null, () => expired(request("change-expired-password", { passwordChangeToken: pending, newPassword: strong(), tenantId: b.tenantId })));
      assert.equal(continuation.status, 200);
      assert.ok(continuation.cookies.get("token")?.httpOnly);
      assert.equal((await continuation.json()).access_token, undefined);
      assert.equal((await scoped(null, () => expired(request("change-expired-password", { passwordChangeToken: pending, newPassword: strong() })))).status, 401);
      const mfaPending = await signMfaPendingToken(a.id);
      assert.equal((await scoped(null, () => expired(request("change-expired-password", { passwordChangeToken: mfaPending, newPassword: strong() })))).status, 401);

      const current = await seedPassword(a, old), keep = await session(), revoke = await session();
      const bearer = await signAuthToken({ sub: a.id, tenantId: a.tenantId, email: `${a.id}@test.invalid`, sid: keep });
      assert.equal((await scoped(null, () => own(request("change-password", { currentPassword: "wrong", newPassword: strong() }, bearer)))).status, 400);
      assert.equal((await scoped(null, () => own(request("change-password", { currentPassword: current, newPassword: strong() }, bearer)))).status, 200);
      assert.equal((await target.query('select "revokedAt" from "UserSession" where id=$1', [keep])).rows[0].revokedAt, null);
      assert.ok((await target.query('select "revokedAt" from "UserSession" where id=$1', [revoke])).rows[0].revokedAt);
    }
    process.env.ENFORCE_TENANT_RLS = "true";
    const proof = await token();
    await scoped(b, async () => {
      await resetPasswordWithToken(proof.raw, strong());
      assert.equal(getTenantContext()?.tenantId, b.tenantId);
      assert.equal((await query('select id from "User" where id=$1', [a.id])).length, 0);
      await assert.rejects(changeOwnPassword(a, strong(), strong()), /INVALID_CURRENT_PASSWORD/);
    });
    const same = await token();
    const competing = await scoped(null, () => Promise.allSettled([resetPasswordWithToken(same.raw, strong()), resetPasswordWithToken(same.raw, strong())]));
    assert.equal(competing.filter(row => row.status === "fulfilled").length, 1);
    const rejected = competing.find(row => row.status === "rejected") as PromiseRejectedResult;
    assert.match(rejected.reason.message, /INVALID_OR_EXPIRED_TOKEN/);
    const firstLink = await token(), secondLink = await token();
    const competingLinks = await scoped(null, () => Promise.allSettled([resetPasswordWithToken(firstLink.raw, strong()), resetPasswordWithToken(secondLink.raw, strong())]));
    assert.equal(competingLinks.filter(row => row.status === "fulfilled").length, 1, "Sibling links share the user lock and are invalidated atomically");
    const mismatched = await token();
    await target.query('update "PasswordResetToken" set "tenantId"=$2 where id=$1', [mismatched.id, b.tenantId]);
    const beforeMismatch = await fingerprint();
    await assert.rejects(scoped(null, () => resetPasswordWithToken(mismatched.raw, strong())), /PASSWORD_SUBJECT_UNAVAILABLE/);
    assert.equal(await fingerprint(), beforeMismatch);
    const signablePending = await signPasswordChangeToken(a.id);
    await assert.rejects(scoped(null, () => changeExpiredPassword(b, strong(), signablePending)), /PASSWORD_CHANGE_NO_LONGER_VALID/);
    const current = await seedPassword(a);
    const reuse = await token();
    await assert.rejects(scoped(null, () => resetPasswordWithToken(reuse.raw, current)), /PASSWORD_POLICY_VIOLATION/);
    const sameNew = strong();
    const ownRaces = await scoped(a, () => Promise.allSettled([changeOwnPassword(a, current, sameNew), changeOwnPassword(a, current, sameNew)]));
    assert.equal(ownRaces.filter(row => row.status === "fulfilled").length, 1);

    // Hold the saved User row until after the token expires. The expiry check must use the
    // actual execution clock after waiting, not transaction-start now().
    const expiring = await token();
    await target.query("begin");
    await target.query('select id from "User" where id=$1 for update', [a.id]);
    const waiting = scoped(null, () => Promise.allSettled([resetPasswordWithToken(expiring.raw, strong())]));
    try {
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        await target.query("select pg_catalog.pg_stat_clear_snapshot()");
        if (Number((await target.query("select count(*) as n from pg_catalog.pg_stat_activity where usename=$1 and wait_event='transactionid'", [runtimeRole])).rows[0].n) > 0) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(blocked, "Reset must really wait on the saved user lock");
      await new Promise(resolve => setTimeout(resolve, 30));
      await target.query('update "PasswordResetToken" set "expiresAt"=clock_timestamp()-interval \'1 millisecond\' where id=$1', [expiring.id]);
      await target.query("commit");
      const result = (await waiting)[0] as PromiseRejectedResult;
      assert.equal(result.status, "rejected"); assert.match(result.reason.message, /INVALID_OR_EXPIRED_TOKEN/);
    } finally { await target.query("rollback"); await waiting; }

    // Both runtime connections reach a controlled database barrier while held. Releasing it
    // must let both complete without a third runtime checkout for history/policy/effects.
    const barrier = randomUUID(), links = [await token(a), await token(b)];
    await target.query(`create function public.comm_p0_password_barrier() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(hashtextextended('${barrier}',0)); return new; end $$`);
    await target.query(`create trigger comm_p0_password_barrier before update on "User" for each row execute function public.comm_p0_password_barrier()`);
    await target.query("begin"); await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [barrier]);
    const held = scoped(null, () => Promise.allSettled(links.map(link => resetPasswordWithToken(link.raw, strong()))));
    try {
      let both = false;
      for (let attempt = 0; attempt < 150; attempt++) {
        await target.query("select pg_catalog.pg_stat_clear_snapshot()");
        if (Number((await target.query("select count(*) as n from pg_catalog.pg_stat_activity where usename=$1 and wait_event='advisory'", [runtimeRole])).rows[0].n) === 2) { both = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(both, "Both bounded runtime connections must reach the barrier");
      await target.query("commit");
      assert.ok((await held).every(result => result.status === "fulfilled"));
    } finally {
      await target.query("rollback"); await held;
      await target.query('drop trigger comm_p0_password_barrier on "User"');
      await target.query("drop function public.comm_p0_password_barrier()");
    }

    // Fail each critical statement in turn: every prior password/history/token/session/audit
    // change must be rolled back, not swallowed after partial success.
    await target.query(`create function public.comm_p0_password_fault() returns trigger language plpgsql as $$ begin raise exception 'P0_PASSWORD_FAULT'; end $$`);
    for (const table of ["User", "PasswordHistory", "PasswordResetToken", "UserSession", "AuditLog"] as const) {
      const link = await token(); await session(); const before = await fingerprint();
      const column = table === "User" ? "id" : '"userId"';
      assert.match(a.id, /^[a-f0-9-]+$/);
      await target.query(`create trigger comm_p0_password_fault before insert or update on "${table}" for each row when (new.${column}='${a.id}') execute function public.comm_p0_password_fault()`);
      try { await assert.rejects(scoped(null, () => resetPasswordWithToken(link.raw, strong())), /P0_PASSWORD_FAULT/); }
      finally { await target.query(`drop trigger comm_p0_password_fault on "${table}"`); }
      assert.equal(await fingerprint(), before, `Atomic rollback at ${table}`);
    }
    await target.query("drop function public.comm_p0_password_fault()");
    await seedPassword(a);
    const pending = await signPasswordChangeToken(a.id);
    const expiryRace = await scoped(null, () => Promise.allSettled([changeExpiredPassword(a, strong(), pending), changeExpiredPassword(a, strong(), pending)]));
    assert.equal(expiryRace.filter(row => row.status === "fulfilled").length, 1);

    for (const state of ["INACTIVE", "DELETED", "SUSPENDED"] as const) {
      const link = await token();
      if (state === "SUSPENDED") await target.query('update "Tenant" set status=\'SUSPENDED\' where id=$1', [a.tenantId]);
      else await target.query('update "User" set status=$2,"deletedAt"=$3 where id=$1', [a.id, state === "INACTIVE" ? "INACTIVE" : "ACTIVE", state === "DELETED" ? new Date() : null]);
      await assert.rejects(scoped(null, () => resetPasswordWithToken(link.raw, strong())), /PASSWORD_SUBJECT_UNAVAILABLE/);
      await target.query('update "User" set status=\'ACTIVE\',"deletedAt"=null where id=$1', [a.id]);
      await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1', [a.tenantId]);
    }
    // Null-tenant users need the fixed-purpose, saved active platform-membership branch.
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,\'Generated platform\',\'{}\',now())', [platformRole]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'Generated platform\',\'not-a-password\',$3,now())', [platformId, `${platformId}@test.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [membership, platformId]);
    const platform = { id: platformId, tenantId: null };
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      await seedPassword(platform);
      const link = await token(platform); await scoped(null, () => resetPasswordWithToken(link.raw, strong()));
      await seedPassword(platform);
      const platformPending = await signPasswordChangeToken(platform.id);
      await scoped(null, () => changeExpiredPassword(platform, strong(), platformPending));
    }
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [membership]);
    const invalidPlatform = await token(platform);
    await assert.rejects(scoped(null, () => resetPasswordWithToken(invalidPlatform.raw, strong())), /PASSWORD_SUBJECT_UNAVAILABLE/);
    console.log("PASS: B08 real PG16 password transactions; both RLS modes; actual reset/expired/self-service HTTP handlers; weak/reuse/token replay/purpose, concurrent one-winner, SQL faults at five critical statements, sessions/audit, inactive/deleted/suspended, foreign ambient and null-tenant platform controls. No provider/network-server/browser certification.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = flag;
    if (jwtSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = jwtSecret;
    await target.query('drop function if exists public.comm_p0_password_fault() cascade');
    await target.query('delete from "PasswordResetToken" where id=any($1::text[])', [tokenIds]);
    await target.query('delete from "UserSession" where ("userId"=any($1::text[]) and not(id=any($2::text[]))) or "userId"=$3', [[a.id, b.id], sessionsBefore.map(row => row.id), platformId]);
    for (const row of sessionsBefore) await target.query('update "UserSession" set "revokedAt"=$2,"revokedBy"=$3,"revokedReason"=$4 where id=$1', [row.id, row.revokedAt, row.revokedBy, row.revokedReason]);
    for (const row of tokensBefore) await target.query('update "PasswordResetToken" set "usedAt"=$2 where id=$1', [row.id, row.usedAt]);
    await target.query('delete from "Notification" where "userId"=any($1::text[]) and not(id=any($2::text[]))', [[a.id, b.id], notificationsBefore]);
    await target.query('delete from "PasswordHistory" where ("userId"=any($1::text[]) and not(id=any($2::text[]))) or "userId"=$3', [[a.id, b.id], historyBefore, platformId]);
    await target.query('delete from "AuditLog" where "userId"=any($1::text[]) and not(id=any($2::text[]))', [[a.id, b.id], auditBefore]);
    await target.query('delete from "SecurityPolicy" where id=$1', [policyId]);
    await target.query('delete from "PlatformAdmin" where id=$1', [membership]);
    await target.query('delete from "User" where id=$1', [platformId]);
    await target.query('delete from "Role" where id=$1', [platformRole]);
    for (const row of originals) await target.query('update "User" set password=$2,"passwordChangedAt"=$3,status=$4,"deletedAt"=$5 where id=$1', [row.id, row.password, row.passwordChangedAt, row.status, row.deletedAt]);
    await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1', [a.tenantId]);
  }
}
