import { randomUUID } from "crypto";
import { jsonbParam } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { mergeRecordLayout, readRecordLayout, type RecordLayoutSettings } from "@/lib/record-details";

// Lead Details / Opportunity Details and the Disposition form's read-only fields (owner decisions,
// 22 Dec 2026): one workspace setting, kept with the workspace's other settings in
// TenantConfig."featureFlags" under "recordLayout" (like generalSettings: time zone, currency), so no
// migration. Written with a jsonb merge, so other keys (generalSettings, …) are never touched.

type LayoutUser = { id: string; tenantId?: string | null; roleId?: string | null };

export async function getRecordLayoutForTenant(user: LayoutUser): Promise<RecordLayoutSettings> {
  const tenantId = requireTenantId(user);
  // Scoped to the workspace explicitly (not only through the request's context), so the read sees the
  // workspace's row under tenant RLS wherever it is called from.
  const row = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => (await tx.query<{ layout: unknown }>(
    `select "featureFlags" -> 'recordLayout' as layout from "TenantConfig" where "tenantId" = $1 limit 1`,
    [tenantId],
  )).rows[0]);
  return readRecordLayout(row?.layout);
}

export async function updateRecordLayoutForTenant(user: LayoutUser, input: unknown): Promise<RecordLayoutSettings> {
  const tenantId = requireTenantId(user);
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => {
    // Lock the workspace's settings row (when there is one) so two admins saving at once can't lose a list.
    const current = (await tx.query<{ layout: unknown }>(
      `select "featureFlags" -> 'recordLayout' as layout from "TenantConfig" where "tenantId" = $1 for update`,
      [tenantId],
    )).rows[0];
    const next = mergeRecordLayout(readRecordLayout(current?.layout), input);
    await tx.query(
      `insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, jsonb_build_object('recordLayout', $3::jsonb))
       on conflict ("tenantId") do update
         set "featureFlags" = coalesce("TenantConfig"."featureFlags", '{}'::jsonb) || jsonb_build_object('recordLayout', $3::jsonb)`,
      [randomUUID(), tenantId, jsonbParam(next)],
    );
    return next;
  });
}
