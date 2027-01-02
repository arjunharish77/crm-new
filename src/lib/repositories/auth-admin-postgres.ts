import { NO_ROW_MEANS_OFF_MODULE_KEYS, moduleStatusWhenNoRow } from "@/lib/module-availability";
import { type TenantProvisioningInput, resolveTenantProvisioning, effectiveTenantFeatures, type PlatformModuleOption } from "@/lib/tenant-provisioning";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import type { AppUserContext } from "@/lib/db/context";
import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import { query, queryOne, execute, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { AdminChangeRefusedError, keepAnAdmin, OWN_ACCOUNT_MESSAGE, roleInUse, templateInUse } from "@/lib/server/admin-guard";
import { assertSeatAvailable, evaluateSeatUsageThresholds, lockTenantSeats, UsageLimitError } from "@/lib/server/usage-limits";
import { withUserManagementContext, type UserManagementActor } from "@/lib/server/user-management-context";
import { writeAuditRow } from "@/lib/server/audit-write";
import { writePlatformAuditRow } from "@/lib/server/platform-audit";
import { seedDefaultLeadStatuses } from "@/lib/repositories/lead-statuses-postgres";
import { tenantPhoneColumns } from "@/lib/server/phone";
import { platformUnavailableModules } from "@/lib/server/platform-modules";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { withClient } from "@/lib/db/pool";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { rememberLoadedModules, type LoadedModuleRow } from "@/lib/server/request-modules";

type RoleInput = {
  name: string;
  description?: string;
  permissionTemplateId?: string | null;
  permissions: {
    modules: Record<string, string>;
    recordAccess: string;
    isPartnerRole?: boolean;
  };
};

type PermissionTemplateInput = {
  name: string;
  description?: string;
  permissions: Record<string, unknown>;
  isActive?: boolean;
};

type CreateUserInput = {
  name: string;
  email: string;
  phone?: string | null;
  password: string;
  status?: "ACTIVE" | "INACTIVE";
  roleId: string;
  permissionTemplateId?: string;
  teamId?: string;
  managerId?: string;
  skills?: Record<string, string[] | string>;
  // WP-10: set by server code only (never from a request body) when an administrator chose the
  // password: the user must set their own before normal access.
  mustChangePassword?: boolean;
};

type UpdateUserInput = {
  name?: string;
  phone?: string | null;
  roleId?: string;
  permissionTemplateId?: string;
  teamId?: string;
  managerId?: string;
  skills?: Record<string, string[] | string>;
  status?: string;
  isAvailableForAssignment?: boolean;
};

type CreateTenantInput = TenantProvisioningInput;

type TenantFeatureFlags = {
  opportunityEnabled: boolean;
  automationEnabled: boolean;
  salesGroupsEnabled: boolean;
  formBuilderEnabled: boolean;
  advancedReporting: boolean;
  apiAccessEnabled: boolean;
  payoutsEnabled: boolean;
  gamificationEnabled: boolean;
};

const DEFAULT_TENANT_FEATURE_FLAGS: TenantFeatureFlags = {
  opportunityEnabled: true,
  automationEnabled: true,
  salesGroupsEnabled: true,
  formBuilderEnabled: true,
  advancedReporting: true,
  apiAccessEnabled: false,
  payoutsEnabled: true,
  gamificationEnabled: true,
};

function asUuidOrNull(value: unknown) {
  const text = typeof value === "string" ? value : "";
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text) ? text : null;
}

