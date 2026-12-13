// Real-schema checks only for the disposable communications P0 harness. No provider calls,
// development data or production role provisioning. Fixture grants are not service grants.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { DEFAULT_SECURITY_POLICY, getEffectiveSecurityPolicy, getEffectiveSecurityPolicyForAuthUser } from "../../src/lib/server/security-policy";
import { resolveMfaRequirement } from "../../src/lib/server/mfa";
import { createUserSession, validateSession } from "../../src/lib/server/sessions";
import { changeExpiredPassword, passwordRuleForResetToken, PasswordPolicyError, resetPasswordWithToken } from "../../src/lib/server/password-policy";
import { signPasswordChangeToken } from "../../src/lib/server/auth";
import { forgetWorkspaceNetworkPolicy, isNetworkAllowedForWorkspace } from "../../src/lib/server/workspace-networks";

type Subject = { id: string; tenantId: string };

export async function checkAuthPolicy(input: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  const { target, runtimeRole, a, b } = input;
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select on "User", "Role", "SecurityPolicy" to "${runtimeRole}"`);
  // B08 now locks the saved user and atomically consumes/rolls back reset tokens even on a
  // weak-password attempt. Fixture-only rights distinguish grant failure from policy denial.
  await target.query(`grant update on "User" to "${runtimeRole}"`);
  await target.query(`grant select,update on "PasswordResetToken" to "${runtimeRole}"`);
  await target.query(`grant select on "Tenant" to "${runtimeRole}"`);
  const withoutContext = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const scoped = <T>(subject: Subject, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject.tenantId, userId: subject.id, roleId: null }, work);
  const policyIds = [randomUUID(), randomUUID(), randomUUID()];
  const platformUserId = randomUUID();
  const platformRoleId = randomUUID();
  const roleA = (await target.query<{ roleId: string }>('select "roleId" from "User" where id=$1', [a.id])).rows[0].roleId;
  const roleB = (await target.query<{ roleId: string }>('select "roleId" from "User" where id=$1', [b.id])).rows[0].roleId;
  const tokenId = randomUUID();
  const token = randomUUID();
  const sessionIds: string[] = [randomUUID(), randomUUID(), randomUUID()];
  const enforcement = process.env.ENFORCE_TENANT_RLS;
  try {
    await target.query('insert into "SecurityPolicy" (id,"tenantId","minPasswordLength","updatedAt") values ($1,null,12,now()),($2,$3,14,now()),($4,$5,20,now())', [policyIds[0], policyIds[1], a.tenantId, policyIds[2], b.tenantId]);
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,\'Generated platform role\',\'{}\',now())', [platformRoleId]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'Generated platform subject\',\'not-a-login-password\',$3,now())', [platformUserId, `${platformUserId}@test.invalid`, platformRoleId]);

    // Both modes must preserve the same policy semantics. No new broad bypass is added to
    // getEffectiveSecurityPolicy: ordinary foreign-tenant reads still see only the fallback.
    for (const flag of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = flag;
      const policies = await withoutContext(() => Promise.all([getEffectiveSecurityPolicyForAuthUser(a), getEffectiveSecurityPolicyForAuthUser(b)]));
      assert.deepEqual(policies.map(policy => policy.minPasswordLength), [14, 20]);
      assert.equal((await scoped(a, () => getEffectiveSecurityPolicy(a.tenantId))).minPasswordLength, 14);
      assert.equal((await withoutContext(() => getEffectiveSecurityPolicyForAuthUser({ id: platformUserId, tenantId: null }))).minPasswordLength, 12);
      await withoutContext(async () => {
        await getEffectiveSecurityPolicyForAuthUser(a);
        assert.equal(getTenantContext()?.tenantId, null, "An auth policy read must not establish a business-data context");
      });
    }
    process.env.ENFORCE_TENANT_RLS = "true";
    assert.equal((await scoped(a, () => getEffectiveSecurityPolicy(b.tenantId))).minPasswordLength, 12);
    await assert.rejects(withoutContext(() => getEffectiveSecurityPolicyForAuthUser({ id: a.id, tenantId: b.tenantId })), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await assert.rejects(withoutContext(() => getEffectiveSecurityPolicyForAuthUser({ id: a.id, tenantId: null })), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await assert.rejects(withoutContext(() => getEffectiveSecurityPolicyForAuthUser({ id: randomUUID(), tenantId: a.tenantId })), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await target.query('update "User" set "deletedAt"=now() where id=$1', [b.id]);
    await assert.rejects(withoutContext(() => getEffectiveSecurityPolicyForAuthUser(b)), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await target.query('update "User" set "deletedAt"=null where id=$1', [b.id]);

    // The adjacent user/role override read is pre-auth too. A different tenant's role cannot
    // supply a requirement; a deliberate user exemption retains its existing precedence.
    await target.query('update "Role" set "mfaRequired"=true where id=$1', [platformRoleId]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(platformUserId, null, "2020-01-01T00:00:00.000Z"))).source, "ROLE");
    await target.query('update "User" set "roleId"=$2 where id=$1', [a.id, platformRoleId]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z"))).source, "ROLE");
    await target.query('update "User" set "roleId"=$2 where id=$1', [a.id, roleA]);
    await target.query('update "Role" set "mfaRequired"=true where id=$1', [roleA]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z"))).source, "ROLE");
    await target.query('update "User" set "mfaRequired"=false where id=$1', [a.id]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z"))).required, false);
    await target.query('update "User" set "mfaRequired"=true where id=$1', [a.id]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z"))).source, "USER_OVERRIDE");
    await target.query('update "User" set "mfaRequired"=null,"roleId"=$2 where id=$1', [a.id, roleB]);
    await target.query('update "Role" set "mfaRequired"=true where id=$1', [roleB]);
    await assert.rejects(withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z")), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await target.query('update "User" set "roleId"=$2 where id=$1', [a.id, roleA]);
    await target.query('update "Role" set "mfaRequired"=false where id=any($1::text[])', [[roleA, roleB]]);
    await target.query('update "SecurityPolicy" set "mfaEnforcementMode"=\'REQUIRED_ALL\',"mfaEnforcedSince"=now()-interval \'30 days\',"mfaGracePeriodDays"=0,"sessionTimeoutMinutes"=1,"maxConcurrentSessions"=1 where id=$1', [policyIds[1]]);
    assert.equal((await withoutContext(() => resolveMfaRequirement(a.id, a.tenantId, "2020-01-01T00:00:00.000Z"))).source, "POLICY_REQUIRED_ALL");

    await target.query('insert into "UserSession" (id,"tenantId","userId","lastActiveAt","expiresAt") values ($1,$2,$3,now()-interval \'2 minutes\',now()+interval \'1 hour\'),($4,$5,$6,now()-interval \'2 minutes\',now()+interval \'1 hour\'),($7,$5,$3,now(),now()+interval \'1 hour\')', [sessionIds[0], a.tenantId, a.id, sessionIds[1], b.tenantId, b.id, sessionIds[2]]);
    assert.deepEqual(await withoutContext(() => validateSession(sessionIds[0])), { valid: false, reason: "IDLE_TIMEOUT" });
    assert.equal((await withoutContext(() => validateSession(sessionIds[1]))).valid, true);
    await assert.rejects(withoutContext(() => validateSession(sessionIds[2])), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
    await target.query('delete from "UserSession" where id=$1', [sessionIds[2]]);
    const created = await withoutContext(() => createUserSession({ userId: a.id, tenantId: a.tenantId }));
    sessionIds.push(created.id);
    assert.equal((await target.query<{ count: string }>('select count(*) from "UserSession" where "userId"=$1 and "revokedAt" is null', [a.id])).rows[0].count, "1");
    assert.equal((await withoutContext(() => validateSession(created.id))).valid, true);

    await target.query('insert into "PasswordResetToken" (id,"userId","tenantId","tokenHash","expiresAt","createdBy") values ($1,$2,$3,$4,now()+interval \'1 hour\',$2)', [tokenId, a.id, a.tenantId, createHash("sha256").update(token).digest("hex")]);
    assert.equal((await withoutContext(() => passwordRuleForResetToken(token)))?.minPasswordLength, 14);
    await assert.rejects(withoutContext(() => resetPasswordWithToken(token, "Short1!")), PasswordPolicyError);
    const pendingPasswordToken = await signPasswordChangeToken(a.id);
    await assert.rejects(withoutContext(() => changeExpiredPassword(a, "Short1!", pendingPasswordToken)), PasswordPolicyError);
    await target.query('update "PasswordResetToken" set "expiresAt"=now()-interval \'1 minute\' where id=$1', [tokenId]);
    assert.equal(await withoutContext(() => passwordRuleForResetToken(token)), null);
    assert.equal(await withoutContext(() => passwordRuleForResetToken(randomUUID())), null);

    // Keep the existing workspace-specific network reader independent from global policy.
    await target.query('update "SecurityPolicy" set "enforceIpRestrictions"=true,"allowedIpRanges"=\'["203.0.113.0/24"]\'::jsonb where id=$1', [policyIds[1]]);
    forgetWorkspaceNetworkPolicy(a.tenantId);
    assert.equal(await withoutContext(() => isNetworkAllowedForWorkspace(a.tenantId, "203.0.113.5")), true);
    assert.equal(await withoutContext(() => isNetworkAllowedForWorkspace(a.tenantId, "198.51.100.5")), false);
    assert.equal(await withoutContext(() => isNetworkAllowedForWorkspace(b.tenantId, "198.51.100.5")), true);

    await target.query('delete from "SecurityPolicy" where id=$1', [policyIds[2]]);
    assert.equal((await withoutContext(() => getEffectiveSecurityPolicyForAuthUser(b))).minPasswordLength, 12);
    assert.equal((await scoped(b, () => getEffectiveSecurityPolicy(b.tenantId))).minPasswordLength, 12);
    await target.query('delete from "SecurityPolicy" where id=$1', [policyIds[0]]);
    assert.equal((await withoutContext(() => getEffectiveSecurityPolicyForAuthUser(b))).minPasswordLength, DEFAULT_SECURITY_POLICY.minPasswordLength);
    assert.equal((await withoutContext(() => getEffectiveSecurityPolicyForAuthUser({ id: platformUserId, tenantId: null }))).minPasswordLength, DEFAULT_SECURITY_POLICY.minPasswordLength);
    console.log("PASS: real PostgreSQL auth policy tenant/global/default precedence, restricted and legacy modes, subject binding/denial, concurrent subjects, MFA overrides/foreign-role denial, idle/concurrent-session policy, reset/expired-password strength and workspace network checks. No complete auth-write/HTTP-flow certification.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = enforcement;
    forgetWorkspaceNetworkPolicy(a.tenantId);
    forgetWorkspaceNetworkPolicy(b.tenantId);
    await target.query('delete from "PasswordResetToken" where id=$1', [tokenId]);
    await target.query('delete from "UserSession" where id=any($1::text[])', [sessionIds]);
    await target.query('delete from "SecurityPolicy" where id=any($1::text[])', [policyIds]);
    await target.query('update "User" set "mfaRequired"=null,"roleId"=$2 where id=$1', [a.id, roleA]);
    await target.query('update "User" set "deletedAt"=null where id=$1', [b.id]);
    await target.query('update "Role" set "mfaRequired"=false where id=any($1::text[])', [[roleA, roleB]]);
    await target.query('delete from "User" where id=$1', [platformUserId]);
    await target.query('delete from "Role" where id=$1', [platformRoleId]);
  }
}
