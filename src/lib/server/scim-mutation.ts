import { withTransaction } from "@/lib/db/transaction";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { hasApiKeyPermission } from "@/lib/server/api-keys";
import { evaluateSeatUsageThresholds, lockTenantSeats, UsageLimitError } from "@/lib/server/usage-limits";
import type { ScimContext } from "@/lib/server/scim";

export class ScimMutationDeniedError extends Error {}

// Internal composition after existing bearer/signature/IP/rate authentication, not a new
// authentication method. Recheck saved authority after waiting for the shared seat lock.
export async function withScimMutation<T>(ctx: ScimContext, work: (unit: CreateUnitOfWork) => Promise<T>): Promise<T> {
  const actor = ctx.writeActor;
  if (!actor?.id || actor.tenantId !== ctx.tenantId || actor.apiKeyId !== ctx.actorId ||
      actor.changeSource?.kind !== "SCIM" || actor.changeSource.id !== ctx.actorId) {
    throw new ScimMutationDeniedError("An authenticated SCIM write actor is required");
  }
  return withUserManagementContext(ctx.tenantId, { ...actor, roleId: null }, async context => {
    const afterCommit: CreateUnitOfWork["afterCommit"] = [];
    let result: T;
    try {
      result = await withTransaction(context, async tx => {
        // Overwrite stale pooled state in legacy mode too; the key does not inherit a role.
        await tx.query("select set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true), set_config('app.role_id','',true)", [ctx.tenantId, actor.id]);
        await lockTenantSeats(tx, ctx.tenantId);
        const tenant = (await tx.query(`select id from "Tenant" where id=$1 and status='ACTIVE' for share`, [ctx.tenantId])).rows[0];
        const saved = (await tx.query(`select k.permissions from "ApiKey" k join "User" u on u.id=k."createdBy" and u."tenantId"=k."tenantId"
          where k.id=$1 and k."tenantId"=$2 and k."createdBy"=$3 and k."isActive"=true and k."revokedAt" is null
            and (k."expiresAt" is null or k."expiresAt">clock_timestamp()) and u.status='ACTIVE' and u."deletedAt" is null for share of k,u`,
          [ctx.actorId, ctx.tenantId, actor.id])).rows[0];
        const feature = (await tx.query('select "apiAccessEnabled" from "TenantFeature" where "tenantId"=$1 for share', [ctx.tenantId])).rows[0];
        if (!tenant || !saved || !feature?.apiAccessEnabled || !hasApiKeyPermission(saved.permissions, "users", "write")) {
          throw new ScimMutationDeniedError("SCIM write authority is no longer available");
        }
        return work({ tx, afterCommit });
      });
    } catch (error) {
      // Re-evaluate committed usage only after rollback and connection release.
      if (error instanceof UsageLimitError) await evaluateSeatUsageThresholds(ctx.tenantId).catch(() => undefined);
      throw error;
    }
    for (const effect of afterCommit) await effect().catch(() => undefined);
    return result;
  });
}
