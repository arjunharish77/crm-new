// Used exclusively by the generated P0 database harness. Grants/fixtures here are not a
// production permission list. No normal dev/website data, live login or provider calls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { createTenantScopedUser, updateTenantScopedUser } from "../../src/lib/repositories/auth-admin-postgres";
import { updateTenantScopedUser as updateManagedUser } from "../../src/lib/server/admin";
import { UsageLimitError } from "../../src/lib/server/usage-limits";
import type { UserManagementActor } from "../../src/lib/server/user-management-context";
import { buildApiKeyWriteActor } from "../../src/lib/server/api-keys";

type Subject = { id: string; tenantId: string };
type CreatedUser = { id: string; phone: string | null; status: string };

export async function checkUserManagement(input: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  const { target, runtimeRole, a, b } = input;
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query<{ db: string }>("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  await target.query(`grant select,insert,update,delete on "User","Role","Notification","TenantUsageAlert","TenantUsageLimit","AuditLog" to "${runtimeRole}"`);
  await target.query(`grant select on "Team","PermissionTemplate","TenantConfig" to "${runtimeRole}"`);
  // B04-A routes global admin discovery/delivery through narrow CRM-only helpers.
  // Tenant user/seat checks need no SELECT grant on the global PlatformAdmin table.
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const scoped = <T>(subject: Subject, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject.tenantId, userId: subject.id, roleId: null }, work);
  const [roleA, roleB] = await Promise.all([a, b].map(async user => (await target.query<{ roleId: string }>('select "roleId" from "User" where id=$1', [user.id])).rows[0].roleId));
  const partnerRole = randomUUID(), alternateRole = randomUUID(), platformRole = randomUUID(), alternateRoleB = randomUUID();
  const platformId = randomUUID(), platformMembership = randomUUID();
  const teamId = randomUUID(), templateId = randomUUID();
  const createdIds: string[] = [], sessionIds: string[] = [];
  const enforcement = process.env.ENFORCE_TENANT_RLS;
  const row = async <T>(sql: string, values: unknown[] = []) => (await target.query(sql, values)).rows[0] as T;
  const make = async (tenantId = a.tenantId, roleId = roleA, actor: UserManagementActor | undefined = a, extra: Record<string, unknown> = {}) => {
    const user = await createTenantScopedUser(tenantId, { name: "Generated user", email: `${randomUUID()}@test.invalid`, password: "Generated-Fixture-Only-2026!", roleId, ...extra }, actor) as CreatedUser;
    createdIds.push(user.id);
    return user;
  };
  const seats = async () => Number((await row<{ count: string }>('select count(*) from "User" u join "Role" r on r.id=u."roleId" where u."tenantId"=$1 and u."deletedAt" is null and u.status=\'ACTIVE\' and coalesce((r.permissions->>\'isPartnerRole\')::boolean,false)=false', [a.tenantId])).count);
  try {
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$4,\'Generated partner\',\'{"isPartnerRole":true}\',now()),($2,$4,\'Generated rep\',\'{}\',now()),($3,null,\'Generated platform\',\'{}\',now())', [partnerRole, alternateRole, platformRole, a.tenantId]);
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,\'Generated target role\',\'{}\',now())', [alternateRoleB, b.tenantId]);
    await target.query('update "Role" set permissions=\'{"modules":{"admin":"full"}}\' where id=$1', [roleA]);
    await target.query('insert into "Team" (id,"tenantId",name) values ($1,$2,\'Foreign team fixture\')', [teamId, b.tenantId]);
    await target.query('insert into "PermissionTemplate" (id,"tenantId",name) values ($1,$2,\'Foreign template fixture\')', [templateId, b.tenantId]);
    await target.query('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,\'{"generalSettings":{"defaultPhoneCountry":"US"}}\')', [randomUUID(), b.tenantId]);
    await target.query('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,\'Generated platform admin\',\'not-a-login-password\',$3,now())', [platformId, `${platformId}@test.invalid`, platformRole]);
    await target.query('insert into "PlatformAdmin" (id,"userId",permissions,"updatedAt") values ($1,$2,\'{}\',now())', [platformMembership, platformId]);

    const own = await empty(() => make());
    await empty(() => updateTenantScopedUser(a.tenantId, own.id, { name: "Updated safely", phone: "+91-9876543210", isAvailableForAssignment: false }, a));
    assert.deepEqual(await row<{ name: string; phone: string; tenantId: string }>('select name,phone,"tenantId" from "User" where id=$1', [own.id]), { name: "Updated safely", phone: "+919876543210", tenantId: a.tenantId });
    await assert.rejects(empty(() => updateTenantScopedUser(a.tenantId, b.id, { name: "Foreign write" }, a)), /USER_NOT_FOUND/);
    await assert.rejects(empty(() => make(b.tenantId, roleB, a)), /FORBIDDEN/);
    await assert.rejects(empty(() => make(b.tenantId, roleB, { ...a, isPlatformAdmin: true })), /FORBIDDEN/);
    await assert.rejects(empty(() => createTenantScopedUser(a.tenantId, { name: "No actor", email: `${randomUUID()}@test.invalid`, password: "Generated-Only!", roleId: roleA })), /TENANT_CONTEXT_REQUIRED/);
    for (const [patch, message] of [
      [{ roleId: roleB }, "ROLE_NOT_FOUND_FOR_TENANT"], [{ teamId }, "TEAM_NOT_FOUND_FOR_TENANT"],
      [{ managerId: b.id }, "MANAGER_NOT_FOUND_FOR_TENANT"], [{ permissionTemplateId: templateId }, "PERMISSION_TEMPLATE_NOT_FOUND_FOR_TENANT"],
    ] as const) {
      await assert.rejects(empty(() => updateTenantScopedUser(a.tenantId, own.id, patch, a)), new RegExp(message));
    }

    // The existing context-free owner CLI path stays compatible while RLS remains off.
    process.env.ENFORCE_TENANT_RLS = "false";
    const legacy = await empty(() => createTenantScopedUser(a.tenantId, { name: "Legacy CLI fixture", email: `${randomUUID()}@test.invalid`, password: "Generated-Only!", roleId: roleA })) as CreatedUser;
    createdIds.push(legacy.id);
    await empty(() => updateManagedUser(a.tenantId, legacy.id, { name: "Legacy wrapper update" }));
    await runWithTenantContext({ tenantId: a.tenantId, userId: null, roleId: null }, () => updateManagedUser(a.tenantId, legacy.id, { name: "Legacy scoped job update" }));
    assert.equal((await row<{ name: string }>('select name from "User" where id=$1', [legacy.id])).name, "Legacy scoped job update");
    await target.query('delete from "User" where id=$1', [legacy.id]);
    process.env.ENFORCE_TENANT_RLS = "true";

    await empty(() => updateTenantScopedUser(a.tenantId, own.id, { status: "INACTIVE" }, a));
    const limit = (await seats()) + 1;
    await target.query('insert into "TenantUsageLimit" ("tenantId","maxActiveUsers","maxPartnerLogins","updatedBy","updatedAt") values ($1,$2,1,$3,now())', [a.tenantId, limit, a.id]);
    const race = await empty(() => Promise.allSettled([make(), make()]));
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1, "Exactly one concurrent create gets the last internal seat");
    const refused = race.find(result => result.status === "rejected");
    assert.ok(refused?.status === "rejected" && refused.reason instanceof UsageLimitError && refused.reason.metric === "ACTIVE_USERS");
    assert.equal(await seats(), limit);
    assert.equal(Number((await row<{ count: string }>('select count(*) from "TenantUsageAlert" where "tenantId"=$1 and metric=\'ACTIVE_USERS\'', [a.tenantId])).count), 2);
    assert.equal(Number((await row<{ count: string }>('select count(*) from "Notification" where "tenantId"=$1 and "userId"=$2 and data->>\'metric\'=\'ACTIVE_USERS\'', [a.tenantId, a.id])).count), 2, "Committed seat thresholds notify the tenant admin once per level");

    // Inactive SCIM-style provisioning must not temporarily consume an ACTIVE seat.
    const apiKeyId = randomUUID();
    const apiActor = await scoped(a, () => buildApiKeyWriteActor({ id: apiKeyId, createdBy: a.id, name: "Generated IdP key" }, a.tenantId));
    await assert.rejects(scoped(a, () => buildApiKeyWriteActor({ id: apiKeyId, createdBy: b.id }, a.tenantId)), /API_KEY_OWNER_UNAVAILABLE/);
    const scimActor = { ...apiActor, changeSource: { ...apiActor.changeSource, kind: "SCIM" as const } };
    const inactive = await empty(() => make(a.tenantId, roleA, scimActor, { status: "INACTIVE" }));
    assert.equal(inactive.status, "INACTIVE");
    const secondInactive = await empty(() => make(a.tenantId, roleA, a, { status: "INACTIVE" }));
    await target.query('update "TenantUsageLimit" set "maxActiveUsers"=$2 where "tenantId"=$1', [a.tenantId, limit + 1]);
    const activations = await empty(() => Promise.allSettled([inactive.id, secondInactive.id].map(id => updateTenantScopedUser(a.tenantId, id, { status: "ACTIVE" }, a))));
    assert.equal(activations.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(activations.filter(result => result.status === "rejected" && result.reason instanceof UsageLimitError).length, 1);
    assert.equal(await seats(), limit + 1);

    const activeCandidates = (await target.query<{ id: string }>('select id from "User" where "tenantId"=$1 and id<>$2 and status=\'ACTIVE\' order by id limit 2', [a.tenantId, a.id])).rows;
    assert.equal(activeCandidates.length, 2);
    const partnerRace = await empty(() => Promise.allSettled(activeCandidates.map(user => updateTenantScopedUser(a.tenantId, user.id, { roleId: partnerRole }, a))));
    assert.equal(partnerRace.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(partnerRace.filter(result => result.status === "rejected" && result.reason instanceof UsageLimitError && result.reason.metric === "PARTNER_LOGINS").length, 1);

    // A real INSERT error after seat validation rolls back and must not create warnings for
    // the attempted seat. The same lock/connection can then admit a valid create.
    await target.query('update "TenantUsageLimit" set "maxActiveUsers"=$2 where "tenantId"=$1', [a.tenantId, (await seats()) + 1]);
    await target.query('delete from "TenantUsageAlert" where "tenantId"=$1', [a.tenantId]);
    const countBefore = await seats();
    await assert.rejects(empty(() => make(a.tenantId, roleA, a, { email: `${a.id}@test.invalid` })), (error: unknown) => (error as { code?: string }).code === "23505");
    assert.equal(await seats(), countBefore);
    assert.equal(Number((await row<{ count: string }>('select count(*) from "TenantUsageAlert" where "tenantId"=$1', [a.tenantId])).count), 0);
    await empty(() => make());

    const platform = { id: platformId, tenantId: null, roleId: platformRole, isPlatformAdmin: true };
    const targeted = await scoped(a, async () => {
      const user = await make(b.tenantId, roleB, platform, { phone: "2025550123" });
      assert.equal(getTenantContext()?.tenantId, a.tenantId, "Target scope must restore its caller");
      return user;
    });
    assert.equal(targeted.phone, "+12025550123", "Phone settings use the target tenant inside its transaction");
    const sid = randomUUID(); sessionIds.push(sid);
    await target.query('insert into "UserSession" (id,"tenantId","userId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')', [sid, b.tenantId, targeted.id]);
    await scoped(a, () => updateManagedUser(b.tenantId, targeted.id, { permissionTemplateId: "" }, platform));
    // Changing a role/template actually revokes; providing an unchanged null template does not.
    assert.equal((await row<{ revokedAt: string | null }>('select "revokedAt" from "UserSession" where id=$1', [sid])).revokedAt, null);
    await scoped(a, () => updateManagedUser(b.tenantId, targeted.id, { roleId: alternateRoleB }, platform));
    const platformAudit = await row<{ tenantId: string; userId: string }>('select "tenantId","userId" from "AuditLog" where "entityType"=\'USER_PERMISSIONS\' and "entityId"=$1 order by "createdAt" desc limit 1', [targeted.id]);
    assert.deepEqual(platformAudit, { tenantId: b.tenantId, userId: platformId });
    await scoped(a, () => updateManagedUser(b.tenantId, targeted.id, { status: "INACTIVE" }, platform));
    assert.ok((await row<{ revokedAt: string | null }>('select "revokedAt" from "UserSession" where id=$1', [sid])).revokedAt);
    await target.query('update "PlatformAdmin" set "isActive"=false where id=$1', [platformMembership]);
    await assert.rejects(empty(() => updateTenantScopedUser(b.tenantId, targeted.id, { name: "Revoked platform" }, platform)), /FORBIDDEN/);

    await empty(() => updateManagedUser(a.tenantId, inactive.id, { status: "INACTIVE" }, scimActor));
    await empty(() => updateManagedUser(a.tenantId, inactive.id, { roleId: alternateRole }, scimActor));
    const audit = await row<{ tenantId: string; userId: string | null; metadata: { apiKeyId: string; source: { kind: string } } }>('select "tenantId","userId",metadata from "AuditLog" where "entityType"=\'USER_PERMISSIONS\' and "entityId"=$1 order by "createdAt" desc limit 1', [inactive.id]);
    assert.equal(audit.tenantId, a.tenantId);
    assert.equal(audit.userId, a.id);
    assert.equal(audit.metadata.apiKeyId, scimActor.apiKeyId);
    assert.equal(audit.metadata.source.kind, "SCIM");
    // These existing smoke scripts reproduce the legacy CLI/admin wrapper and anonymous
    // same-tenant job callers. Run only on this generated DB, in separate owner-mode
    // processes with fixture JWT settings, never the developer's configured data/Redis.
    for (const script of ["scripts/module-health-smoke.ts", "scripts/session-revocation-smoke.ts"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", script], {
        env: { ...process.env, NODE_ENV: "test", ENFORCE_TENANT_RLS: "false", TENANT_DATABASE_URL: "", REDIS_URL: "", JWT_SECRET: "local-p0-user-management-smoke-fixture-0123456789" },
        encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024,
      });
      if (result.status !== 0) throw new Error(`Disposable legacy smoke failed (${script}): ${result.error?.message ?? result.stderr.slice(-2000)}`);
      console.log(result.stdout.trim());
    }
    console.log("PASS: real PostgreSQL user-management actor/tenant scope, foreign reference/platform denial, target phone settings, inactive provisioning, concurrent create/reactivation/partner seats, rollback, committed tenant warnings, session revocation and SCIM audit source. Two-connection runtime pool; no provider calls.");
  } finally {
    process.env.ENFORCE_TENANT_RLS = enforcement;
    await target.query('delete from "UserSession" where id=any($1::text[])', [sessionIds]);
    await target.query('delete from "AuditLog" where "entityId"=any($1::text[]) or "userId"=$2', [createdIds, platformId]);
    await target.query('delete from "Notification" where "tenantId"=any($1::text[])', [[a.tenantId, b.tenantId]]);
    await target.query('delete from "TenantUsageAlert" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "TenantUsageLimit" where "tenantId"=$1', [a.tenantId]);
    await target.query('delete from "User" where id=any($1::text[])', [createdIds]);
    await target.query('delete from "PlatformAdmin" where id=$1', [platformMembership]);
    await target.query('delete from "User" where id=$1', [platformId]);
    await target.query('delete from "Role" where id=any($1::text[])', [[partnerRole, alternateRole, platformRole, alternateRoleB]]);
    await target.query('update "Role" set permissions=\'{}\' where id=$1', [roleA]);
    await target.query('delete from "Team" where id=$1', [teamId]);
    await target.query('delete from "PermissionTemplate" where id=$1', [templateId]);
    await target.query('delete from "TenantConfig" where "tenantId"=$1', [b.tenantId]);
  }
}
