import { assertTenantModule } from "@/lib/server/module-entitlements";
import * as pgDedupe from "@/lib/repositories/dedupe-postgres";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  isPlatformAdmin?: boolean;
};

type EntityType = "LEAD" | "OPPORTUNITY" | "CASE";

export async function listDedupeMatchRulesForTenant(user: TenantUser) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.listDedupeMatchRulesForTenant(user);
}

export async function updateDedupeMatchRuleForTenant(user: TenantUser, id: string, input: { isActive?: boolean; threshold?: number | null }) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.updateDedupeMatchRuleForTenant(user, id, input);
}

export async function runDedupeScanForTenant(user: TenantUser, entityType: EntityType, limit?: number, options?: { from?: number }) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.runDedupeScanForTenant(user, entityType, limit, options);
}

export async function listDedupeMatchesForTenant(user: TenantUser, entityType: EntityType, status?: "PENDING" | "MERGED" | "DISMISSED") {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.listDedupeMatchesForTenant(user, entityType, status);
}

export async function createManualDedupeMatchForTenant(user: TenantUser, entityType: "LEAD" | "OPPORTUNITY", recordIds: string[]) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.createManualDedupeMatchForTenant(user, entityType, recordIds);
}

export async function dismissDedupeMatchForTenant(user: TenantUser, matchId: string) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.dismissDedupeMatchForTenant(user, matchId);
}

export async function compareDedupeMatchForTenant(user: TenantUser, input: { matchId: string; survivorId: string; loserId: string }) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.compareDedupeMatchForTenant(user, input);
}

export async function mergeRecordsForTenant(user: TenantUser, input: Parameters<typeof pgDedupe.mergeRecordsForTenant>[1]) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.mergeRecordsForTenant(user, input);
}

export async function unmergeForTenant(user: TenantUser, mergeAuditId: string) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.unmergeForTenant(user, mergeAuditId);
}

export async function listMergeAuditsForTenant(user: TenantUser, entityType: EntityType) {
  await assertTenantModule(user, "DATA_PLATFORM");
  return pgDedupe.listMergeAuditsForTenant(user, entityType);
}
