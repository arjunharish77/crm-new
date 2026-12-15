import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isModuleOnByDefault, isModuleShownToTenant, moduleAvailability } from "@/lib/module-availability";

const entitlementRows = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", () => ({
  getTenantModuleEntitlements: vi.fn(async () => entitlementRows.rows),
  setTenantModuleStatus: vi.fn(),
}));

describe("module availability", () => {
  it("marks the three unbuilt catalogue modules NOT_BUILT", () => {
    for (const key of ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"]) {
      expect(moduleAvailability(key, { modelScoringEnabled: true })).toBe("NOT_BUILT");
    }
    expect(moduleAvailability("LEADS", { modelScoringEnabled: false })).toBe("AVAILABLE");
  });

  it("switches Predictive Scoring off platform-wide unless model scoring is on", () => {
    expect(moduleAvailability("PREDICTIVE_SCORING", { modelScoringEnabled: false })).toBe("PLATFORM_OFF");
    expect(moduleAvailability("PREDICTIVE_SCORING", { modelScoringEnabled: true })).toBe("AVAILABLE");
  });

  it("starts unbuilt modules and Voice bots off for new workspaces", () => {
    expect(isModuleOnByDefault("COUNSELING")).toBe(false);
    expect(isModuleOnByDefault("VOICE_BOT")).toBe(false);
    expect(isModuleOnByDefault("TELEPHONY")).toBe(true);
  });

  it("shows tenants only modules they can have", () => {
    expect(isModuleShownToTenant("COUNSELING", "DISABLED", "NOT_BUILT")).toBe(false);
    expect(isModuleShownToTenant("PREDICTIVE_SCORING", "ENABLED", "PLATFORM_OFF")).toBe(false);
    expect(isModuleShownToTenant("VOICE_BOT", "DISABLED", "AVAILABLE")).toBe(false);
    expect(isModuleShownToTenant("VOICE_BOT", "ENABLED", "AVAILABLE")).toBe(true);
    expect(isModuleShownToTenant("MARKETING", "DISABLED", "AVAILABLE")).toBe(true);
  });
});

describe("listModulesForTenantAdmin / requestModuleAccess", () => {
  const row = (key: string, status: string, availability: string) => ({ key, name: key, description: null, category: "X", isCore: false, status, availability, trialEndsAt: null });
  beforeEach(() => {
    entitlementRows.rows = [
      row("MARKETING", "DISABLED", "AVAILABLE"),
      row("COUNSELING", "ENABLED", "NOT_BUILT"),
      row("VOICE_BOT", "DISABLED", "AVAILABLE"),
      row("PREDICTIVE_SCORING", "ENABLED", "PLATFORM_OFF"),
    ];
  });

  it("lists only modules the workspace can have", async () => {
    const { listModulesForTenantAdmin } = await import("@/lib/server/module-access");
    const keys = (await listModulesForTenantAdmin({ id: "u", tenantId: "t" })).map((module) => module.key);
    expect(keys).toEqual(["MARKETING"]);
  });

  it("refuses a request for an unbuilt module", async () => {
    const { requestModuleAccess } = await import("@/lib/server/module-access");
    await expect(requestModuleAccess({ id: "u", tenantId: "t" }, "COUNSELING")).rejects.toThrow("MODULE_NOT_FOUND");
  });
});

describe("platform-modules env switch", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("reads MODEL_SCORING_ENABLED (default off)", async () => {
    const { isModelScoringEnabled, platformUnavailableModules } = await import("@/lib/server/platform-modules");
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    expect(isModelScoringEnabled()).toBe(false);
    // P3 WP-3A: Email campaigns is built now (switchable per workspace, still off by default).
    expect(platformUnavailableModules()).toEqual({ COUNSELING: "NOT_BUILT", QUALITY_MANAGEMENT: "NOT_BUILT", DEVOPS_OPS: "NOT_BUILT", PREDICTIVE_SCORING: "PLATFORM_OFF" });
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    expect(isModelScoringEnabled()).toBe(true);
    expect(platformUnavailableModules()).not.toHaveProperty("PREDICTIVE_SCORING");
  });
});
