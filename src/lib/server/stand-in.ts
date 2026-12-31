import { queryOne, type Queryable } from "@/lib/db/query";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

/** Under whose name the CRM writes what somebody without a CRM account causes: one of the preferred, else an admin, else anybody active. Never a partner. */
export async function activeStandIn(tenantId: string, preferred: Array<string | null | undefined> = [], client?: Queryable): Promise<string | null> {
  const row = await queryOne<{ id: string }>(
    `select u.id from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true'
      order by array_position($2::text[], u.id) nulls last, ${TENANT_ADMIN_ROLE_SQL} desc nulls last, u."createdAt" limit 1`, [tenantId, preferred.filter((id): id is string => !!id)], client);
  return row?.id ?? null;
}
