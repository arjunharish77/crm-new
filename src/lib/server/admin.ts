import { type TenantProvisioningInput } from "@/lib/tenant-provisioning";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import * as pgAdmin from "@/lib/repositories/auth-admin-postgres";
import { signAuthToken } from "@/lib/server/auth";
import { createAuditLog } from "@/lib/server/crm";
import { createUserSession } from "@/lib/server/sessions";
import { queryAsSystem, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { revokeAllSessionsForUser } from "@/lib/server/sessions";
import { pauseCampaignsForSuspension, releaseWorkspaceAfterSuspension, type SuspensionRelease } from "@/lib/server/tenant-suspension";
import { withUserManagementContext, type UserManagementActor } from "@/lib/server/user-management-context";
import { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformTenantCopy } from "@/lib/server/platform-audit";

// Loose actor shape -- createAuditLog only ever reads id/tenantId off it.
type AuditActor = { id: string; tenantId: string | null };

type PlatformBootstrapInput = {
  name: string;
  email: string;
  password: string;
};

type CreateTenantInput = TenantProvisioningInput;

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
  // WP-10: set by server code only when an administrator chose the password (never from a body).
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

const TENANT_FEATURE_KEYS = [
  "opportunityEnabled",
  "automationEnabled",
  "salesGroupsEnabled",
  "formBuilderEnabled",
  "advancedReporting",
  "apiAccessEnabled",
  "payoutsEnabled",
  "gamificationEnabled",
] as const;

type TenantFeatureFlags = Record<(typeof TENANT_FEATURE_KEYS)[number], boolean>;

export async function getBootstrapStatus() {
  return pgAdmin.getBootstrapStatus();
}

export async function bootstrapPlatformAdmin(input: PlatformBootstrapInput) {
  return pgAdmin.bootstrapPlatformAdmin(input);
}

export async function listTenantUsers(tenantId: string | null) {
  return pgAdmin.listTenantUsers(tenantId);
}

export async function createTenantScopedUser(tenantId: string, input: CreateUserInput, actor?: UserManagementActor, unit?: CreateUnitOfWork) {
  return pgAdmin.createTenantScopedUser(tenantId, input, actor, ...(unit ? [unit] as const : []));
}

export async function updateTenantScopedUser(tenantId: string, userId: string, input: UpdateUserInput, actor?: UserManagementActor, unit?: CreateUnitOfWork) {
  return withUserManagementContext(tenantId, actor, async (context) => {
    const permissionRelevant = input.roleId !== undefined || input.permissionTemplateId !== undefined;
    const before = permissionRelevant ? await pgAdmin.getTenantScopedUserPermissionSummary(tenantId, userId, ...(unit ? [unit.tx] as const : [])) : null;
    const updated: any = await pgAdmin.updateTenantScopedUser(tenantId, userId, input, context.id ? { ...actor, ...context } : undefined, ...(unit ? [unit] as const : []));
    const permissionChanged = permissionRelevant && !!before && (
      (before.roleId ?? null) !== (updated.roleId ?? null) ||
      (before.permissionTemplateId ?? null) !== (updated.permissionTemplateId ?? null)
    );
    // Deactivating someone, or changing their role or permission template, ends their open
    // sessions, so the change applies at once rather than when a token expires (S3).
    if ((input.status !== undefined && input.status !== "ACTIVE") || permissionChanged) {
      const reason = input.status !== undefined && input.status !== "ACTIVE" ? "USER_DEACTIVATED" : "PERMISSIONS_CHANGED";
      if (unit) await revokeAllSessionsForUser(userId, reason, unit.tx, tenantId);
      else await revokeAllSessionsForUser(userId, reason);
    }
    if (permissionChanged && actor) {
      const audit = () => createAuditLog({ ...actor, tenantId }, "UPDATE", "USER_PERMISSIONS", userId, before, {
        roleId: updated.roleId,
        permissionTemplateId: updated.permissionTemplateId,
      }, {
        roleId: { before: before?.roleId ?? null, after: updated.roleId ?? null },
        permissionTemplateId: { before: before?.permissionTemplateId ?? null, after: updated.permissionTemplateId ?? null },
      }, ...(unit ? [unit.tx] as const : []));
      if (unit) await audit();
      else await audit().catch(() => undefined);
    }
    return updated;
  });
}

export async function listTenantRoles(tenantId: string | null) {
  return pgAdmin.listTenantRoles(tenantId);
}

// A partner role with Admin & Settings = Full would look like an admin in the editor but is never
// treated as one; refuse the combination so the saved role matches what it does.
function assertPartnerRoleNotAdmin(input: RoleInput) {
  if (input.permissions?.isPartnerRole === true && input.permissions.modules?.admin !== undefined && input.permissions.modules.admin !== "none") {
    throw new Error("PARTNER_ROLE_CANNOT_BE_ADMIN");
  }
}

export async function createTenantRole(tenantId: string, input: RoleInput, actor?: AuditActor) {
  assertPartnerRoleNotAdmin(input);
  const role: any = await pgAdmin.createTenantRole(tenantId, input);
  if (actor) await createAuditLog(actor, "CREATE", "ROLE", role.id, null, role, null).catch(() => undefined);
  return role;
}

export async function updateTenantRole(tenantId: string, roleId: string, input: RoleInput, actor?: AuditActor) {
  assertPartnerRoleNotAdmin(input);
  const before = actor ? await pgAdmin.getTenantRoleById(tenantId, roleId) : null;
  const role = await pgAdmin.updateTenantRole(tenantId, roleId, input);
  if (actor) await createAuditLog(actor, "UPDATE", "ROLE", roleId, before, role, null).catch(() => undefined);
  return role;
}

export async function deleteTenantRole(tenantId: string, roleId: string, actor?: AuditActor) {
  const before = actor ? await pgAdmin.getTenantRoleById(tenantId, roleId) : null;
  await pgAdmin.deleteTenantRole(tenantId, roleId);
  if (actor) await createAuditLog(actor, "DELETE", "ROLE", roleId, before, null, null).catch(() => undefined);
}

export async function listPermissionTemplatesForTenant(tenantId: string) {
  return pgAdmin.listPermissionTemplatesForTenant(tenantId);
}

// Templates decide who sees which field, so each change is in the audit log like a role's (28 Dec 2026).
export async function createPermissionTemplateForTenant(tenantId: string, input: PermissionTemplateInput, actor?: AuditActor) {
  const template: any = await pgAdmin.createPermissionTemplateForTenant(tenantId, input);
  if (actor) await createAuditLog(actor, "CREATE", "PERMISSION_TEMPLATE", template.id, null, template, null).catch(() => undefined);
  return template;
}

/** `metadata`: who approved it, when the change waited for a second admin. */
export async function updatePermissionTemplateForTenant(tenantId: string, templateId: string, input: PermissionTemplateInput, actor?: AuditActor, metadata: Record<string, unknown> | null = null) {
  const before = actor ? await pgAdmin.getPermissionTemplateById(tenantId, templateId) : null;
  const template = await pgAdmin.updatePermissionTemplateForTenant(tenantId, templateId, input);
  if (actor && template) await createAuditLog(actor, "UPDATE", "PERMISSION_TEMPLATE", templateId, before, template, metadata).catch(() => undefined);
  return template;
}

export async function deletePermissionTemplateForTenant(tenantId: string, templateId: string, actor?: AuditActor) {
  const before = actor ? await pgAdmin.getPermissionTemplateById(tenantId, templateId) : null;
  await pgAdmin.deletePermissionTemplateForTenant(tenantId, templateId);
  if (actor && before) await createAuditLog(actor, "DELETE", "PERMISSION_TEMPLATE", templateId, before, null, null).catch(() => undefined);
}

export async function listTenants() {
  return pgAdmin.listTenants();
}

// F23 fix (WP11): /dashboard/admin/usage previously called an API route that didn't exist
// (/api/platform-admin/usage/overview), silently falling back to showing 0 for every number --
// indistinguishable from "genuinely zero usage." All real, platform-wide counts, straightforward
// to compute directly (no new tables/infrastructure needed).
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- genuinely aggregates across every tenant at
// once; platform-admin only, no per-tenant equivalent caller exists.
export async function getPlatformUsageOverview() {
  const [tenantCounts, userTotal, usersByTenant, leadTotal, opportunityTotal, activityTotal] = await Promise.all([
    queryAsSystem<{ status: string; count: number }>(`select status, count(*)::int as count from "Tenant" group by status`),
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "User" where "tenantId" is not null`),
    queryAsSystem<{ tenantId: string; count: number }>(
      `select "tenantId", count(*)::int as count from "User" where "tenantId" is not null group by "tenantId" order by count(*) desc limit 20`,
    ),
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "Lead"`),
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "Opportunity"`),
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "Activity"`),
  ]);
  const countFor = (status: string) => tenantCounts.find((row) => row.status === status)?.count ?? 0;
  return {
    tenants: {
      total: tenantCounts.reduce((sum, row) => sum + row.count, 0),
      active: countFor("ACTIVE"),
      suspended: countFor("SUSPENDED"),
      // No tenant in this app's real status vocabulary is ever "TRIAL" today (changeTenantStatus
      // only accepts ACTIVE/SUSPENDED) -- reported honestly as 0 rather than fabricated, and
      // forward-compatible if that status is ever introduced.
      trial: countFor("TRIAL"),
    },
    users: {
      total: userTotal?.count ?? 0,
      byTenant: usersByTenant.map((row) => ({ tenantId: row.tenantId, count: row.count })),
    },
    data: {
      leads: leadTotal?.count ?? 0,
      opportunities: opportunityTotal?.count ?? 0,
      activities: activityTotal?.count ?? 0,
    },
  };
}

