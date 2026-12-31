import type { Queryable } from "@/lib/db/query";
import { MODULE_FEATURE_KEYS } from "@/lib/tenant-provisioning";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { getTenantFeatureFlags } from "@/lib/server/admin";

export type EntitlementFeature =
  | "payoutsEnabled"
  | "gamificationEnabled"
  | "opportunityEnabled"
  | "automationEnabled"
  | "formBuilderEnabled"
  | "advancedReporting"
  | "apiAccessEnabled";

// Single choke point for the "is this whole module even entitled for this tenant"
// check -- called from the core payout/gamification server functions (not just their
// API routes) so worker processors and automation-action nodes that invoke those
// functions directly, bypassing HTTP, are covered by the same gate.
export async function isFeatureEnabledForTenant(tenantId: string | null | undefined, feature: EntitlementFeature, client?: Queryable) {
  if (!tenantId) return false;
  // A feature that is a module is decided by the module entitlement alone (decision 15).
  const moduleKey = Object.keys(MODULE_FEATURE_KEYS).find(key=>MODULE_FEATURE_KEYS[key]===feature);
  if (moduleKey) return isModuleEnabledForTenant(tenantId, moduleKey, ...(client ? [client] as const : []));
  const flags = await getTenantFeatureFlags(tenantId, ...(client ? [client] as const : []));
  return flags[feature] !== false;
}

// Platform admins bypass everywhere else in the app (feature-gate.tsx) and do so here
// too, since they need to be able to inspect/support a tenant regardless of its plan.
export async function assertFeatureEnabled(
  tenantId: string | null | undefined,
  feature: EntitlementFeature,
  opts: { isPlatformAdmin?: boolean } = {},
  // The caller's transaction: a check inside one must not take a second connection.
  client?: Queryable,
) {
  if (opts.isPlatformAdmin) return;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!(await isFeatureEnabledForTenant(tenantId, feature, ...(client ? [client] as const : [])))) throw new Error(`FEATURE_DISABLED:${feature}`);
}
