import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async () => [] as any[]), queryOne: vi.fn(async () => null), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: db.execute }));

import { buildGroupedFilterClause, type FilterColumnEntry } from "@/lib/query-filters";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ml-service client follows the model-scoring switch", () => {
  beforeEach(() => vi.stubEnv("ML_SERVICE_URL", "http://ml-service:8000"));

  it("calls nothing while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { trainViaMlService, scoreNbaCandidatesBatchViaMlService } = await import("@/lib/server/ml-service-client");
    expect(await trainViaMlService({ tenantId: "t", targetModule: "LEAD", lookbackDays: 30, minimumHistoricalRecords: 20 })).toBeNull();
    expect(await scoreNbaCandidatesBatchViaMlService({ tenantId: "t", candidates: [{ key: "r", actionType: "CALL", features: {} }] })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls ml-service when model scoring is on", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ trained: false }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { trainViaMlService } = await import("@/lib/server/ml-service-client");
    await trainViaMlService({ tenantId: "t", targetModule: "LEAD", lookbackDays: 30, minimumHistoricalRecords: 20 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("scheduled retraining", () => {
  it("does nothing while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    db.query.mockClear();
    const { processDueScheduledScoringRetraining } = await import("@/lib/server/self-learning-scoring");
    expect(await processDueScheduledScoringRetraining(10)).toEqual({ processed: 0, results: [], skipped: "MODEL_SCORING_OFF" });
    expect(db.query).not.toHaveBeenCalled();
  });

  it("refuses a recompute while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    const { recomputeSelfLearningScoresForTenant } = await import("@/lib/server/self-learning-scoring");
    await expect(recomputeSelfLearningScoresForTenant({ id: "u", tenantId: "t" } as any)).rejects.toThrow("MODULE_DISABLED:PREDICTIVE_SCORING");
  });
});

describe("stored predictive scores are hidden, not deleted", () => {
  it("does not read RecordScore for a lead while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    db.query.mockClear();
    db.queryOne.mockResolvedValueOnce({ id: "lead-1", tenantId: "tenant-1", name: "A", status: "NEW", ownerId: null } as any);
    const { getLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    const lead: any = await getLeadForTenant({ id: "u", tenantId: "tenant-1" }, "lead-1");
    expect(lead.predictiveScore).toBeNull();
    expect(db.query.mock.calls.some((call) => String((call as unknown[])[0]).includes('from "RecordScore"'))).toBe(false);
  });

  it("makes a predictive filter match nothing while off, and work while on", () => {
    let on = false;
    const columns = new Map<string, FilterColumnEntry>([
      ["predictiveScoreBand", { column: "scoreBand", kind: "select", subquery: { table: '"RecordScore"', matchColumn: '"recordId"', recordType: "LEAD", enabled: () => on } }],
      ["source", { column: "source", kind: "text" }],
    ]);
    const groups = [{ logic: "OR", conditions: [{ field: "predictiveScoreBand", operator: "equals", value: "HOT" }, { field: "source", operator: "equals", value: "web" }] }];
    const offClauses: string[] = [];
    buildGroupedFilterClause(offClauses, [], groups as any, columns, undefined, "tenant-1");
    expect(offClauses[0]).toMatch(/^\(false OR /);
    on = true;
    const onClauses: string[] = [];
    buildGroupedFilterClause(onClauses, [], groups as any, columns, undefined, "tenant-1");
    expect(onClauses[0]).toContain('id in (select "recordId" from "RecordScore"');
  });
});
