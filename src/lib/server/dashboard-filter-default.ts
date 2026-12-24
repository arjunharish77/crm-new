import { randomUUID } from "crypto";
import { jsonbParam, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { readDashboardStartingFilter, type DashboardStartingFilter } from "@/lib/dashboard-filter-default";

// One key of TenantConfig."featureFlags", merged, so the other keys are never touched.

type FilterUser = { id: string; tenantId?: string | null; roleId?: string | null };

export async function getDashboardStartingFilter(user: FilterUser): Promise<DashboardStartingFilter | null> {
  if (!user.tenantId) return null;
  const row = await queryOne<{ filter: unknown }>(`select "featureFlags" -> 'dashboardFilter' as filter from "TenantConfig" where "tenantId" = $1`, [user.tenantId]);
  return readDashboardStartingFilter(row?.filter);
}

/** `input` null takes the starting filter away, so dashboards start on everything again. */
export async function setDashboardStartingFilter(user: FilterUser, input: unknown): Promise<DashboardStartingFilter | null> {
  const tenantId = requireTenantId(user);
  const after = input === null ? null : readDashboardStartingFilter(input);
  if (input !== null && !after) throw new Error("DASHBOARD_FILTER_INVALID");
  await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => {
    const row = (await tx.query<{ filter: unknown }>(`select "featureFlags" -> 'dashboardFilter' as filter from "TenantConfig" where "tenantId" = $1 for update`, [tenantId])).rows[0];
    const before = readDashboardStartingFilter(row?.filter);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    await tx.query(
      `insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, jsonb_build_object('dashboardFilter', $3::jsonb))
       on conflict ("tenantId") do update
         set "featureFlags" = coalesce("TenantConfig"."featureFlags", '{}'::jsonb) || jsonb_build_object('dashboardFilter', $3::jsonb)`,
      [randomUUID(), tenantId, jsonbParam(after)],
    );
    await createAuditLog({ ...user, tenantId } as any, "UPDATE", "DASHBOARD_STARTING_FILTER", tenantId, before, after, null, tx);
  });
  return after;
}
