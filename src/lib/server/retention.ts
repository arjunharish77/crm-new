import { recordPlatformAuditBestEffort, withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import * as pgRetention from "@/lib/repositories/retention-postgres";

export { AuditLogPeriodError } from "@/lib/repositories/retention-postgres";

export async function listDataRetentionPoliciesForPlatformAdmin() {
  return pgRetention.listDataRetentionPoliciesForPlatformAdmin();
}

export async function getOrCreateDataRetentionPolicyForTenantId(tenantId: string) {
  return pgRetention.getOrCreateDataRetentionPolicyForTenantId(tenantId);
}

// A platform admin's change and its B21 platform audit row (before/after) commit together.
export async function updateDataRetentionPolicyForTenantId(tenantId: string, input: Record<string, number | string | null>, actor?: { id: string }) {
  if (!actor) return pgRetention.updateDataRetentionPolicyForTenantId(tenantId, input);
  return withPlatformAdminTransaction(actor, { tenantId }, async (tx) => {
    if (!(await tx.query('select id from "Tenant" where id = $1', [tenantId])).rowCount) throw new Error("RETENTION_POLICY_NOT_FOUND");
    const before = await pgRetention.getOrCreateDataRetentionPolicyForTenantId(tenantId, tx) as Record<string, unknown>;
    const after = await pgRetention.updateDataRetentionPolicyForTenantId(tenantId, input, tx) as Record<string, unknown>;
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "RETENTION_POLICY_CHANGED",
      target: { type: "DATA_RETENTION_POLICY", id: String(after.id ?? tenantId), tenantId }, before, after, channel: "HTTP",
    });
    return after;
  });
}

export async function processDueDataRetentionEnforcement(limit?: number, options?: { all?: boolean }) {
  return pgRetention.processDueDataRetentionEnforcement(limit, options);
}

// "Enforce now" by a platform admin. Each workspace is enforced in its own transaction, so the
// platform audit row (counts only) is written standalone afterwards (B21 design 6.3); a failure to
// write it is logged, not hidden, and does not undo work already committed.
export async function enforceDataRetentionAsPlatformAdmin(actor: { id: string }) {
  const result = await pgRetention.processDueDataRetentionEnforcement(undefined, { all: true });
  const keys = ["leadsAnonymized", "opportunitiesAnonymized", "activitiesAnonymized", "auditLogsDeleted", "fieldDefinitionsPurged", "marketplaceAppLogsPurged"] as const;
  const totals = Object.fromEntries(keys.map((key) => [key, result.processed.reduce((sum, row) => sum + (Number((row as Record<string, unknown>)[key]) || 0), 0)]));
  await recordPlatformAuditBestEffort({
    actor: { kind: "PLATFORM_ADMIN", userId: actor.id }, action: "RETENTION_ENFORCED",
    target: { type: "DATA_RETENTION_RUN" }, channel: "HTTP",
    metadata: { ...totals, tenantsProcessed: result.processed.length, tenantsFailed: result.processed.filter((row) => (row as { failed?: unknown }).failed).length },
  });
  return result;
}

export async function previewAllDataRetention() {
  return pgRetention.previewAllDataRetention();
}
