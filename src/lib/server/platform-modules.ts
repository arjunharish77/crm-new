import { MODEL_SCORING_MODULE_KEY, NOT_BUILT_MODULE_KEYS, moduleAvailability, type ModuleAvailability } from "@/lib/module-availability";

// Platform switch for model-based scoring: off unless the server sets MODEL_SCORING_ENABLED=true.
// Off stops training, promotion, model scoring and ml-service calls, and hides stored predictive
// scores (they are kept, not deleted).
export function isModelScoringEnabled() {
  return process.env.MODEL_SCORING_ENABLED === "true";
}

export function platformModuleAvailability(key: string): ModuleAvailability {
  return moduleAvailability(key, { modelScoringEnabled: isModelScoringEnabled() });
}

export function platformUnavailableModules(): Record<string, Exclude<ModuleAvailability, "AVAILABLE">> {
  const result: Record<string, Exclude<ModuleAvailability, "AVAILABLE">> = {};
  for (const key of [...NOT_BUILT_MODULE_KEYS, MODEL_SCORING_MODULE_KEY]) {
    const availability = platformModuleAvailability(key);
    if (availability !== "AVAILABLE") result[key] = availability;
  }
  return result;
}