function cleanPatch(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

async function insertReturning<T>(
  table: string,
  row: Record<string, unknown>,
  returning: string,
  client?: Queryable,
): Promise<T> {
  const columns = Object.keys(row);
  const values = columns.map((column) => row[column]);
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
  const quotedColumns = columns.map((column) => `"${column}"`).join(", ");
  const result = await queryOne<T & Record<string, unknown>>(
    `insert into "${table}" (${quotedColumns}) values (${placeholders}) returning ${returning}`,
    values,
    client,
  );
  if (!result) throw new Error(`${table.toUpperCase()}_INSERT_FAILED`);
  return result as T;
}

async function updateReturning<T>(
  table: string,
  patch: Record<string, unknown>,
  whereSql: string,
  whereValues: unknown[],
  returning: string,
  client?: Queryable,
): Promise<T> {
  const cleaned = cleanPatch(patch);
  const columns = Object.keys(cleaned);
  if (!columns.length) throw new Error(`${table.toUpperCase()}_EMPTY_UPDATE`);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const values = columns.map((column) => cleaned[column]);
  const result = await queryOne<T & Record<string, unknown>>(
    `update "${table}" set ${assignments} ${whereSql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + values.length}`)} returning ${returning}`,
    values.concat(whereValues),
    client,
  );
  if (!result) throw new Error(`${table.toUpperCase()}_NOT_FOUND`);
  return result as T;
}

// WP07 (F04) pre-auth/system inventory: PRE_AUTH, disposition B -- this is the login flow's own
// cross-tenant bootstrap lookup (searching by email BEFORE any tenant is known), so it must run
// on the unrestricted system pool explicitly rather than depend on ENFORCE_TENANT_RLS staying
// off. See 25_AUDIT_REMEDIATION_PLAN.md "## WP07 pre-auth/system path inventory".
export async function getLoginUserByEmail(email: string) {
  return queryOneAsSystem<{
    id: string;
    email: string;
    name: string;
    password: string | null;
    tenantId: string | null;
    roleId: string | null;
    status: string | null;
    mfaEnabled: boolean;
    mfaRequired: boolean | null;
    createdAt: string;
    passwordChangedAt: string | null;
  }>(
    'select id, email, name, password, "tenantId", "roleId", status, "mfaEnabled", "mfaRequired", "createdAt", "passwordChangedAt" from "User" where lower(email) = lower($1) limit 1',
    [email],
  );
}

// Same shape as getLoginUserByEmail, by id -- used by the MFA-verify step (auth/mfa/verify),
// which only has the userId from the short-lived MFA-pending token's `sub` claim, not the
// original login email. Re-verifying status here (not just trusting the earlier password-check
// step already did) means a user can't bypass the deactivated/suspended checks by completing
// login through this second step instead of the first.
// WP07 (F04): PRE_AUTH, disposition B -- called only from the MFA-verify and
// change-expired-password continuations, both of which have nothing but a bare userId from a
// short-lived pending token and no session/tenant context established yet.
export async function getLoginUserById(id: string) {
  return queryOneAsSystem<{
    id: string;
    email: string;
    name: string;
    password: string | null;
    tenantId: string | null;
    roleId: string | null;
    status: string | null;
    mfaEnabled: boolean;
    mfaRequired: boolean | null;
    createdAt: string;
    passwordChangedAt: string | null;
  }>(
    'select id, email, name, password, "tenantId", "roleId", status, "mfaEnabled", "mfaRequired", "createdAt", "passwordChangedAt" from "User" where id = $1 limit 1',
    [id],
  );
}

// WP07 (F04): PRE_AUTH, disposition B -- called from login/mfa-verify/change-expired-password
// (all pre-session) and from the platform-admin notifications/SSE route right after the token's
// own tenant is resolved. "Tenant" is the tenant registry itself (its PK is the tenant id, no
// separate tenantId column), so a lookup by a single explicit id here can never leak a
// different tenant's data -- always safe on the system pool regardless of caller.
export async function isTenantSuspended(tenantId: string | null) {
  if (!tenantId) return false;
  const tenant = await queryOneAsSystem<{ status: string }>('select status from "Tenant" where id = $1 limit 1', [tenantId]);
  return tenant?.status === "SUSPENDED";
}

/** isTenantSuspended for the workspaces of all open live streams at once (live-stream-checks.ts); same disposition. */
export async function suspendedTenantIds(tenantIds: string[]): Promise<Set<string>> {
  if (!tenantIds.length) return new Set();
  const rows = await queryAsSystem<{ id: string }>(`select id from "Tenant" where id = any($1::text[]) and status = 'SUSPENDED'`, [tenantIds]);
  return new Set(rows.map((row) => row.id));
}

// WP07 (F04): PRE_AUTH, disposition B -- "PlatformAdmin" is a global (non-tenant-scoped) table,
// and every caller of this function (login, mfa-verify, change-expired-password,
// getCurrentUserById's own bootstrap below) runs before/without an established tenant context.
export async function getActivePlatformAdminByUserId(userId: string) {
  return queryOneAsSystem<{ id: string; isActive: boolean }>(
    'select id, "isActive" from "PlatformAdmin" where "userId"::text = $1 and "isActive" = true limit 1',
    [userId],
  );
}

// WP07 (F04): PRE_AUTH, disposition B -- runs before any user/session/tenant exists at all (the
// very first platform admin has not been created yet).
export async function getBootstrapStatus() {
  const row = await queryOneAsSystem<{ id: string }>('select id from "PlatformAdmin" where "isActive" = true limit 1');
  return { needsBootstrap: !row };
}

export async function bootstrapPlatformAdmin(input: { name: string; email: string; password: string }) {
  const status = await getBootstrapStatus();
  if (!status.needsBootstrap) throw new Error("BOOTSTRAP_ALREADY_COMPLETE");

  const roleId = randomUUID();
  const userId = randomUUID();
  const platformAdminId = randomUUID();
  const passwordHash = await bcrypt.hash(input.password, 10);
  const now = new Date().toISOString();

  // Fixed-purpose platform bootstrap: there is no tenant or saved actor yet. This private
  // body never accepts arbitrary SQL/callbacks and is not a tenant/service execution API.
  // HTTP callers retain the setup-token guard; trusted CI callers retain the one-time guard.
  await withClient(async (tx) => {
    await tx.query("begin");
    try {
      await tx.query("select set_config('app.tenant_id','',true),set_config('app.user_id','',true),set_config('app.role_id','',true)");
      // S10: two setup requests racing each other used to both pass the check above. The lock and
      // the re-check inside the transaction let only the first one create an admin.
      await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", ["platform-bootstrap"]);
      const existing = await tx.query('select id from "PlatformAdmin" where "isActive" = true limit 1');
      if (existing.rows.length) throw new Error("BOOTSTRAP_ALREADY_COMPLETE");
      // Use this same platform client: ordinary null-tenant RLS reads cannot see global policy.
      const policy = await getEffectiveSecurityPolicy(null, tx);
      const { validatePasswordStrength, PasswordPolicyError } = await import("@/lib/server/password-policy");
      const errors = validatePasswordStrength(input.password, policy);
      if (errors.length) throw new PasswordPolicyError(errors);
      await insertReturning("Role", {
        id: roleId,
        tenantId: null,
        name: "Super Admin",
        description: "Platform administrator with full access",
        permissions: { modules: { leads: "full", opportunities: "full", activities: "full", admin: "full" }, recordAccess: "ALL", platform: true },
        createdAt: now,
        updatedAt: now,
      }, "id", tx);
      await insertReturning("User", {
        id: userId,
        tenantId: null,
        email: input.email.toLowerCase(),
        name: input.name,
        password: passwordHash,
        status: "ACTIVE",
        roleId,
        passwordChangedAt: now,
        createdAt: now,
        updatedAt: now,
      }, "id", tx);
      // B21: the membership trigger attributes this insert to the first-admin setup (only for the
      // admin being created, inside this transaction); everything else is recorded as DATABASE.
      await tx.query("select set_config('app.audit_actor_type', 'BOOTSTRAP', true), set_config('app.user_id', $1, true)", [userId]);
      await insertReturning("PlatformAdmin", {
        id: platformAdminId,
        userId,
        permissions: { tenants: true, users: true, roles: true, billing: true },
        canImpersonate: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      }, "id", tx);
      await writePlatformAuditRow(tx, {
        actor: { kind: "BOOTSTRAP", userId }, action: "PLATFORM_BOOTSTRAP_COMPLETED",
        target: { type: "USER", id: userId }, after: { roleId, platformAdminId }, channel: "SETUP",
      });
      assertCommitted(await tx.query("commit"));
    } catch (error) {
      await tx.query("rollback");
      throw error;
    }
  });
}

// One statement (audit January 2027, BE-103 and DB-10): it ran as nine or ten, on every request. Every part keeps the
// condition it had on its own: a role counts only when it is shared or of the person's workspace, a template only when
// it is of their workspace and switched on. Nothing of this is kept between requests, so that a right, a module or a
// workspace that is taken away counts on the very next one. scripts/signed-in-person-smoke.ts compares it with before.
const CURRENT_USER_SQL = `
  select u.id, u.email, u.name, u.phone, u."tenantId", u."roleId", u."permissionTemplateId", u."mfaEnabled", u."teamId", u.status, u."deletedAt", u."mustChangePassword",
    exists (select 1 from "User" report where report."tenantId" = u."tenantId" and report."managerId" = u.id) as "hasReports",
    role.record as role,
    (select p.id from "PlatformAdmin" p where p."userId" = u.id and p."isActive" = true limit 1) as "platformAdminId",
    (select json_build_object('opportunityEnabled', f."opportunityEnabled", 'automationEnabled', f."automationEnabled", 'advancedReporting', f."advancedReporting", 'apiAccessEnabled', f."apiAccessEnabled",
        'salesGroupsEnabled', f."salesGroupsEnabled", 'formBuilderEnabled', f."formBuilderEnabled", 'payoutsEnabled', f."payoutsEnabled", 'gamificationEnabled', f."gamificationEnabled")
      from "TenantFeature" f where f."tenantId" = u."tenantId" limit 1) as "tenantFeatures",
    (select json_build_object('status', t.status, 'environment', t.environment, 'name', t.name) from "Tenant" t where t.id = u."tenantId") as tenant,
    (select json_build_object('maintenanceActive', c."maintenanceActive", 'maintenanceMessage', c."maintenanceMessage") from "TenantConfig" c where c."tenantId" = u."tenantId" limit 1) as "tenantConfig",
    (select json_agg(json_build_object('moduleKey', e."moduleKey", 'status', e.status, 'trialEndsAt', e."trialEndsAt")) from "TenantModuleEntitlement" e where e."tenantId" = u."tenantId") as modules,
    to_json(sales.ids) as "groupTemplateIds",
    (select json_agg(json_build_object('id', t.id, 'name', t.name, 'permissions', t.permissions, 'isActive', t."isActive"))
      from "PermissionTemplate" t
      where t."tenantId" = u."tenantId" and t."isActive" = true and t.id = any(sales.ids || array[role."permissionTemplateId", u."permissionTemplateId"])) as "permissionTemplates"
  from "User" u
  left join lateral (
    select r."permissionTemplateId", json_build_object('id', r.id, 'name', r.name, 'permissionTemplateId', r."permissionTemplateId", 'permissions', r.permissions) as record
    from "Role" r where r.id = u."roleId" and (r."tenantId" is null or r."tenantId" = u."tenantId")
  ) role on true
  left join lateral (
    select array_agg(g."permissionTemplateId") as ids
    from "SalesGroup" g join "SalesGroupMember" m on m."groupId" = g.id and m."userId" = u.id and m."tenantId" = u."tenantId"
    where g."tenantId" = u."tenantId" and g."permissionTemplateId" is not null
  ) sales on true
  where u.id = $1`;

// WP07 (F04): PRE_AUTH, disposition B -- this is the ONE function that runs on literally every
// authenticated request (via resolveUserFromPayload in auth.ts) BEFORE tenant context is
// entered -- it's the bootstrap that discovers who the request even belongs to, so it cannot
// depend on ambient tenant context existing yet (see 25_AUDIT_REMEDIATION_PLAN.md "## WP07
// pre-auth/system path inventory" for why this, not just the login-by-email path, is the
// highest-blast-radius pre-auth call site in the app). Its statement runs on the system
// pool explicitly; resolveUserFromPayload enters real tenant context immediately after this
// function returns, and every query anywhere else in the app runs after that point.
export async function getCurrentUserById(userId: string) {
  const loadedAt = Date.now();
  const userRecord = await queryOneAsSystem<any>(CURRENT_USER_SQL, [userId]);
  if (!userRecord) return null;
  const { role: roleRecord, platformAdminId, tenantFeatures: tenantFeatureRecord, tenant: tenantRecord, tenantConfig: tenantConfigRecord } = userRecord;

  // Only explicit non-default overrides are stored -- a module with no row here is
  // enabled, same "missing -> enabled" convention as TenantFeature's defaults, so the
  // client only needs to check `moduleEntitlements[key] !== 'DISABLED' && !== 'SUSPENDED'`.
  const moduleEntitlementRows: LoadedModuleRow[] = userRecord.modules ?? [];
  // Unbuilt and platform-off modules read as DISABLED everywhere (module-availability.ts).
  const moduleAvailability = platformUnavailableModules();
  // The Communications modules and MCP are the other way round: no row means off (moduleStatusWhenNoRow), so the
  // browser is told, or it would offer pages the server refuses.
  const moduleEntitlements = {
    ...Object.fromEntries(NO_ROW_MEANS_OFF_MODULE_KEYS.map((key) => [key, moduleStatusWhenNoRow(key)])),
    ...Object.fromEntries(moduleEntitlementRows.map((row) => [row.moduleKey, row.status])),
    ...Object.fromEntries(Object.keys(moduleAvailability).map((key) => [key, "DISABLED"])),
  };

  // Later ones win (field-permission-map.ts): those of the sales groups, then the role's, then the person's own.
  const templateIds = [...(userRecord.groupTemplateIds ?? []), roleRecord?.permissionTemplateId, userRecord.permissionTemplateId].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  const permissionTemplates: any[] = userRecord.permissionTemplates ?? [];

  const rolePermissions = roleRecord?.permissions ?? null;

  const person = {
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
    isPlatformAdmin: !!platformAdminId,
    platformAdminId: (platformAdminId as string | null) ?? null,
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
  if (userRecord.tenantId) rememberLoadedModules(person, userRecord.tenantId, moduleEntitlementRows, loadedAt);
  return person;
}

export async function listTenantUsers(tenantId: string | null) {
  const users = await query<any>(
    `select id, name, email, phone, status, "roleId", "permissionTemplateId", "managerId", "teamId", skills, "isAvailableForAssignment", "createdAt"
     from "User"
     where ${tenantId ? '"tenantId"::text = $1' : '"tenantId" is null'}
     order by "createdAt" desc`,
    tenantId ? [tenantId] : [],
  );
  const roles = await listTenantRolesBase(tenantId);
  const roleMap = new Map(roles.map((role) => [role.id, role]));
  const userMap = new Map(users.map((user) => [user.id, user]));
  const teamIds = [...new Set(users.map((user) => user.teamId).filter(Boolean))];
  const teams = teamIds.length && tenantId
    ? await query<any>('select id, name from "Team" where "tenantId"::text = $1 and id::text = any($2::text[])', [tenantId, teamIds.map(String)])
    : [];
  const teamMap = new Map(teams.map((team) => [String(team.id), team]));

  return users.map((user) => ({
    ...user,
    role: user.roleId ? roleMap.get(user.roleId) ?? undefined : undefined,
    manager: user.managerId && userMap.get(user.managerId) ? { id: user.managerId, name: userMap.get(user.managerId).name } : undefined,
    team: user.teamId ? teamMap.get(String(user.teamId)) ?? undefined : undefined,
    teamId: user.teamId ?? "",
    permissionTemplateId: user.permissionTemplateId ?? "",
    lastLoginAt: null,
  }));
}

// Managers see the records of everyone below them (record-scope.ts), so nobody may end up managing
// someone above them, or themselves: in a loop, staff would see their own manager's records.
async function assertNoManagerLoop(tenantId: string, userId: string, managerId: string, client?: Queryable) {
  // One manager change at a time in a workspace, held until the save commits: two saves checked side by
  // side could each pass and close a loop between them.
  if (client) await queryOne("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`user-managers:${tenantId}`], client);
  const loop = await queryOne(
    `with recursive above(id, "managerId") as (
       select id, "managerId" from "User" where "tenantId"::text = $1 and id::text = $2
       union
       select boss.id, boss."managerId" from "User" boss join above on boss.id = above."managerId" where boss."tenantId"::text = $1
     ) select id from above where id::text = $3 limit 1`,
    [tenantId, managerId, userId],
    client,
  );
  if (loop) throw new Error("MANAGER_LOOP");
}

// F02 fix (WP03): a tenant admin (or, before that fix, any internal user) could previously
// assign a roleId/teamId/managerId/permissionTemplateId belonging to a DIFFERENT tenant to a
// user -- the User row's own update was tenant-scoped, but the referenced ids never were.
// Every reference actually supplied in the input is checked here before the write proceeds.
async function assertUserReferencesBelongToTenant(tenantId: string, input: { roleId?: string; teamId?: string; managerId?: string; permissionTemplateId?: string }, client?: Queryable, userId?: string) {
  const checks: Promise<void>[] = [];
  if (input.roleId) {
    checks.push(
      queryOne('select id from "Role" where "tenantId" = $1 and id = $2 limit 1', [tenantId, input.roleId], client).then((row) => {
        if (!row) throw new Error("ROLE_NOT_FOUND_FOR_TENANT");
      }),
    );
  }
  if (input.teamId) {
    checks.push(
      queryOne('select id from "Team" where "tenantId"::text = $1 and id::text = $2 limit 1', [tenantId, input.teamId], client).then((row) => {
        if (!row) throw new Error("TEAM_NOT_FOUND_FOR_TENANT");
      }),
    );
  }
  if (input.managerId) {
    checks.push(
      queryOne('select id from "User" where "tenantId"::text = $1 and id::text = $2 limit 1', [tenantId, input.managerId], client).then((row) => {
        if (!row) throw new Error("MANAGER_NOT_FOUND_FOR_TENANT");
      }),
    );
  }
  if (input.managerId && userId) checks.push(assertNoManagerLoop(tenantId, userId, input.managerId, client));
  const templateId = asUuidOrNull(input.permissionTemplateId);
  if (templateId) {
    checks.push(
      queryOne('select id from "PermissionTemplate" where "tenantId"::text = $1 and id::text = $2 limit 1', [tenantId, templateId], client).then((row) => {
        if (!row) throw new Error("PERMISSION_TEMPLATE_NOT_FOUND_FOR_TENANT");
      }),
    );
  }
  await Promise.all(checks);
}

// Composition reuses the existing user/seat writer, never opens a nested transaction.
// A supplied unit must actually belong to this actor and tenant in both runtime modes.
async function runUserWrite<T>(context: AppUserContext, unit: CreateUnitOfWork | undefined, work: (tx: TransactionClient) => Promise<T>) {
  if (!unit) return withTransaction(context, work);
  const scope = (await unit.tx.query("select nullif(current_setting('app.tenant_id',true),'') as tenant, nullif(current_setting('app.user_id',true),'') as actor")).rows[0];
  if (scope?.tenant !== context.tenantId || scope?.actor !== context.id) throw new Error("USER_WRITE_CLIENT_SCOPE_INVALID");
  return work(unit.tx);
}

export async function createTenantScopedUser(tenantId: string, input: CreateUserInput, actor?: UserManagementActor, unit?: CreateUnitOfWork) {
  return withUserManagementContext(tenantId, actor, async (context) => {
    if (input.status !== undefined && input.status !== "ACTIVE" && input.status !== "INACTIVE") throw new Error("INVALID_USER_STATUS");
    const now = new Date().toISOString();
    const passwordHash = await bcrypt.hash(input.password, 10);
    const row = {
      id: randomUUID(),
      tenantId,
      email: input.email.toLowerCase(),
      name: input.name,
      password: passwordHash,
      status: input.status ?? "ACTIVE",
      roleId: input.roleId,
      permissionTemplateId: asUuidOrNull(input.permissionTemplateId),
      teamId: input.teamId || null,
      managerId: input.managerId || null,
      skills: input.skills ?? null,
      passwordChangedAt: now,
      ...(input.mustChangePassword === true ? { mustChangePassword: true, mustChangePasswordSetAt: now } : {}),
      createdAt: now,
      updatedAt: now,
    };
    // Seat limits (Module 21): the tenant seat lock serializes this check with every other user
    // creation/activation, so two admins cannot both take the last seat.
    try {
      const created = await runUserWrite(context, unit, async (tx) => {
        await lockTenantSeats(tx, tenantId);
        await assertUserReferencesBelongToTenant(tenantId, input, tx);
        const phone = input.phone === undefined ? { phone: null, phoneCountryCode: null, phoneNational: null } : await tenantPhoneColumns(tenantId, input.phone, tx);
        await assertSeatAvailable(tx, tenantId, { roleId: input.roleId, becomesActive: row.status === "ACTIVE" });
        return insertReturning("User", { ...row, ...phone }, 'id, name, email, phone, status, "roleId", "permissionTemplateId", "managerId", "teamId", skills, "createdAt"', tx);
      });
      if (unit) unit.afterCommit.push(() => evaluateSeatUsageThresholds(tenantId).catch(() => undefined));
      else await evaluateSeatUsageThresholds(tenantId).catch(() => undefined);
      return created;
    } catch (error) {
      if (!unit && error instanceof UsageLimitError) await evaluateSeatUsageThresholds(tenantId).catch(() => undefined);
      throw error;
    }
  });
}

export async function getTenantScopedUserPermissionSummary(tenantId: string, userId: string, client?: Queryable) {
  return queryOne<{ id: string; roleId: string | null; permissionTemplateId: string | null }>(
    'select id, "roleId", "permissionTemplateId" from "User" where "tenantId"::text = $1 and id::text = $2 limit 1',
    [tenantId, userId],
    client,
  );
}

// F28 fix: previously every field here was always included in the patch (falsy/omitted
// teamId/managerId/skills all collapsed to an explicit `null`), so cleanPatch's own
// undefined-only filter never caught them -- patching just `isAvailableForAssignment` silently
// wiped team/manager/skills on every call. Now only a field the caller actually supplied is
// ever included; an explicit empty string ("") still means "clear it", omission does not.
export async function updateTenantScopedUser(tenantId: string, userId: string, input: UpdateUserInput, actor?: UserManagementActor, unit?: CreateUnitOfWork) {
  return withUserManagementContext(tenantId, actor, async (context) => {
    if (input.status !== undefined && input.status !== "ACTIVE" && actor?.id === userId) throw new AdminChangeRefusedError(OWN_ACCOUNT_MESSAGE);
    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.roleId !== undefined) patch.roleId = input.roleId;
    if (input.permissionTemplateId !== undefined) patch.permissionTemplateId = asUuidOrNull(input.permissionTemplateId);
    if (input.teamId !== undefined) patch.teamId = input.teamId || null;
    if (input.managerId !== undefined) patch.managerId = input.managerId || null;
    if (input.skills !== undefined) patch.skills = input.skills;
    if (input.status !== undefined) patch.status = input.status;
    if (input.isAvailableForAssignment !== undefined) patch.isAvailableForAssignment = input.isAvailableForAssignment;
    const returning = 'id, name, email, phone, status, "roleId", "permissionTemplateId", "managerId", "teamId", skills, "isAvailableForAssignment", "createdAt"';
    // Reactivation or a role change can consume a seat (internal <-> partner): same seat lock and
    // limit check as creation, against the user's resulting role and status.
    const changesSeat = input.status !== undefined || input.roleId !== undefined;
    try {
      const updated = await runUserWrite(context, unit, async (tx) => {
        if (changesSeat) await lockTenantSeats(tx, tenantId);
        await assertUserReferencesBelongToTenant(tenantId, input, tx, userId);
        if (input.phone !== undefined) Object.assign(patch, await tenantPhoneColumns(tenantId, input.phone, tx));
        const previous = (await tx.query<{ name: string | null; teamId: string | null; roleId: string | null; status: string | null; deletedAt: string | null }>(
          'select name, "teamId", "roleId", status, "deletedAt" from "User" where "tenantId"::text = $1 and id::text = $2 for update',
          [tenantId, userId],
        )).rows[0];
        if (previous && changesSeat) {
          const nextStatus = input.status !== undefined ? input.status : previous.status;
          await assertSeatAvailable(tx, tenantId, {
            roleId: input.roleId !== undefined ? input.roleId : previous.roleId,
            becomesActive: !previous.deletedAt && (nextStatus ?? "ACTIVE") === "ACTIVE",
            previous: { roleId: previous.roleId, active: !previous.deletedAt && (previous.status ?? "ACTIVE") === "ACTIVE" },
          });
        }
        const save = () => updateReturning("User", patch, 'where "tenantId"::text = $1 and id::text = $2', [tenantId, userId], returning, tx);
        const saved: any = await (changesSeat ? keepAnAdmin(tx, tenantId, save) : save());
        // The main team decides which records someone sees, so a change of it is on record. Not for the
        // command-line scripts, where nobody is signed in.
        const team = (id: unknown) => (id ? String(id) : null);
        if (context.id && previous && input.teamId !== undefined && team(previous.teamId) !== team(saved.teamId)) {
          await writeAuditRow({ ...actor, id: context.id, tenantId }, {
            action: "MAIN_TEAM_CHANGED", entityType: "USER", entityId: userId,
            before: { name: previous.name, teamId: team(previous.teamId) }, after: { name: saved.name, teamId: team(saved.teamId) },
          }, tx);
        }
        return saved;
      });
      if (changesSeat) {
        if (unit) unit.afterCommit.push(() => evaluateSeatUsageThresholds(tenantId).catch(() => undefined));
        else await evaluateSeatUsageThresholds(tenantId).catch(() => undefined);
      }
      return updated;
    } catch (error) {
      if (!unit && error instanceof UsageLimitError) await evaluateSeatUsageThresholds(tenantId).catch(() => undefined);
      throw error;
    }
  });
}

async function listTenantRolesBase(tenantId: string | null) {
  return query<any>(
    `select id, name, description, "permissionTemplateId", permissions, "createdAt", "updatedAt"
     from "Role"
     where ${tenantId ? '"tenantId"::text = $1' : '"tenantId" is null'}
     order by name asc`,
    tenantId ? [tenantId] : [],
  );
}

export async function listTenantRoles(tenantId: string | null) {
  const [roles, users] = await Promise.all([listTenantRolesBase(tenantId), listTenantUsersForUsage(tenantId)]);
  const roleUsage = new Map<string, number>();
  users.forEach((user) => {
    if (user.roleId) roleUsage.set(user.roleId, (roleUsage.get(user.roleId) ?? 0) + 1);
  });
  return roles.map((role) => ({ ...role, _count: { users: roleUsage.get(role.id) ?? 0 } }));
}

async function listTenantUsersForUsage(tenantId: string | null) {
  return query<{ id: string; roleId: string | null }>(
    `select id, "roleId" from "User" where ${tenantId ? '"tenantId"::text = $1' : '"tenantId" is null'}`,
    tenantId ? [tenantId] : [],
  );
}

export async function getTenantRoleById(tenantId: string, roleId: string) {
  return queryOne<any>(
    'select id, name, description, "permissionTemplateId", permissions, "createdAt", "updatedAt" from "Role" where "tenantId" = $1 and id = $2 limit 1',
    [tenantId, roleId],
  );
}

async function assertPermissionTemplateBelongsToTenant(tenantId: string, permissionTemplateId?: string | null) {
  const templateId = asUuidOrNull(permissionTemplateId);
  if (!templateId) return;
  const row = await queryOne('select id from "PermissionTemplate" where "tenantId"::text = $1 and id::text = $2 limit 1', [tenantId, templateId]);
  if (!row) throw new Error("PERMISSION_TEMPLATE_NOT_FOUND_FOR_TENANT");
}

export async function createTenantRole(tenantId: string, input: RoleInput) {
  await assertPermissionTemplateBelongsToTenant(tenantId, input.permissionTemplateId);
  const now = new Date().toISOString();
  return insertReturning("Role", {
    id: randomUUID(),
    tenantId,
    name: input.name,
    description: input.description ?? null,
    permissionTemplateId: asUuidOrNull(input.permissionTemplateId),
    permissions: input.permissions,
    createdAt: now,
    updatedAt: now,
  }, 'id, name, description, "permissionTemplateId", permissions, "createdAt", "updatedAt"');
}

export async function updateTenantRole(tenantId: string, roleId: string, input: RoleInput) {
  await assertPermissionTemplateBelongsToTenant(tenantId, input.permissionTemplateId);
  return withTransaction({ tenantId } as AppUserContext, (tx) => keepAnAdmin(tx, tenantId, () => updateReturning("Role", {
    name: input.name,
    description: input.description ?? null,
    permissionTemplateId: asUuidOrNull(input.permissionTemplateId),
    permissions: input.permissions,
    updatedAt: new Date().toISOString(),
  }, 'where "tenantId" = $1 and id = $2', [tenantId, roleId], 'id, name, description, "permissionTemplateId", permissions, "createdAt", "updatedAt"', tx)));
}

export async function deleteTenantRole(tenantId: string, roleId: string) {
  await withTransaction({ tenantId } as AppUserContext, async (tx) => {
    const reason = await roleInUse(tx, tenantId, roleId);
    if (reason) throw new AdminChangeRefusedError(reason);
    await execute('delete from "Role" where "tenantId" = $1 and id = $2', [tenantId, roleId], tx);
  });
}

export async function listPermissionTemplatesForTenant(tenantId: string) {
  return query<any>(
    'select id, name, description, permissions, "isActive", "createdAt", "updatedAt" from "PermissionTemplate" where "tenantId" = $1 order by name asc',
    [tenantId],
  );
}

export async function getPermissionTemplateById(tenantId: string, templateId: string) {
  return queryOne<any>(
    'select id, name, description, permissions, "isActive", "createdAt", "updatedAt" from "PermissionTemplate" where "tenantId"::text = $1 and id::text = $2 limit 1',
    [tenantId, templateId],
  );
}

export async function createPermissionTemplateForTenant(tenantId: string, input: PermissionTemplateInput) {
  const now = new Date().toISOString();
  return insertReturning("PermissionTemplate", {
    id: randomUUID(),
    tenantId,
    name: input.name,
    description: input.description ?? null,
    permissions: input.permissions ?? {},
    isActive: input.isActive ?? true,
    createdAt: now,
    updatedAt: now,
  }, 'id, name, description, permissions, "isActive", "createdAt", "updatedAt"');
}

export async function updatePermissionTemplateForTenant(tenantId: string, templateId: string, input: PermissionTemplateInput) {
  return updateReturning("PermissionTemplate", {
    name: input.name,
    description: input.description ?? null,
    permissions: input.permissions ?? {},
    isActive: input.isActive ?? true,
    updatedAt: new Date().toISOString(),
  }, 'where "tenantId" = $1 and id = $2', [tenantId, templateId], 'id, name, description, permissions, "isActive", "createdAt", "updatedAt"');
}

export async function deletePermissionTemplateForTenant(tenantId: string, templateId: string) {
  await withTransaction({ tenantId } as AppUserContext, async (tx) => {
    const reason = await templateInUse(tx, tenantId, templateId);
    if (reason) throw new AdminChangeRefusedError(reason);
    await execute('delete from "PermissionTemplate" where "tenantId" = $1 and id = $2', [tenantId, templateId], tx);
  });
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- genuinely reads across every tenant at once
// (platform-admin tenant list/usage dashboard); the caller's own ambient context is the
// platform admin's own (typically null) tenantId, which could never legitimately scope a
// multi-tenant aggregate like this even if entered.
export async function listTenants() {
  // Counted in the database: this used to load one row per user and lead of every workspace.
  const [tenants, users, leads] = await Promise.all([
    queryAsSystem<any>('select id, name, status, plan, environment, "createdAt" from "Tenant" order by "createdAt" desc'),
    queryAsSystem<{ tenantId: string | null; count: number }>('select "tenantId", count(*)::int as count from "User" group by "tenantId"'),
    queryAsSystem<{ tenantId: string | null; count: number }>('select "tenantId", count(*)::int as count from "Lead" group by "tenantId"'),
  ]);
  const countFor = (rows: Array<{ tenantId: string | null; count: number }>, id: string) => rows.find((row) => row.tenantId === id)?.count ?? 0;
  return tenants.map((tenant) => ({
    ...tenant,
    _count: {
      users: countFor(users, tenant.id),
      leads: countFor(leads, tenant.id),
    },
  }));
}

async function createCoreObjectDefinitions(tenantId: string, tx: TransactionClient) {
  const now = new Date().toISOString();
  const leadObjectId = randomUUID();
  const opportunityObjectId = randomUUID();
  const activityObjectId = randomUUID();
  await insertReturning("ObjectDefinition", { id: leadObjectId, tenantId, name: "lead", label: "Lead", isCustom: false, createdAt: now, updatedAt: now }, "id", tx);
  await insertReturning("ObjectDefinition", { id: opportunityObjectId, tenantId, name: "opportunity", label: "Opportunity", isCustom: false, createdAt: now, updatedAt: now }, "id", tx);
  await insertReturning("ObjectDefinition", { id: activityObjectId, tenantId, name: "activity", label: "Activity", isCustom: false, createdAt: now, updatedAt: now }, "id", tx);
  await insertReturning("ObjectDefinition", { id: randomUUID(), tenantId, name: "application", label: "Application", isCustom: false, createdAt: now, updatedAt: now }, "id", tx);
  return { opportunityObjectId };
}

async function seedDefaultOpportunityType(tenantId: string, objectId: string, tx: TransactionClient) {
  const opportunityTypeId = randomUUID();
  const now = new Date().toISOString();
  await insertReturning("OpportunityType", {
    id: opportunityTypeId,
    tenantId,
    objectId,
    name: "Standard Opportunity",
    description: "Standard sales process",
    order: 0,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  }, "id", tx);
  for (const stage of [
    ["New", 1, 10, "#94a3b8", false, false],
    ["Qualified", 2, 30, "#60a5fa", false, false],
    ["Won", 3, 100, "#22c55e", true, true],
    ["Lost", 4, 0, "#ef4444", true, false],
  ] as const) {
    await insertReturning("StageDefinition", {
      id: randomUUID(),
      tenantId,
      opportunityTypeId,
      name: stage[0],
      order: stage[1],
      probability: stage[2],
      color: stage[3],
      isClosed: stage[4],
      isWon: stage[5],
      createdAt: now,
      updatedAt: now,
    }, "id", tx);
  }
}

// options.adminMustChangePassword (WP-10): the platform admin chose the new workspace admin's
// password, so that admin must set their own at first sign-in. Only the HTTP route passes it.
export async function createTenantWithAdmin(input: CreateTenantInput, actor?: { id: string }, options: { tenantId?: string; adminMustChangePassword?: boolean } = {}) {
  const parent = getTenantContext();
  // Existing context-free owner demo/CI scripts may omit an actor. This is not an HTTP
  // provisioning credential, and cannot be used from a request or restricted execution.
  if (!actor && (process.env.ENFORCE_TENANT_RLS === "true" || parent?.userId || parent?.tenantId || parent?.requestScoped)) {
    throw new Error("FORBIDDEN");
  }
  const saved = actor ? await requireSavedPlatformAdmin(actor) : null;
  // A fixed id only for the demo workspace script (scripts/demo/people.ts).
  const tenantId = options.tenantId ?? randomUUID();
  const roleId = randomUUID();
  const userId = randomUUID();
  const passwordHash = await bcrypt.hash(input.adminPassword, 10);
  const now = new Date().toISOString();
  const plan = (input.plan ?? "PRO").toUpperCase();

  const context = { id: saved?.id ?? "", tenantId, roleId: saved?.roleId ?? null };
  await runWithTenantContext({ tenantId, userId: saved?.id ?? null, roleId: context.roleId, requestId: parent?.requestId ?? null }, () => withTransaction(context, async (tx) => {
    // Hashing or waiting for a connection may outlive the creator's authority.
    const recheck = async () => {
      if (actor) await requireSavedPlatformAdmin(actor, process.env.ENFORCE_TENANT_RLS === "true" ? undefined : tx);
    };
    await recheck();
    const catalog=await query<PlatformModuleOption>('select "key", name, category, "isCore" from "PlatformModule" order by "key"',[],tx);
    const selection=resolveTenantProvisioning(catalog,input);
    await insertReturning("Tenant", { id: tenantId, name: input.name, status: "ACTIVE", plan, createdAt: now, updatedAt: now }, "id", tx);
    await seedDefaultLeadStatuses(tenantId, tx);
    // Usage limits chosen at creation (Module 21). Omitted/blank = unlimited: no row at all.
    const limits = input.limits;
    if (limits && Object.values(limits).some((value) => value !== null && value !== undefined)) {
      await tx.query(
        `insert into "TenantUsageLimit" ("tenantId", "maxActiveUsers", "maxPartnerLogins", "maxStorageMb", "maxMonthlyMessages", "updatedBy", "updatedAt") values ($1, $2, $3, $4, $5, $6, now())`,
        [tenantId, limits.maxActiveUsers ?? null, limits.maxPartnerLogins ?? null, limits.maxStorageMb ?? null, limits.maxMonthlyMessages ?? null, actor?.id ?? null],
      );
    }
    await insertReturning("Role", {
      id: roleId,
      tenantId,
      name: "Admin",
      description: "Full access to this workspace",
      permissions: { modules: { leads: "full", opportunities: "full", activities: "full", admin: "full" }, recordAccess: "ALL" },
      createdAt: now,
      updatedAt: now,
    }, "id", tx);
    await insertReturning("User", {
      id: userId,
      tenantId,
      email: input.adminEmail.toLowerCase(),
      name: input.adminName,
      password: passwordHash,
      status: "ACTIVE",
      roleId,
      passwordChangedAt: now,
      ...(options.adminMustChangePassword === true ? { mustChangePassword: true, mustChangePasswordSetAt: now } : {}),
      createdAt: now,
      updatedAt: now,
    }, "id", tx);
    await insertReturning("TenantFeature", {
      id: randomUUID(),
      tenantId,
      plan,
      ...selection.features,
      createdAt: now,
      updatedAt: now,
    }, "id", tx);
    for (const entitlement of selection.modules) {
      await insertReturning("TenantModuleEntitlement", {id:randomUUID(),tenantId,...entitlement,updatedBy:actor?.id??null,effectiveAt:now,createdAt:now,updatedAt:now},"id",tx);
      await insertReturning("TenantModuleAuditLog", {id:randomUUID(),tenantId,moduleKey:entitlement.moduleKey,action:entitlement.status,reason:"Initial tenant provisioning",performedBy:actor?.id??null,performedAt:now},"id",tx);
    }
    const objectIds = await createCoreObjectDefinitions(tenantId, tx);
    await seedDefaultOpportunityType(tenantId, objectIds.opportunityObjectId, tx);
    // B21: the platform audit row joins the provisioning transaction (never the password or the
    // admin's email). Restricted execution: the INSERT policy allows only this new workspace.
    // Actorless owner scripts (demo/CI) are recorded as the named provisioning script.
    await writePlatformAuditRow(tx, {
      actor: actor ? { kind: "PLATFORM_ADMIN", userId: actor.id } : { kind: "SYSTEM", job: "tenant-provisioning-script" },
      action: "TENANT_CREATED",
      target: { type: "TENANT", id: tenantId, tenantId },
      after: {
        name: input.name, plan, adminUserId: userId,
        modules: Object.fromEntries(selection.modules.map((entitlement: { moduleKey: string; status: string }) => [entitlement.moduleKey, entitlement.status])),
        features: selection.features,
        limits: limits ? { maxActiveUsers: limits.maxActiveUsers ?? null, maxPartnerLogins: limits.maxPartnerLogins ?? null, maxStorageMb: limits.maxStorageMb ?? null, maxMonthlyMessages: limits.maxMonthlyMessages ?? null } : null,
      },
      channel: actor ? "HTTP" : "CLI",
    });
    // A revocation committed while a seed write waited must roll back the new tenant too.
    await recheck();
  }));

  return { tenantId, userId };
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- only reachable from platform-admin
// suspend/unsuspend routes and the privileged-action-request approval flow, both of which act
// on a tenantId OTHER than the calling admin's own ambient (typically null) one.
export async function changeTenantStatus(tenantId: string, status: "ACTIVE" | "SUSPENDED", client?: Queryable) {
  // "suspendedAt" is when the current suspension started: suspending an already suspended
  // workspace keeps the original start; reactivating clears it.
  const updated = await executeAsSystem(
    `update "Tenant"
     set status = $1::text,
         "suspendedAt" = case when $1::text = 'SUSPENDED' then coalesce("suspendedAt", now()) else null end
     where id = $2`,
    [status, tenantId],
    ...(client ? [client] as const : []),
  );
  if (!updated) throw new Error("TENANT_NOT_FOUND");
}

export async function getTenantFeatureFlags(tenantId: string, client?: Queryable): Promise<TenantFeatureFlags> {
  const row = await queryOne<Partial<TenantFeatureFlags>>(
    'select "opportunityEnabled", "automationEnabled", "salesGroupsEnabled", "formBuilderEnabled", "advancedReporting", "apiAccessEnabled", "payoutsEnabled", "gamificationEnabled" from "TenantFeature" where "tenantId" = $1 limit 1',
    [tenantId],
    client,
  );
  return { ...DEFAULT_TENANT_FEATURE_FLAGS, ...(row ?? {}) };
}

export async function updateTenantFeatureFlags(tenantId: string, flags: Partial<TenantFeatureFlags>, client?: Queryable) {
  const patch = Object.fromEntries(Object.entries(flags).filter(([, value]) => typeof value === "boolean"));
  const existing = await queryOne<{ id: string }>('select id from "TenantFeature" where "tenantId" = $1 limit 1', [tenantId], client);
  if (existing) {
    await updateReturning("TenantFeature", { ...patch, updatedAt: new Date().toISOString() }, 'where "tenantId" = $1', [tenantId], "id", client);
  } else {
    await insertReturning("TenantFeature", {
      id: randomUUID(),
      tenantId,
      plan: "PRO",
      ...DEFAULT_TENANT_FEATURE_FLAGS,
      ...patch,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }, "id", client);
  }
  return getTenantFeatureFlags(tenantId, client);
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- only reachable from
// GET /api/platform-admin/tenants/[id]/config, reading a tenant other than the admin's own.
export async function getTenantConfigForPlatformAdmin(tenantId: string) {
  const [tenant, config] = await Promise.all([
    queryOneAsSystem<any>('select id, name, status, plan, environment, "createdAt" from "Tenant" where id = $1 limit 1', [tenantId]),
    queryOneAsSystem<any>('select "featureFlags", "storageQuota", "userLimit", "maintenanceActive", "maintenanceMessage" from "TenantConfig" where "tenantId" = $1 limit 1', [tenantId]),
  ]);
  if (!tenant) return null;
  return {
    tenant,
    featureFlags: config?.featureFlags ?? {},
    storageQuota: config?.storageQuota ?? 1,
    userLimit: config?.userLimit ?? null,
    maintenanceActive: config?.maintenanceActive ?? false,
    maintenanceMessage: config?.maintenanceMessage ?? null,
  };
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- only reachable from
// PATCH /api/platform-admin/tenants/[id]/environment.
export async function changeTenantEnvironment(tenantId: string, environment: "PRODUCTION" | "SANDBOX" | "TEST", client?: Queryable) {
  const row = await queryOneAsSystem<any>('update "Tenant" set environment = $1 where id = $2 returning id, environment', [environment, tenantId], ...(client ? [client] as const : []));
  if (!row) throw new Error("TENANT_NOT_FOUND");
  return row;
}

// TenantConfig has no row for most tenants today (confirmed: only ever read, never inserted at
// tenant-creation time) -- upsert-on-write rather than assuming a row already exists, following
// this session's own established pattern for "settings row that may not exist yet".
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- only reachable from
// PUT /api/platform-admin/tenants/[id]/maintenance, acting on a tenant other than the admin's own.
export async function upsertTenantMaintenanceBanner(tenantId: string, input: { active: boolean; message?: string | null }, client?: Queryable) {
  const on = client ? [client] as const : [];
  const existing = await queryOneAsSystem<{ id: string }>('select id from "TenantConfig" where "tenantId" = $1 limit 1', [tenantId], ...on);
  if (existing) {
    return queryOneAsSystem<any>(
      'update "TenantConfig" set "maintenanceActive" = $1, "maintenanceMessage" = $2 where id = $3 returning "maintenanceActive", "maintenanceMessage"',
      [input.active, input.message ?? null, existing.id], ...on,
    );
  }
  return queryOneAsSystem<any>(
    'insert into "TenantConfig" (id, "tenantId", "featureFlags", "maintenanceActive", "maintenanceMessage") values ($1, $2, $3, $4, $5) returning "maintenanceActive", "maintenanceMessage"',
    [randomUUID(), tenantId, {}, input.active, input.message ?? null], ...on,
  );
}

// NOT converted -- see 25_AUDIT_REMEDIATION_PLAN.md "## WP07 pre-auth/system path inventory"
// open question: this delegates to listTenantUsers, which is ALSO called directly by the normal
// authenticated /api/users route for a tenant admin's own tenant. Converting listTenantUsers
// itself to the system pool would incorrectly bypass RLS for that ordinary per-tenant caller too
// -- flagged as needing an optional-client/pool-parameter split (the same shape WP08 already
// used for createAuditLog/enqueueWebhookEvent) rather than guessed at here.
export async function getTenantUsersForPlatformAdmin(tenantId: string) {
  return listTenantUsers(tenantId);
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- only reachable from
// POST /api/platform-admin/impersonate, looking up a user in a tenant other than the admin's own.
export async function impersonateTenantUser(platformAdminUserId: string, tenantId: string, userId: string) {
  const user = await queryOneAsSystem<any>('select id, email, name, "tenantId", "roleId", status, "deletedAt" from "User" where id = $1 and "tenantId" = $2 limit 1', [userId, tenantId]);
  if (!user) throw new Error("USER_NOT_FOUND");
  // Round-2 plan S11: only active people can be impersonated, never a platform admin.
  if (user.deletedAt || (user.status && user.status !== "ACTIVE")) throw new Error("IMPERSONATION_TARGET_INACTIVE");
  if (await getActivePlatformAdminByUserId(user.id)) throw new Error("IMPERSONATION_TARGET_PRIVILEGED");
  delete user.status;
  delete user.deletedAt;
  return { user, platformAdminUserId };
}
