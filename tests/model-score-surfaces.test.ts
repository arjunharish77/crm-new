import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn(), queryAsSystem: vi.fn(async () => []), queryOneAsSystem: vi.fn(async () => null), executeAsSystem: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

describe("model-score surfaces follow the switch", () => {
  it("leaves the Predictive Score object out of the report catalog while off", async () => {
    const { getReportQueryCatalog } = await import("@/lib/server/reporting-query");
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    expect(getReportQueryCatalog()).not.toHaveProperty("recordScore");
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    expect(getReportQueryCatalog()).toHaveProperty("recordScore");
  });

  it("refuses 'explain predictive score' while off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    const { explainPredictiveScore } = await import("@/lib/server/ai-assistant");
    await expect(explainPredictiveScore({ id: "u", tenantId: "t" } as any, "LEAD", "lead-1")).rejects.toThrow("MODULE_DISABLED:PREDICTIVE_SCORING");
  });
});
