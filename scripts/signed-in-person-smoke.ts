/**
 * Local-only real-database check of release D, BE-103 and DB-10 (audit January 2027): who is asking, in two statements.
 *   - the signed-in person is loaded in ONE statement and is, for every kind of person, exactly what the nine or ten
 *     statements before it gave (`personBefore` below is a copy of that code, kept only here);
 *   - the session, its security policy and the idle time are ONE more, with the same answer as the two before;
 *   - both read their rows by a key, and an id that isn't one is "not found";
 *   - a whole signed-in request costs two statements, and a right, a module or a session that is taken away counts on
 *     the very next request;
 *   - the module check of a request asks the database nothing, and a background job's person always does;
 *   - its two counters (the person, the workspace) are one trip to Redis and count as two did; needs REDIS_URL;
 *   - the ten or so report copies of a workspace that are marked stale already are not written again.
 * Temporary workspaces, removed afterwards.
 * Run: tsx scripts/signed-in-person-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import Redis from "ioredis";
import { Client, Pool } from "pg";
import { closePool, getPool } from "../src/lib/db/pool";
import { queryAsSystem, queryOneAsSystem } from "../src/lib/db/query";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { NO_ROW_MEANS_OFF_MODULE_KEYS, moduleStatusWhenNoRow } from "../src/lib/module-availability";
import { getActivePlatformAdminByUserId, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { invalidateReportRollupsForTenant } from "../src/lib/repositories/report-rollups-postgres";
import { getActingUserById } from "../src/lib/server/acting-user";
import { getUserFromToken, signAuthToken } from "../src/lib/server/auth";
import { assertTenantModule } from "../src/lib/server/module-entitlements";
import { assertGeneralRateLimit, checkRateLimit, GENERAL_USER_LIMIT, RateLimitExceededError } from "../src/lib/server/rate-limit";
import { platformUnavailableModules } from "../src/lib/server/platform-modules";
import { getEffectiveSecurityPolicyForAuthUser } from "../src/lib/server/security-policy";
import { createUserSession, validateSession, type SessionRow, type SessionValidation } from "../src/lib/server/sessions";
import { isTenantAdminPermissions } from "../src/lib/tenant-admin";
import { effectiveTenantFeatures } from "../src/lib/tenant-provisioning";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const DEFAULT_TENANT_FEATURE_FLAGS = {
  opportunityEnabled: true, automationEnabled: true, salesGroupsEnabled: true, formBuilderEnabled: true,
  advancedReporting: true, apiAccessEnabled: false, payoutsEnabled: true, gamificationEnabled: true,
};

// ---- The code before release D, copied. Only for the comparison. ----
async function personBefore(userId: string) {
  const userRecord = await queryOneAsSystem<any>(
    'select id, email, name, phone, "tenantId", "roleId", "permissionTemplateId", "mfaEnabled", "teamId", status, "deletedAt", "mustChangePassword", exists (select 1 from "User" report where report."tenantId" = "User"."tenantId" and report."managerId" = "User".id) as "hasReports" from "User" where id::text = $1 limit 1',
    [userId],
  );
  if (!userRecord) return null;

  const [roleRecord, platformAdminRecord, tenantFeatureRecord, salesGroupMemberships, tenantRecord, tenantConfigRecord] = await Promise.all([
    userRecord.roleId
      ? queryOneAsSystem<any>('select id, name, "permissionTemplateId", permissions from "Role" where id::text = $1 and ("tenantId" is null or "tenantId" = $2) limit 1', [String(userRecord.roleId), userRecord.tenantId])
      : Promise.resolve(null),
    getActivePlatformAdminByUserId(userRecord.id),
    userRecord.tenantId
      ? queryOneAsSystem<any>(
          'select "opportunityEnabled", "automationEnabled", "advancedReporting", "apiAccessEnabled", "salesGroupsEnabled", "formBuilderEnabled", "payoutsEnabled", "gamificationEnabled" from "TenantFeature" where "tenantId"::text = $1 limit 1',
          [String(userRecord.tenantId)],
        )
      : Promise.resolve(null),
    userRecord.tenantId
      ? queryAsSystem<{ groupId: string }>('select "groupId" from "SalesGroupMember" where "tenantId"::text = $1 and "userId"::text = $2', [String(userRecord.tenantId), String(userRecord.id)])
      : Promise.resolve([]),
    // Parallelized into the same fan-out (near-zero extra latency) rather than a second
    // round-trip -- needed so getCurrentUser can actually enforce tenant suspension, which
    // changeTenantStatus/the suspend+unsuspend API routes have always updated but nothing has
    // ever checked until now, and so the dashboard can render the maintenance banner.
    userRecord.tenantId
      ? queryOneAsSystem<any>('select status, environment, name from "Tenant" where id::text = $1 limit 1', [String(userRecord.tenantId)])
      : Promise.resolve(null),
    userRecord.tenantId
      ? queryOneAsSystem<any>('select "maintenanceActive", "maintenanceMessage" from "TenantConfig" where "tenantId"::text = $1 limit 1', [String(userRecord.tenantId)])
      : Promise.resolve(null),
  ]);

  // Only explicit non-default overrides are stored -- a module with no row here is
  // enabled, same "missing -> enabled" convention as TenantFeature's defaults, so the
  // client only needs to check `moduleEntitlements[key] !== 'DISABLED' && !== 'SUSPENDED'`.
  const moduleEntitlementRows = userRecord.tenantId
    ? await queryAsSystem<{ moduleKey: string; status: string }>(
        'select "moduleKey", status from "TenantModuleEntitlement" where "tenantId"::text = $1',
        [String(userRecord.tenantId)],
      )
    : [];
  // Unbuilt and platform-off modules read as DISABLED everywhere (module-availability.ts).
  const moduleAvailability = platformUnavailableModules();
  // The Communications modules and MCP are the other way round: no row means off (moduleStatusWhenNoRow), so the
  // browser is told, or it would offer pages the server refuses.
  const moduleEntitlements = {
    ...Object.fromEntries(NO_ROW_MEANS_OFF_MODULE_KEYS.map((key) => [key, moduleStatusWhenNoRow(key)])),
    ...Object.fromEntries(moduleEntitlementRows.map((row) => [row.moduleKey, row.status])),
    ...Object.fromEntries(Object.keys(moduleAvailability).map((key) => [key, "DISABLED"])),
  };

  let salesGroupTemplateIds: string[] = [];
  const groupIds = salesGroupMemberships.map((member) => member.groupId).filter(Boolean);
  if (groupIds.length && userRecord.tenantId) {
    const groups = await queryAsSystem<{ permissionTemplateId: string | null }>(
      'select "permissionTemplateId" from "SalesGroup" where "tenantId"::text = $1 and id::text = any($2::text[])',
      [String(userRecord.tenantId), groupIds.map(String)],
    );
    salesGroupTemplateIds = groups.map((group) => group.permissionTemplateId).filter((id): id is string => !!id);
  }

  const templateIds = [...salesGroupTemplateIds, roleRecord?.permissionTemplateId, userRecord.permissionTemplateId].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const permissionTemplates = templateIds.length && userRecord.tenantId
    ? await queryAsSystem<any>(
        'select id, name, permissions, "isActive" from "PermissionTemplate" where "tenantId"::text = $1 and "isActive" = true and id::text = any($2::text[])',
        [String(userRecord.tenantId), templateIds.map(String)],
      )
    : [];

  const rolePermissions = roleRecord?.permissions ?? null;

  return {
    id: userRecord.id,
    email: userRecord.email,
    name: userRecord.name,
    phone: userRecord.phone ?? null,
    tenantId: userRecord.tenantId,
    roleId: userRecord.roleId,
    // F03 fix (WP04): needed so TEAM-scoped record access (leads-postgres.ts/
    // opportunities-postgres.ts) can resolve "records owned by anyone on my own team" --
    // previously unused here, so a role configured as "TEAM" in the Roles UI silently behaved
    // like "ALL" (no team-membership context was ever available to check against).
    teamId: userRecord.teamId ?? null,
    // Someone reports to them: they see those people's records too (record-scope.ts), so lists offer
    // the owner filter and reports count them as a manager.
    hasReports: userRecord.hasReports === true,
    permissionTemplateId: userRecord.permissionTemplateId ?? null,
    role: roleRecord,
    permissionTemplates: permissionTemplates.sort((a, b) => templateIds.indexOf(a.id) - templateIds.indexOf(b.id)),
    isPlatformAdmin: !!platformAdminRecord,
    platformAdminId: platformAdminRecord?.id ?? null,
    isPartner: !!rolePermissions?.isPartnerRole,
    // Only Admin & Settings at Full makes an admin; "All records" is visibility only.
    isTenantAdmin: isTenantAdminPermissions(rolePermissions),
    features: effectiveTenantFeatures({...DEFAULT_TENANT_FEATURE_FLAGS,...tenantFeatureRecord},moduleEntitlements),
    moduleEntitlements,
    moduleAvailability,
    // Shown in the header and account menu instead of the raw tenant id (UI/UX plan §11.6 M).
    tenantName: tenantRecord?.name ?? null,
    tenantStatus: tenantRecord?.status ?? "ACTIVE",
    tenantEnvironment: tenantRecord?.environment ?? "PRODUCTION",
    maintenanceActive: tenantConfigRecord?.maintenanceActive ?? false,
    maintenanceMessage: tenantConfigRecord?.maintenanceMessage ?? null,
    mfaEnabled: !!userRecord.mfaEnabled,
    // Checked on every request (auth.ts): a deactivated or removed user's sessions stop working.
    status: (userRecord.status as string | null) ?? "ACTIVE",
    deletedAt: (userRecord.deletedAt as string | null) ?? null,
    // WP-10: an administrator-set temporary password not yet replaced (auth.ts gate).
    mustChangePassword: userRecord.mustChangePassword === true,
  };
}

async function sessionBefore(sessionId: string): Promise<SessionValidation> {
  const row = await queryOneAsSystem<SessionRow>('select id, "tenantId", "userId", "userAgent", "ipAddress", "isImpersonation", "impersonatedBy", reason, "createdAt", "lastActiveAt", "expiresAt", "revokedAt", "revokedBy", "revokedReason", "reviewedAt", "reviewedBy", "reviewNote" from "UserSession" where id = $1 limit 1', [sessionId]);
  if (!row) return { valid: false, reason: "NOT_FOUND" };
  if (row.revokedAt) return { valid: false, reason: "REVOKED" };
  if (new Date(row.expiresAt).getTime() <= Date.now()) return { valid: false, reason: "EXPIRED" };
  if (!row.isImpersonation) {
    const policy = await getEffectiveSecurityPolicyForAuthUser({ id: row.userId, tenantId: row.tenantId });
    if (policy.enforceSessionTimeout && Date.now() - new Date(row.lastActiveAt).getTime() > policy.sessionTimeoutMinutes * 60 * 1000) return { valid: false, reason: "IDLE_TIMEOUT" };
  }
  return { valid: true, row };
}
// ---- End of the copy. ----

// Every statement on any pool, outside a transaction or in one.
const statements: string[] = [];
const poolQuery = Pool.prototype.query;
(Pool.prototype as any).query = function (this: Pool, ...args: any[]) {
  statements.push(String(typeof args[0] === "string" ? args[0] : args[0]?.text));
  return (poolQuery as any).apply(this, args);
};
async function counted<T>(work: () => Promise<T>): Promise<{ value: T; statements: number }> {
  const before = statements.length;
  const value = await work();
  return { value, statements: statements.length - before };
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const q = (sql: string, args: unknown[] = []) => getPool().query(sql, args);
  let checks = 0;
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepStrictEqual(actual, expected, label); checks++; };
  const A = randomUUID(), B = randomUUID(), bare = randomUUID(), suspended = randomUUID();
  const tenants = [A, B, bare, suspended];
  const users: string[] = [], roles: string[] = [];
  const outside = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);

  const role = async (tenantId: string | null, permissions: unknown, templateId: string | null = null) => {
    const id = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "permissionTemplateId", "updatedAt") values ($1, $2, $3, $4, $5, now())`, [id, tenantId, `Role ${id.slice(0, 8)}`, JSON.stringify(permissions), templateId]);
    roles.push(id);
    return id;
  };
  const person = async (tenantId: string | null, fields: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const row: Record<string, unknown> = { id, tenantId, email: `who.${id.slice(0, 8)}@smoke.invalid`, name: "Person", password: "x", status: "ACTIVE", updatedAt: new Date(), ...fields };
    const keys = Object.keys(row);
    await q(`insert into "User" (${keys.map((key) => `"${key}"`).join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
    users.push(id);
    return id;
  };
  const template = async (tenantId: string, name: string, isActive = true) => {
    const id = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive") values ($1, $2, $3, $4, $5)`, [id, tenantId, name, JSON.stringify({ fieldPermissions: { lead: { phone: "hidden", score: 1.5 } }, list: [1, null, "ü"] }), isActive]);
    return id;
  };
  const group = async (tenantId: string, templateId: string | null, members: string[]) => {
    const id = randomUUID();
    await q(`insert into "SalesGroup" (id, "tenantId", name, "permissionTemplateId", "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, `Group ${id.slice(0, 8)}`, templateId]);
    for (const userId of members) await q(`insert into "SalesGroupMember" (id, "tenantId", "groupId", "userId") values ($1, $2, $3, $4)`, [randomUUID(), tenantId, id, userId]);
  };
  const setModule = (tenantId: string, key: string, status: string, trialEndsAt: string | null = null) =>
    q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "trialEndsAt", "updatedAt") values ($1, $2, $3, $4, $5, now()) on conflict ("tenantId", "moduleKey") do update set status = excluded.status, "trialEndsAt" = excluded."trialEndsAt"`, [randomUUID(), tenantId, key, status, trialEndsAt]);

  try {
    for (const [id, name, status] of [[A, "Who A", "ACTIVE"], [B, "Who B", "ACTIVE"], [bare, "Who bare", "ACTIVE"], [suspended, "Who suspended", "SUSPENDED"]]) {
      await q(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, $2, $3, now())`, [id, name, status]);
    }
    await q(`insert into "TenantFeature" (id, "tenantId", "apiAccessEnabled", "advancedReporting", "updatedAt") values ($1, $2, true, false, now())`, [randomUUID(), A]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags", "maintenanceActive", "maintenanceMessage") values ($1, $2, '{}', true, 'Back at 6')`, [randomUUID(), A]);
    await setModule(A, "GAMIFICATION", "DISABLED");
    await setModule(A, "PAYOUTS", "SUSPENDED");
    await setModule(A, "MCP", "TRIAL", new Date(Date.now() + 86_400_000).toISOString());
    await setModule(A, "COUNSELING", "ENABLED"); // not built: off for everyone, whatever is saved

    const ofRole = await template(A, "Of the role"), ofPerson = await template(A, "Of the person"), ofGroup = await template(A, "Of a group");
    const off = await template(A, "Switched off", false), foreign = await template(B, "Of another workspace");
    const agentRole = await role(A, { recordAccess: "OWN", modules: { leads: "write" } }, ofRole);
    const adminRole = await role(A, { recordAccess: "ALL", modules: { admin: "full" } });
    const partnerRole = await role(A, { recordAccess: "OWN", isPartnerRole: true });
    const sharedRole = await role(null, { recordAccess: "ALL", platform: true });
    const roleOfB = await role(B, { recordAccess: "ALL", modules: { admin: "full" } });

    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Who team')`, [teamId, A]);
    const manager = await person(A, { roleId: agentRole, permissionTemplateId: ofPerson, phone: "+910000000000", teamId });
    const inGroups = await person(A, { roleId: agentRole, permissionTemplateId: ofPerson, managerId: manager });
    await group(A, ofGroup, [inGroups]);
    await group(A, null, [inGroups]);
    await group(A, ofRole, [inGroups]); // the same template twice: listed once, in the group's place
    const admin = await person(A, { roleId: adminRole, mfaEnabled: true });
    const platform = await person(null, { roleId: sharedRole });
    const platformOfWorkspace = await person(A, { roleId: adminRole });
    const wasPlatform = await person(null, { roleId: sharedRole });
    for (const [userId, active] of [[platform, true], [platformOfWorkspace, true], [wasPlatform, false]] as const) {
      await q(`insert into "PlatformAdmin" (id, "userId", permissions, "isActive", "updatedAt") values ($1, $2, '{}', $3, now())`, [randomUUID(), userId, active]);
    }
    const kinds: Record<string, string> = {
      "a manager with reports": manager,
      "a member of groups with templates": inGroups,
      "an admin with two-factor": admin,
      "a partner": await person(A, { roleId: partnerRole }),
      "a switched-off template": await person(A, { roleId: agentRole, permissionTemplateId: off }),
      "a template of another workspace": await person(A, { roleId: adminRole, permissionTemplateId: foreign }),
      "no role of their own (a role of another workspace)": await person(A, { roleId: roleOfB }),
      "a role shared by all workspaces": await person(A, { roleId: sharedRole }),
      "a platform admin": platform,
      "a platform admin with a workspace": platformOfWorkspace,
      "a former platform admin": wasPlatform,
      "without a workspace, with a role of one": await person(null, { roleId: roleOfB }),
      "a suspended workspace": await person(suspended, { roleId: await role(suspended, { recordAccess: "OWN" }) }),
      "a workspace without settings, features or modules": await person(bare, { roleId: await role(bare, {}) }),
      "another workspace": await person(B, { roleId: roleOfB, permissionTemplateId: foreign }),
      "switched off": await person(A, { roleId: agentRole, status: "INACTIVE" }),
      "removed": await person(A, { roleId: agentRole, deletedAt: new Date() }),
      "with a temporary password": await person(A, { roleId: agentRole, mustChangePassword: true }),
    };
    for (const [kind, id] of Object.entries(kinds)) {
      const before = await personBefore(id);
      const { value: now, statements: cost } = await counted(() => getCurrentUserById(id));
      ok(before && now, `${kind}: found`);
      same(now, before, `${kind}: the same person as before`);
      same(JSON.stringify(now), JSON.stringify(before), `${kind}: the browser gets the same answer`);
      same(cost, 1, `${kind}: one statement`);
    }
    ok((await getCurrentUserById(manager))!.hasReports, "the manager has reports");
    same((await getCurrentUserById(inGroups))!.permissionTemplates.map((row: any) => row.name), ["Of a group", "Of the role", "Of the person"], "templates in their order: groups, role, person");
    for (const id of ["", "not-an-id", "'; select 1", randomUUID()]) same(await getCurrentUserById(id), null, `"${id}" is nobody`);
    same(await getCurrentUserById(undefined as never), null, "no id is nobody");

    // By key, once the tables are of some size.
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") select 'who-' || $3 || n, $1, 'who.' || $3 || n || '@smoke.invalid', 'Many', 'x', $2, now() from generate_series(1, 400) n`, [B, roleOfB, B.slice(0, 8)]);
    await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt") select 'who-' || u.id, u."tenantId", u.id, now() from "User" u where u."tenantId" = $1`, [B]);
    const owner = new Client({ connectionString: d.directDatabaseUrl() }); // only the owner of a table can measure it
    await owner.connect();
    for (const table of ["User", "UserSession", "Role"]) await owner.query(`analyze "${table}"`);
    await owner.end();
    const planOf = async (sql: string, args: unknown[]) => {
      return (await q(`explain ${sql}`, args)).rows.map((row) => row["QUERY PLAN"]).join("\n");
    };
    await getCurrentUserById(manager);
    const personPlan = await planOf(statements.at(-1)!, [manager]);
    ok(personPlan.includes("User_pkey"), `the person is read by their key:\n${personPlan}`);

    // Sessions.
    const session = async (userId: string, tenantId: string | null, fields: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { id: randomUUID(), userId, tenantId, lastActiveAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000), ...fields };
      const keys = Object.keys(row);
      await q(`insert into "UserSession" (${keys.map((key) => `"${key}"`).join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
      return row.id as string;
    };
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await q(`insert into "SecurityPolicy" (id, "tenantId", "sessionTimeoutMinutes", "updatedAt") values ($1, $2, 5, now())`, [randomUUID(), A]);
    await q(`insert into "SecurityPolicy" (id, "tenantId", "sessionTimeoutMinutes", "enforceSessionTimeout", "updatedAt") values ($1, $2, 5, false, now())`, [randomUUID(), B]);
    const sessions: Record<string, [string, string]> = {
      "in use": [await session(manager, A), "valid"],
      "idle for longer than the workspace allows": [await session(manager, A, { lastActiveAt: ago(7) }), "IDLE_TIMEOUT"],
      "idle where the limit is off": [await session(kinds["another workspace"], B, { lastActiveAt: ago(700) }), "valid"],
      "idle for 7 minutes without an own policy": [await session(kinds["a suspended workspace"], suspended, { lastActiveAt: ago(7) }), "valid"],
      "a support session, idle": [await session(manager, A, { isImpersonation: true, impersonatedBy: platform, lastActiveAt: ago(200) }), "valid"],
      "of a platform admin": [await session(platform, null), "valid"],
      "ended": [await session(manager, A, { revokedAt: new Date() }), "REVOKED"],
      "run out": [await session(manager, A, { expiresAt: ago(1) }), "EXPIRED"],
      "that isn't there": ["nothing", "NOT_FOUND"],
    };
    for (const [kind, [id, expected]] of Object.entries(sessions)) {
      const before = await sessionBefore(id);
      const { value: now, statements: cost } = await counted(() => validateSession(id));
      same(now, before, `session ${kind}: the same answer`);
      same(now.valid ? "valid" : now.reason, expected, `session ${kind}`);
      same(cost, 1, `session ${kind}: one statement`);
    }
    for (const [kind, id] of [["of a removed person", await session(kinds.removed, A)], ["with another workspace's id", await session(manager, B)]]) {
      await assert.rejects(sessionBefore(id), /AUTH_POLICY_SUBJECT_NOT_FOUND/);
      await assert.rejects(validateSession(id), /AUTH_POLICY_SUBJECT_NOT_FOUND/, `session ${kind}: refused as before`);
      checks++;
    }
    await validateSession(sessions["in use"][0]);
    const sessionPlan = await planOf(statements.at(-1)!, [[sessions["in use"][0]]]);
    ok(sessionPlan.includes("UserSession_pkey"), `the session is read by its key:\n${sessionPlan}`);

    // A whole request.
    const signIn = async (userId: string, tenantId: string | null) => signAuthToken({ sub: userId, email: "x", name: "x", tenantId, sid: (await createUserSession({ userId, tenantId })).id });
    const token = await signIn(manager, A);
    const inA = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: A, userId: manager, roleId: null }, work);
    const request = <T>(work: (user: NonNullable<Awaited<ReturnType<typeof getUserFromToken>>>) => Promise<T>) => outside(async () => { const user = await getUserFromToken(token); assert.ok(user, "signed in"); return inA(() => work(user)); });
    await request(async () => undefined); // the network rule is read once a minute
    same((await counted(() => request(async () => undefined))).statements, 2, "a signed-in request: two statements before its own work");
    const answer = await request(async (user) => JSON.parse(JSON.stringify(user)));
    ok(!JSON.stringify(answer).includes("trialEndsAt"), "the browser isn't told when a trial ends");

    // The module check of a request.
    const allowed = (user: any, key: string) => assertTenantModule(user, key).then(() => true, (error) => { assert.match(String(error.message), /^MODULE_DISABLED:/); return false; });
    const modules = await counted(() => request(async (user) => [await allowed(user, "LEADS"), await allowed(user, "MCP"), await allowed(user, "GAMIFICATION"), await allowed(user, "PAYOUTS"), await allowed(user, "COUNSELING"), await allowed(user, "PORTALS")]));
    same(modules.value, [true, true, false, false, false, false], "modules of a request");
    same(modules.statements, 2, "six module checks ask the database nothing more");
    await setModule(A, "MCP", "TRIAL", ago(1).toISOString());
    ok(!(await request((user) => allowed(user, "MCP"))), "a trial that has ended is off at once");
    await request(async (user) => {
      ok(await allowed({ tenantId: A }, "LEADS") && !(await allowed({ tenantId: A }, "GAMIFICATION")), "a person without loaded modules: the database is asked");
      await setModule(A, "PAYOUTS", "ENABLED");
      ok(await allowed({ ...user }, "PAYOUTS"), "a copy of the person: the database is asked");
      await setModule(A, "PAYOUTS", "SUSPENDED");
      ok(!(await allowed({ tenantId: B, moduleEntitlements: { MCP: "ENABLED" } }, "MCP")), "a made-up module list isn't believed");
    });
    const job: any = await getActingUserById(admin);
    ok(await inA(() => allowed(job, "LEADS")), "a job's person may");
    await setModule(A, "LEADS", "DISABLED");
    ok(!(await inA(() => allowed(job, "LEADS"))), "a job loaded before the module was switched off is refused");
    ok(!(await request((user) => allowed(user, "LEADS"))), "the next request is refused");
    await setModule(A, "LEADS", "ENABLED");

    // Taken away: gone on the next request.
    await q(`update "User" set "roleId" = $2 where id = $1`, [manager, adminRole]);
    ok((await request(async (user) => user)).isTenantAdmin, "made an admin: at once");
    await q(`update "User" set "roleId" = $2 where id = $1`, [manager, partnerRole]);
    const lowered = await request(async (user) => user);
    ok(!lowered.isTenantAdmin && lowered.isPartner, "no admin any more: at once");
    await q(`update "UserSession" set "revokedAt" = now() where "userId" = $1`, [manager]);
    same(await outside(() => getUserFromToken(token)), null, "a session that was ended: at once");

    // The two counters of a request, on a real Redis.
    if (process.env.REDIS_URL) {
      const redis = new Redis(process.env.REDIS_URL);
      try {
        const who = { id: inGroups, tenantId: A }, mine = `ratelimit:general:user:${inGroups}`, ours = `ratelimit:general:tenant:${A}`;
        const ttl = async (key: string) => { const left = await redis.ttl(key); return left > 50 && left <= 60; };
        await assertGeneralRateLimit(who);
        let trips = 0;
        const send = Redis.prototype.sendCommand;
        (Redis.prototype as any).sendCommand = function (...args: unknown[]) { trips++; return (send as any).apply(this, args); };
        await assertGeneralRateLimit(who);
        Redis.prototype.sendCommand = send;
        same(trips, 1, "both counters: one trip to Redis");
        same([await redis.get(mine), await redis.get(ours)], ["2", "2"], "both have counted both requests");
        ok(await ttl(mine) && await ttl(ours), "both end after a minute");
        await assertGeneralRateLimit({ id: admin, tenantId: null });
        same([await redis.get(`ratelimit:general:user:${admin}`), await redis.get(ours)], ["1", "2"], "a person without a workspace is counted alone");
        await redis.set(mine, GENERAL_USER_LIMIT, "EX", 33);
        const refused = await assertGeneralRateLimit(who).catch((error) => error);
        ok(refused instanceof RateLimitExceededError && refused.retryAfterSeconds === 33, "over the person's limit: refused, with the time left");
        same([await redis.get(mine), await redis.get(ours)], [String(GENERAL_USER_LIMIT + 1), "2"], "a refused request isn't counted for the workspace");
        same((await checkRateLimit({ key: `general:user:${inGroups}`, limit: GENERAL_USER_LIMIT, windowSeconds: 60 })).allowed, false, "the same counter as before");
        await redis.set(mine, 1);
        await redis.set(ours, 30_000, "EX", 21);
        const full = await assertGeneralRateLimit(who).catch((error) => error);
        ok(full instanceof RateLimitExceededError && full.retryAfterSeconds === 21, "over the workspace's limit: refused, with its time left");
        ok(await ttl(mine), "a counter without an end gets one");
        await redis.del(mine, ours, `ratelimit:general:user:${admin}`, `ratelimit-violations:${A}:GENERAL_USER`, `ratelimit-violations:${A}:GENERAL_TENANT`);
      } finally { redis.disconnect(); }
    }

    // BE-113: report copies.
    const copies = async (...states: string[]) => {
      await q(`delete from "ReportRefreshState" where "tenantId" = $1`, [A]);
      for (const [i, status] of states.entries()) await q(`insert into "ReportRefreshState" (id, "tenantId", "reportKey", "scopeType", status, "updatedAt") values ($1, $2, $3, 'ORG', $4, '2020-01-01')`, [randomUUID(), A, `copy_${i}`, status]);
    };
    await copies("FRESH", "STALE", "REFRESHING", "ERROR");
    const written = async () => (await q(`select status, ("updatedAt" > '2021-01-01') as written from "ReportRefreshState" where "tenantId" = $1 order by "reportKey"`, [A])).rows;
    await inA(() => invalidateReportRollupsForTenant(A));
    same(await written(), [{ status: "STALE", written: true }, { status: "STALE", written: false }, { status: "REFRESHING", written: false }, { status: "ERROR", written: false }], "only the fresh copy is written; one marked stale before isn't written again");

    console.log(`PASS: ${checks} checks; who is asking: one statement for the person, one for the session.`);
  } finally {
    await q(`delete from "UserSession" where "userId" = any($1::text[]) or "tenantId" = any($2::text[])`, [users, tenants]);
    await q(`delete from "PlatformAdmin" where "userId" = any($1::text[])`, [users]);
    for (const table of ["ReportRefreshState", "SecurityPolicy", "SalesGroupMember", "SalesGroup", "TenantModuleEntitlement", "TenantConfig", "TenantFeature"]) await q(`delete from "${table}" where "tenantId" = any($1::text[])`, [tenants]);
    await q(`delete from "User" where id = any($1::text[]) or "tenantId" = any($2::text[])`, [users, tenants]);
    await q(`delete from "Role" where id = any($1::text[])`, [roles]);
    await q(`delete from "Team" where "tenantId" = any($1::text[])`, [tenants]);
    await q(`delete from "PermissionTemplate" where "tenantId" = any($1::text[])`, [tenants]);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await closePool();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
