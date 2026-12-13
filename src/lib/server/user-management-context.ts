import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import type { AppUserContext } from "@/lib/db/context";
import { queryOneAsSystem } from "@/lib/db/query";
import type { ChangeSource } from "@/lib/change-source";

export type UserManagementActor = {
  id: string;
  tenantId: string | null;
  roleId?: string | null;
  isPlatformAdmin?: boolean;
  changeSource?: ChangeSource | null;
  apiKeyId?: string;
};

// Internal execution boundary, not authentication/RBAC: callers must first use the existing
// tenant-admin, partner or scoped SCIM credential guards. Never construct actor from body.
// A target tenant alone cannot establish restricted execution. Cross-tenant platform work
// additionally rechecks active membership; no broad system transaction is used for the DML.
export async function withUserManagementContext<T>(
  tenantId: string,
  actor: UserManagementActor | undefined,
  work: (context: AppUserContext & { tenantId: string }) => Promise<T>,
): Promise<T> {
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const ambient = getTenantContext();
  const subject = actor ?? (ambient?.tenantId && ambient.userId ? {
    id: ambient.userId, tenantId: ambient.tenantId, roleId: ambient.roleId,
  } : undefined);
  if (!subject) {
    if (process.env.ENFORCE_TENANT_RLS === "true") throw new Error("TENANT_CONTEXT_REQUIRED");
    if (ambient?.tenantId && ambient.tenantId !== tenantId) throw new Error("FORBIDDEN");
  }
  if (subject && !subject.id) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (subject && subject.tenantId !== tenantId) {
    if (!subject.isPlatformAdmin) throw new Error("FORBIDDEN");
    const platformAdmin = await queryOneAsSystem<{ id: string }>(
      `select pa.id from "PlatformAdmin" pa join "User" u on u.id = pa."userId"
       where pa."userId"::text = $1 and pa."isActive" = true and u."deletedAt" is null limit 1`,
      [subject.id],
    );
    if (!platformAdmin) throw new Error("FORBIDDEN");
  }
  // RLS-off CLI/demo and matching legacy job scopes retain their owner-path behavior.
  // An explicit authenticated actor wins over unrelated ambient request state. This scope
  // is temporary and restores its parent; it does not alter null transaction semantics.
  const context = {
    id: subject?.id ?? "", tenantId,
    roleId: subject?.roleId ?? (ambient?.userId === subject?.id ? ambient?.roleId : null) ?? null,
  };
  return runWithTenantContext({ tenantId, userId: context.id || null, roleId: context.roleId, requestId: ambient?.requestId ?? null }, () => work(context));
}
