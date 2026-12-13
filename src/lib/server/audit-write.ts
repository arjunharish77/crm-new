import { randomUUID } from "crypto";
import { execute, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { getTenantContext } from "@/lib/db/tenant-context";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { auditMetadataFor, type ChangeSource } from "@/lib/change-source";

export type AuditWriter = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  apiKeyId?: string | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  // What made the change when no person did. See change-source.ts.
  changeSource?: ChangeSource | null;
};

// The one insert into "AuditLog" for record changes. "userId" must be a real user (FK); for a
// system change it is the stand-in the caller resolved (resolveAutomationActor, the record's
// owner...) and metadata.source says what really did it. Pass `client` inside a transaction.
export async function writeAuditRow(
  user: AuditWriter,
  row: { action: string; entityType: string; entityId: string; before?: unknown; after?: unknown; diff?: unknown; extraMetadata?: Record<string, unknown> | null },
  client?: Queryable,
  // An owner connection the caller already holds (B21 platform transactions): the saved-membership
  // recheck runs on it instead of borrowing another owner connection under restricted execution.
  options: { authorityClient?: Queryable } = {},
) {
  if (!user.tenantId || !user.id) throw new Error("TENANT_CONTEXT_REQUIRED");
  // A platform actor may belong to another/no tenant. Verify that special case against saved
  // membership; an actor flag alone never authorizes it. Keep the real User FK/source metadata.
  let platformActor = false;
  if (user.isPlatformAdmin) {
    platformActor = !!await queryOneAsSystem(
      `select p.id from "PlatformAdmin" p join "User" u on u.id = p."userId"
       where p."userId" = $1 and p."isActive" = true and u."deletedAt" is null limit 1`, [user.id],
      // Legacy owner transactions must reuse their held connection: competing platform audits
      // would otherwise wait for another connection from the same exhausted owner pool.
      options.authorityClient ?? (client && process.env.ENFORCE_TENANT_RLS !== "true" ? client : undefined),
    );
    if (!platformActor) throw new Error("FORBIDDEN");
  }
  const ambient = getTenantContext();
  if (!client && ambient?.tenantId && ambient.tenantId !== user.tenantId && !platformActor) throw new Error("FORBIDDEN");
  const base = auditMetadataFor(user);
  const metadata = base || row.extraMetadata ? { ...(base ?? {}), ...(row.extraMetadata ?? {}) } : null;
  const id = randomUUID();
  const insert = async () => {
    const count = await execute(
      `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
       where ($12::boolean or exists (select 1 from "User" u where u.id = $3 and u."tenantId" = $2))
         and (nullif(current_setting('app.tenant_id', true), '') = $2
         or ($13::boolean = false and nullif(current_setting('app.tenant_id', true), '') is null))`,
      [id, user.tenantId, user.id, row.action, row.entityType, row.entityId, row.before ?? null, row.after ?? null, row.diff ?? null, metadata, new Date().toISOString(), platformActor, process.env.ENFORCE_TENANT_RLS === "true"],
      client,
    );
    if (count === 0) throw new Error("AUDIT_ACTOR_SCOPE_INVALID");
    return id;
  };
  // A client is already inside the caller's transaction; SQL checks that client's tenant.
  // Standalone writes temporarily establish the verified actor/target scope instead.
  return client ? insert() : withUserManagementContext(user.tenantId, { ...user, apiKeyId: user.apiKeyId ?? undefined }, insert);
}