// F23 fix (WP11): /dashboard/admin/usage also called /api/platform-admin/automation/stats,
// equally absent. AutomationExecution already records every run's status/timing -- real,
// platform-wide aggregation, not a new tracking mechanism.
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- same reasoning as getPlatformUsageOverview.
export async function getPlatformAutomationStats() {
  const [totalRules, executionCounts, last24h, topRules] = await Promise.all([
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "AutomationV2" where "deletedAt" is null`),
    queryAsSystem<{ status: string; count: number }>(`select status, count(*)::int as count from "AutomationExecution" group by status`),
    queryOneAsSystem<{ count: number }>(`select count(*)::int as count from "AutomationExecution" where "startedAt" >= now() - interval '24 hours'`),
    queryAsSystem<{ automationId: string; ruleName: string | null; count: number }>(
      `select e."automationId", a.name as "ruleName", count(*)::int as count
       from "AutomationExecution" e
       left join "AutomationV2" a on a.id = e."automationId"
       group by e."automationId", a.name
       order by count(*) desc
       limit 10`,
    ),
  ]);
  const countFor = (status: string) => executionCounts.find((row) => row.status === status)?.count ?? 0;
  return {
    totalRules: totalRules?.count ?? 0,
    executions: {
      total: executionCounts.reduce((sum, row) => sum + row.count, 0),
      success: countFor("COMPLETED"),
      failed: countFor("FAILED"),
      last24h: last24h?.count ?? 0,
    },
    topRules: topRules.map((row) => ({
      ruleId: row.automationId,
      ruleName: row.ruleName ?? "(deleted rule)",
      executionCount: row.count,
    })),
  };
}

export async function createTenantWithAdmin(input: CreateTenantInput, actor: { id: string }, options: { adminMustChangePassword?: boolean } = {}) {
  if (!actor?.id) throw new Error("FORBIDDEN");
  return pgAdmin.createTenantWithAdmin(input, actor, options.adminMustChangePassword ? { adminMustChangePassword: true } : {});
}

export async function changeTenantStatus(tenantId: string, status: "ACTIVE" | "SUSPENDED") {
  return pgAdmin.changeTenantStatus(tenantId, status);
}

// Suspending a workspace needs a reason, and suspending or reactivating one leaves an entry in
// that workspace's audit log with who did it and why (Section 8 #12: neither was recorded).
// `requestId` is set when the change ran on approval of a privileged-action request.
export async function setTenantStatusForPlatformAdmin(
  actor: { id: string },
  tenantId: string,
  status: "ACTIVE" | "SUSPENDED",
  input: { reason?: string | null; requestId?: string; approvedBy?: string | null } = {},
) {
  const reason = String(input.reason ?? "").trim().slice(0, 1000);
  if (status === "SUSPENDED" && !reason) throw new Error("SUSPEND_REASON_REQUIRED");
  // Reactivating a suspended workspace first releases its held queue (cancels what is more than
  // 7 days overdue; resumes or keeps paused its campaigns depending on how long it was suspended)
  // while it is still suspended, so no sweep sends anything in between, and only then turns it on.
  let released: SuspensionRelease | null = null;
  if (status === "ACTIVE") {
    const current = await queryOneAsSystem<{ status: string; suspendedAt: string | Date | null }>(
      'select status, "suspendedAt" from "Tenant" where id = $1',
      [tenantId],
    );
    if (current?.status === "SUSPENDED") released = await releaseWorkspaceAfterSuspension(tenantId, { suspendedAt: current.suspendedAt ?? null });
  }
  // B21: the status change, the campaign pause and both audit rows (platform + the workspace's own
  // copy, attributed to the platform admin) commit together on one owner connection; a failed
  // audit leaves the workspace as it was. Before, the audit was refused after the change had
  // committed and the route answered 500 with the workspace already suspended.
  await withPlatformAdminTransaction(actor, { tenantId }, async (tx) => {
    const before = await queryOneAsSystem<{ status: string }>('select status from "Tenant" where id = $1 for update', [tenantId], tx);
    if (!before) throw new Error("TENANT_NOT_FOUND");
    await pgAdmin.changeTenantStatus(tenantId, status, tx);
    // Suspending stops the workspace's campaigns too (the sweeps already skip it).
    const pausedCampaignIds = status === "SUSPENDED" ? await pauseCampaignsForSuspension(tenantId, tx) : [];
    const action = status === "SUSPENDED" ? "TENANT_SUSPENDED" : "TENANT_REACTIVATED";
    const platformAuditId = await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: actor.id },
      action,
      target: { type: "TENANT", id: tenantId, tenantId },
      before: { status: before.status },
      after: { status },
      reason: reason || null,
      // Counts only: ID lists can be long; the workspace copy below keeps them.
      metadata: {
        ...(input.requestId ? { privilegedActionRequestId: input.requestId, approvedBy: input.approvedBy ?? null } : {}),
        pausedCampaignCount: pausedCampaignIds.length,
        ...(released ? {
          suspendedDays: released.suspendedDays, longSuspension: released.longSuspension,
          cancelledMessageCount: released.cancelledMessageCount, resumedCampaignCount: released.resumedCampaignIds.length,
          keptPausedCampaignCount: released.keptPausedCampaignIds.length, cancelledAutomationStepCount: released.cancelledAutomationStepCount,
          cancelledWebhookCount: released.cancelledWebhookCount, cancelledBacklogEventCount: released.cancelledBacklogEventCount,
        } : {}),
      },
      channel: "HTTP",
    });
    // Each campaign kept paused says why in its own history.
    for (const campaignId of released?.keptPausedCampaignIds ?? []) {
      const days = released?.suspendedDays;
      await writePlatformTenantCopy(tx, actor.id, tenantId, {
        action: "UPDATE", entityType: "MARKETING_CAMPAIGN", entityId: campaignId,
        diff: {
          reason: `Kept paused: the workspace was suspended for ${days === null || days === undefined ? "an unknown time" : `${days} days`} (more than 7). An admin resumes it.`,
          suspendedDays: days ?? null,
        },
        extraMetadata: { platformAuditId },
      });
    }
    // Attributed to the workspace (not the platform admin's own, usually-null tenant) so it shows
    // in that workspace's audit log, as impersonation does.
    await writePlatformTenantCopy(tx, actor.id, tenantId, {
      action, entityType: "TENANT", entityId: tenantId, after: { status },
      diff: {
        platformAdminUserId: actor.id,
        reason: reason || null,
        ...(input.requestId ? { requestId: input.requestId, approvedBy: input.approvedBy ?? null } : {}),
        ...(pausedCampaignIds.length ? { pausedCampaignIds } : {}),
        ...(released ?? {}),
      },
      extraMetadata: { platformAuditId },
    });
  });
}

export async function changeTenantEnvironment(tenantId: string, environment: "PRODUCTION" | "SANDBOX" | "TEST", actor?: { id: string }) {
  if (!actor) return pgAdmin.changeTenantEnvironment(tenantId, environment);
  // B21: a platform admin's change and its platform audit row commit together.
  return withPlatformAdminTransaction(actor, { tenantId }, async (tx) => {
    const before = await queryOneAsSystem<{ environment: string | null }>('select environment from "Tenant" where id = $1 for update', [tenantId], tx);
    if (!before) throw new Error("TENANT_NOT_FOUND");
    const row = await pgAdmin.changeTenantEnvironment(tenantId, environment, tx);
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "TENANT_ENVIRONMENT_CHANGED",
      target: { type: "TENANT", id: tenantId, tenantId }, before, after: { environment }, channel: "HTTP",
    });
    return row;
  });
}

export async function upsertTenantMaintenanceBanner(tenantId: string, input: { active: boolean; message?: string | null }, actor?: { id: string }) {
  if (!actor) return pgAdmin.upsertTenantMaintenanceBanner(tenantId, input);
  return withPlatformAdminTransaction(actor, { tenantId }, async (tx) => {
    if (!(await queryOneAsSystem('select id from "Tenant" where id = $1', [tenantId], tx))) throw new Error("TENANT_NOT_FOUND");
    const before = await queryOneAsSystem<{ maintenanceActive: boolean; maintenanceMessage: string | null }>(
      'select "maintenanceActive", "maintenanceMessage" from "TenantConfig" where "tenantId" = $1 limit 1 for update', [tenantId], tx,
    );
    const row = await pgAdmin.upsertTenantMaintenanceBanner(tenantId, input, tx);
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "TENANT_MAINTENANCE_BANNER_CHANGED",
      target: { type: "TENANT", id: tenantId, tenantId }, before: before ?? null, after: row, channel: "HTTP",
    });
    return row;
  });
}

export async function getTenantFeatureFlags(tenantId: string, client?: Queryable): Promise<TenantFeatureFlags> {
  return pgAdmin.getTenantFeatureFlags(tenantId, ...(client ? [client] as const : []));
}

export async function updateTenantFeatureFlags(tenantId: string, flags: Partial<TenantFeatureFlags>, client?: Queryable) {
  return pgAdmin.updateTenantFeatureFlags(tenantId, flags, ...(client ? [client] as const : []));
}

export async function getTenantConfigForPlatformAdmin(tenantId: string) {
  return pgAdmin.getTenantConfigForPlatformAdmin(tenantId);
}

export async function getTenantUsersForPlatformAdmin(tenantId: string) {
  return pgAdmin.getTenantUsersForPlatformAdmin(tenantId);
}

// `from`: the request that starts the visit. `sessionId` is the admin's own session; it goes into the
// support session's signed token, and leaving the visit returns to that session only (audit Jan 2027,
// AUTH-03). The admin's own session is not ended here: it is what they come back to.
export async function impersonateTenantUser(
  platformAdminUserId: string, tenantId: string, userId: string, reason: string,
  from: { sessionId?: string | null; ipAddress?: string | null; userAgent?: string | null } = {},
) {
  const trimmedReason = reason.trim();
  // "Explicit reason" (gap checklist item's own named sub-item) -- previously "no 'reason' is
  // ever captured or required when starting impersonation." Required, not merely accepted, so
  // it can't be silently skipped by an API caller that omits it.
  if (!trimmedReason) throw new Error("IMPERSONATION_REASON_REQUIRED");

  const { user } = await pgAdmin.impersonateTenantUser(platformAdminUserId, tenantId, userId);

  // Real UserSession row, and -- as a direct side effect of createUserSession's own
  // isImpersonation branch -- a genuinely shorter absolute expiry (4h) than a normal login's
  // 7d, closing a specific, previously-confirmed gap ("the impersonation token gets the exact
  // same 7-day expiry as a normal login, no shorter time limit specific to impersonation").
  // B21: the session, the platform audit row and the workspace's own copy commit together; the
  // copy used to be dropped silently because the platform admin is not a user of the workspace.
  const session = await withPlatformAdminTransaction({ id: platformAdminUserId }, { tenantId: user.tenantId }, async (tx) => {
    const created = await createUserSession({
      userId: user.id,
      tenantId: user.tenantId,
      isImpersonation: true,
      impersonatedBy: platformAdminUserId,
      reason: trimmedReason,
      userAgent: from.userAgent ?? null,
      ipAddress: from.ipAddress ?? null,
    }, tx);
    const platformAuditId = await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: platformAdminUserId },
      action: "IMPERSONATION_STARTED",
      target: { type: "USER", id: user.id, tenantId: user.tenantId },
      after: { userId: user.id, sessionId: created.id, expiresAt: created.expiresAt },
      reason: trimmedReason,
      sourceIp: from.ipAddress ?? null,
      channel: "HTTP",
    });
    // Attributed to the impersonated tenant (not the platform admin's own, usually-null
    // tenant) so it surfaces in that tenant's own audit dashboard where it's actionable.
    await writePlatformTenantCopy(tx, platformAdminUserId, user.tenantId, {
      action: "IMPERSONATE", entityType: "USER", entityId: user.id,
      diff: { platformAdminUserId, reason: trimmedReason, sessionId: created.id },
      extraMetadata: { platformAuditId },
    });
    return created;
  });

  const accessToken = await signAuthToken(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      tenantId: user.tenantId,
      roleId: user.roleId,
      isPlatformAdmin: false,
      platformAdminId: null,
      isImpersonating: true,
      impersonatedBy: platformAdminUserId,
      impersonatorSid: from.sessionId ?? null,
      sid: session.id,
    },
    { expiresIn: session.expiresInSeconds },
  );

  return { token: accessToken, user, expiresInSeconds: session.expiresInSeconds };
}
