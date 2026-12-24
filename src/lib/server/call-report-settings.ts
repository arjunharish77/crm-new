import { randomUUID } from "crypto";
import { jsonbParam, query } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { CallReportSettingsError, followUpStages, mergeCallReportSettings, readCallReportSettings, type CallReportSettings, type FollowUpStage } from "@/lib/call-report-settings";

// The workspace's call and first-response report settings. Stored like recordLayout: one key of
// TenantConfig."featureFlags", merged, so the other keys are never touched and no migration is needed.

type SettingsUser = { id: string; tenantId?: string | null; roleId?: string | null };

export async function getCallReportSettings(tenantId: string | null | undefined): Promise<CallReportSettings> {
  if (!tenantId) return readCallReportSettings(null);
  const rows = await query<{ settings: unknown }>(`select "featureFlags" -> 'callReports' as settings from "TenantConfig" where "tenantId" = $1 limit 1`, [tenantId]);
  return readCallReportSettings(rows?.[0]?.settings);
}

export async function getCallReportSettingsForTenant(user: SettingsUser): Promise<CallReportSettings & { stages: FollowUpStage[] }> {
  const tenantId = requireTenantId(user);
  const [settings, statuses] = await Promise.all([getCallReportSettings(tenantId), listLeadStatusesForTenant({ id: user.id, tenantId }, { includeInactive: true })]);
  return { ...settings, stages: followUpStages(settings, statuses) };
}

export async function updateCallReportSettingsForTenant(user: SettingsUser, input: unknown) {
  const tenantId = requireTenantId(user);
  const statuses = await listLeadStatusesForTenant({ id: user.id, tenantId }, { includeInactive: true });
  const known = new Set(statuses.map((status) => status.key));
  const days = (input as { followUpDays?: unknown } | null)?.followUpDays;
  if (days && typeof days === "object" && Object.keys(days).some((key) => !known.has(key))) throw new CallReportSettingsError("One of the lead stages no longer exists. Reload the page and try again.");
  const { before, after } = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => {
    // The row is locked, so two admins saving at once can't lose each other's change.
    const current = (await tx.query<{ settings: unknown }>(`select "featureFlags" -> 'callReports' as settings from "TenantConfig" where "tenantId" = $1 for update`, [tenantId])).rows[0];
    const before = readCallReportSettings(current?.settings);
    const after = mergeCallReportSettings(before, input);
    await tx.query(
      `insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, jsonb_build_object('callReports', $3::jsonb))
       on conflict ("tenantId") do update
         set "featureFlags" = coalesce("TenantConfig"."featureFlags", '{}'::jsonb) || jsonb_build_object('callReports', $3::jsonb)`,
      [randomUUID(), tenantId, jsonbParam(after)],
    );
    return { before, after };
  });
  await createAuditLog({ id: user.id, tenantId } as any, "UPDATE", "CALL_REPORT_SETTINGS", tenantId, before, after, null).catch(() => undefined);
  return { ...after, stages: followUpStages(after, statuses) };
}
