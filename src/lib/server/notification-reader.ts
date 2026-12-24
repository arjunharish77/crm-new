import { query, queryAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";

// Scope comes only from the authenticated SSE subscriber, never a database broadcast.
export type NotificationReaderScope = {
  userId: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  /** What this reader may see of the rows (notification-privacy.ts). */
  shown?: (rows: NotificationRow[]) => Promise<NotificationRow[]>;
};

export type NotificationRow = {
  id: string;
  userId: string;
  tenantId: string | null;
  title: string;
  message: string;
  data: Record<string, unknown>;
  createdAt: string;
};

const BATCH_SIZE = 100;
const COLUMNS = 'n.id, n."userId", n."tenantId", n.title, n.message, n.data, n."createdAt"';

// Trusted CRM routing discovery only: no title/body/data, no payload-supplied recipient hint.
// This bounded metadata operation belongs to CRM; it is not a service-role grant.
export async function findNotificationRecipients(ids: string[]) {
  if (!ids.length) return [];
  if (ids.length > BATCH_SIZE) throw new Error("NOTIFICATION_BATCH_TOO_LARGE");
  return queryAsSystem<{ id: string; userId: string; tenantId: string | null }>(
    'select id, "userId", "tenantId" from "Notification" where id = any($1::text[])', [ids],
  );
}

async function readForSubscriber(scope: NotificationReaderScope, ids?: string[]) {
  if (!scope.userId || (!scope.tenantId && !scope.isPlatformAdmin) || (ids && !ids.length)) return [];
  if (ids && ids.length > BATCH_SIZE) throw new Error("NOTIFICATION_BATCH_TOO_LARGE");
  const values: unknown[] = [scope.userId, scope.tenantId];
  const idClause = ids ? 'and n.id = any($3::text[])' : '';
  if (ids) values.push(ids);
  // Explicit predicates also protect the legacy owner pool with RLS enforcement off.
  const sql = `select ${COLUMNS} from "Notification" n
    join "User" u on u.id = n."userId" and u."tenantId" is not distinct from n."tenantId"
    where n."userId" = $1 and n."tenantId" is not distinct from $2::text
      and u."deletedAt" is null and n."isRead" = false
      and ${scope.tenantId
        ? `u.status = 'ACTIVE' and exists (select 1 from "Tenant" t where t.id = n."tenantId" and t.status = 'ACTIVE')`
        : `exists (select 1 from "PlatformAdmin" p where p."userId" = u.id and p."isActive" = true)`}
      ${idClause}
    order by n."createdAt" ${ids ? 'asc' : 'desc'}, n.id ${ids ? 'asc' : 'desc'}
    limit ${ids ? BATCH_SIZE : 20}`;
  if (!scope.tenantId) {
    // Explicit platform-only operation; ordinary null-tenant callers were refused above.
    return queryAsSystem<NotificationRow>(sql, values);
  }
  return runWithTenantContext({ tenantId: scope.tenantId, userId: scope.userId, roleId: null }, async () => {
    const rows = await query<NotificationRow>(sql, values);
    return scope.shown ? scope.shown(rows) : rows;
  });
}

export function readNotificationBatch(scope: NotificationReaderScope, ids: string[]) {
  return readForSubscriber(scope, ids);
}

export async function readUnreadNotificationSnapshot(scope: NotificationReaderScope) {
  const rows = await readForSubscriber(scope);
  return rows.map(({ id, title, message, data, createdAt }) => ({ id, title, message, data, createdAt }));
}
