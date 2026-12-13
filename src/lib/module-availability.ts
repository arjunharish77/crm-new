// The single list of catalogue modules that must not be offered or switched on, and of modules
// that start off. Shared by the server gates and the module screens.
//
//   NOT_BUILT     -- in the catalogue, but no workspace exists behind it. Never enabled.
//   PLATFORM_OFF  -- built, but switched off for every workspace by a platform setting
//                    (Predictive Scoring while MODEL_SCORING_ENABLED is off: rule scores only
//                    until the model scoring problems are fixed).
export const NOT_BUILT_MODULE_KEYS = ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"] as const;
// Built, not offered at launch: new workspaces start with these off, and tenant admins only see
// them once their workspace has them.
export const OFF_BY_DEFAULT_MODULE_KEYS = ["VOICE_BOT"] as const;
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
