import { COMMUNICATION_MODULE_KEYS, COMMUNICATION_NOT_BUILT_MODULE_KEYS } from "@/lib/communication-gates/registry";

// The single list of catalogue modules that must not be offered or switched on, and of modules
// that start off. Shared by the server gates and the module screens.
//
//   NOT_BUILT     -- in the catalogue, but no workspace exists behind it. Never enabled.
//   PLATFORM_OFF  -- built, but switched off for every workspace by a platform setting
//                    (Predictive Scoring while MODEL_SCORING_ENABLED is off: rule scores only
//                    until the model scoring problems are fixed).
//               (Email campaigns is the Communications P3 hook: catalogued, not built.)
export const NOT_BUILT_MODULE_KEYS = ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS", ...COMMUNICATION_NOT_BUILT_MODULE_KEYS] as const;
// Built, not offered at launch: new workspaces start with these off, and tenant admins only see
// them once their workspace has them. The Communications keys are off until go-live (P0-28).
// AI apps and agents (owner decision 9, 26 Dec 2026): off until the Super Admin switches it on.
export const MCP_MODULE_KEY = "MCP";
// Internal Tickets (owner, 29 Dec 2026): off everywhere until the Super Admin switches it on.
export const INTERNAL_TICKETS_MODULE_KEY = "INTERNAL_TICKETS";
// Portals (owner, 30 Dec 2026): off everywhere until the Super Admin switches it on.
export const PORTALS_MODULE_KEY = "PORTALS";
export const OFF_BY_DEFAULT_MODULE_KEYS = ["VOICE_BOT", ...COMMUNICATION_MODULE_KEYS, MCP_MODULE_KEY, INTERNAL_TICKETS_MODULE_KEY, PORTALS_MODULE_KEY] as const;
// Communications P2 WP-A (audit F13): for these keys a workspace with NO entitlement row is OFF, not
// ENABLED like the rest of the catalog, and a TRIAL counts only until its end date (checked inline,
// not only by the trial job). Every runtime gate goes through isEntitlementStatusOn below.
// The MCP, Internal Tickets and Portals modules follow the same strict rule.
export const NO_ROW_MEANS_OFF_MODULE_KEYS = [...COMMUNICATION_MODULE_KEYS, MCP_MODULE_KEY, INTERNAL_TICKETS_MODULE_KEY, PORTALS_MODULE_KEY] as const;
const MISSING_ROW_DISABLED = new Set<string>(NO_ROW_MEANS_OFF_MODULE_KEYS);
const INLINE_TRIAL_EXPIRY = new Set<string>(NO_ROW_MEANS_OFF_MODULE_KEYS);
export const MODEL_SCORING_MODULE_KEY = "PREDICTIVE_SCORING";

export type ModuleAvailability = "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF";

const notBuilt = new Set<string>(NOT_BUILT_MODULE_KEYS);
const offByDefault = new Set<string>(OFF_BY_DEFAULT_MODULE_KEYS);

export function moduleAvailability(key: string, options: { modelScoringEnabled: boolean }): ModuleAvailability {
  if (notBuilt.has(key)) return "NOT_BUILT";
  if (key === MODEL_SCORING_MODULE_KEY && !options.modelScoringEnabled) return "PLATFORM_OFF";
  return "AVAILABLE";
}

export function isModuleOnByDefault(key: string) {
  return !notBuilt.has(key) && !offByDefault.has(key);
}

export function isModuleShownToTenant(key: string, status: string, availability: ModuleAvailability) {
  if (availability !== "AVAILABLE") return false;
  if (offByDefault.has(key) && status === "DISABLED") return false;
  return true;
}

export const MODULE_AVAILABILITY_NOTES: Record<Exclude<ModuleAvailability, "AVAILABLE">, string> = {
  NOT_BUILT: "Not built yet. It can't be switched on for any workspace.",
  PLATFORM_OFF: "Switched off for every workspace while model scoring is being improved. Rule-based lead scores keep working.",
};

/** True for keys whose TRIAL ends inline at trialEndsAt (the Communications keys, MCP, Internal Tickets and Portals). */
export function hasInlineTrialExpiry(key: string) {
  return INLINE_TRIAL_EXPIRY.has(key);
}

/** The status a workspace with no "TenantModuleEntitlement" row has for this key. */
export function moduleStatusWhenNoRow(key: string): "ENABLED" | "DISABLED" {
  return MISSING_ROW_DISABLED.has(key) ? "DISABLED" : "ENABLED";
}

/**
 * Whether a stored entitlement (or none) means on. Other keys keep the original rule (no row,
 * ENABLED or TRIAL = on); Communications keys: no row = off, and TRIAL only before trialEndsAt.
 */
export function isEntitlementStatusOn(key: string, status: string | null | undefined, trialEndsAt?: string | Date | null, now: Date = new Date()) {
  if (!status) return moduleStatusWhenNoRow(key) === "ENABLED";
  if (status === "ENABLED") return true;
  if (status !== "TRIAL") return false;
  if (!INLINE_TRIAL_EXPIRY.has(key)) return true;
  if (!trialEndsAt) return false;
  const end = (trialEndsAt instanceof Date ? trialEndsAt : new Date(trialEndsAt)).getTime();
  return Number.isFinite(end) && end > now.getTime();
}
