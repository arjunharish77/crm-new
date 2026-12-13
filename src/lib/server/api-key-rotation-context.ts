import { queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { getTenantFeatureFlags } from "@/lib/server/admin";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { assertNotImpersonating } from "@/lib/server/sessions";

export type KeyRotationActor = { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isImpersonating?: boolean };

// Internal CRM domain boundary after the existing session/admin guards. No new credential,
// service identity or arbitrary owner callback. The saved key lock serializes every key write
// (create has no row yet, so it locks only the saved actor/tenant rows).
// B15 reuses it for create/edit/revoke: saved admin after the lock, required same-client audit.
export async function withKeyAdministrationTransaction<T>(user: KeyRotationActor, id: string | null, action: string, work: (tx: TransactionClient) => Promise<T>, options: { requireApiAccess?: boolean } = {}): Promise<T> {
  assertNotImpersonating(user, action);
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  return withUserManagementContext(tenantId, user, async context => {
    if (options.requireApiAccess !== false) await assertFeatureEnabled(tenantId, "apiAccessEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    return withTransaction(context, async tx => {
      await tx.query("select set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.role_id','',true)",[tenantId,user.id]);
      if (id !== null && !await queryOne('select id from "ApiKey" where id=$1 and "tenantId"=$2 for update',[id,tenantId],tx)) throw new Error("API_KEY_NOT_FOUND");
      await requireSavedKeyAdministrator(user, tx);
      const tenant = await queryOne<{status:string}>('select status from "Tenant" where id=$1 for share',[tenantId],tx);
      if (!tenant || (!user.isPlatformAdmin && tenant.status!=="ACTIVE")) throw new Error("FORBIDDEN");
      // Rejecting an approval remains possible with API Access off; it never changes a key.
      if (options.requireApiAccess !== false && !user.isPlatformAdmin && (await getTenantFeatureFlags(tenantId,tx)).apiAccessEnabled===false) throw new Error("FEATURE_DISABLED:apiAccessEnabled");
      return work(tx);
    });
  });
}

export function withKeyRotationTransaction<T>(user: KeyRotationActor, id: string, work: (tx: TransactionClient) => Promise<T>, options: { requireApiAccess?: boolean } = {}): Promise<T> {
  return withKeyAdministrationTransaction(user, id, "rotate_api_key", work, options);
}

export async function requireSavedKeyAdministrator(user: KeyRotationActor, client: Queryable) {
  if (user.isPlatformAdmin) {
    await requireSavedPlatformAdmin(user,process.env.ENFORCE_TENANT_RLS!=="true"?client:undefined);
    return;
  }
  const actor = await queryOne<{roleId:string}>('select "roleId" from "User" where id=$1 and "tenantId"=$2 and status=\'ACTIVE\' and "deletedAt" is null for share',[user.id,user.tenantId],client);
  const role = actor?.roleId ? await queryOne<{permissions:unknown}>('select permissions from "Role" where id=$1 and "tenantId"=$2 for share',[actor.roleId,user.tenantId],client):null;
  if (!role || !isTenantAdminPermissions(role.permissions)) throw new Error("FORBIDDEN");
}
