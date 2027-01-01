import { randomUUID } from "crypto";
import { execute, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { getTenantContext } from "@/lib/db/tenant-context";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { auditMetadataFor, type ChangeSource } from "@/lib/change-source";
import { aiAuditMark } from "@/lib/server/ai-origin";
import { entryAuditMark } from "@/lib/server/entry-origin";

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
  // Set off by an AI app's change, or confirmed by a person: what the worker starts later asks for it (ai-origin.ts).
  const ai = aiAuditMark(user.changeSource), entry = entryAuditMark();
  const metadata = base || ai || entry || row.extraMetadata ? { ...(base ?? {}), ...(ai ?? {}), ...(entry ?? {}), ...(row.extraMetadata ?? {}) } : null;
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

/** More than this many records deleted in one go is marked for review, like the same number one by one. */
const DELETE_REVIEW_LIMIT = 20;

/**
 * One DELETE line per record, in the caller's delete transaction, so a record never disappears without
 * a line and a failed delete leaves none (UI review 23 Dec 2026). `before` is what identifies the
 * record; keep contact details out of it, because the line outlives the record.
 */
export async function writeDeleteAuditRows(
  user: AuditWriter,
  entityType: string,
  rows: Array<{ entityId: string; before: Record<string, unknown> }>,
  client: Queryable,
) {
  if (!rows.length) return;
  if (!user.tenantId || !user.id) throw new Error("TENANT_CONTEXT_REQUIRED");
  let platformActor = false;
  if (user.isPlatformAdmin) {
    platformActor = !!await queryOneAsSystem(
      `select p.id from "PlatformAdmin" p join "User" u on u.id = p."userId"
       where p."userId" = $1 and p."isActive" = true and u."deletedAt" is null limit 1`, [user.id],
      process.env.ENFORCE_TENANT_RLS !== "true" ? client : undefined,
    );
    if (!platformActor) throw new Error("FORBIDDEN");
  }
  const many = rows.length > DELETE_REVIEW_LIMIT ? `${rows.length.toLocaleString("en-IN")} records deleted at once` : null;
  const entries = rows.map((row, index) => ({ id: randomUUID(), entityId: row.entityId, before: row.before, reason: index === 0 ? many : null }));
  const count = await execute(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, metadata, "createdAt", flagged, "flagReason")
     select entry.id, $1, $2, 'DELETE', $3, entry."entityId", entry.before, $4, $5, entry.reason is not null, entry.reason
     from jsonb_to_recordset($6::jsonb) as entry(id text, "entityId" text, before jsonb, reason text)
     where $7::boolean or exists (select 1 from "User" u where u.id = $2 and u."tenantId" = $1)`,
    [user.tenantId, user.id, entityType, auditMetadataFor(user), new Date().toISOString(), JSON.stringify(entries), platformActor],
    client,
  );
  if (count !== rows.length) throw new Error("AUDIT_ACTOR_SCOPE_INVALID");
}
