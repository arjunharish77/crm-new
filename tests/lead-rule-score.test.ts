import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async () => [] as any[]) }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: vi.fn(), execute: vi.fn() }));

import { evaluateRuleAgainstLead, loadActiveLeadScoringRules, ruleScoreForLead } from "@/lib/server/lead-rule-score";

const rules = [
  { fieldKey: "source", operator: "EQUALS", value: "web", scoreChange: 30 },
  { fieldKey: "email", operator: "IS_SET", value: null, scoreChange: 20 },
  { fieldKey: "company", operator: "CONTAINS", value: "univ", scoreChange: 70 },
  { fieldKey: "status", operator: "EQUALS", value: "LOST", scoreChange: -50 },
];

describe("rule-based lead score", () => {
  it("adds the matching rules", () => {
    expect(ruleScoreForLead(rules, { source: "web", email: "a@x.com" })).toBe(50);
  });
  it("clamps to 0..100", () => {
    expect(ruleScoreForLead(rules, { source: "web", email: "a@x.com", company: "State University" })).toBe(100);
    expect(ruleScoreForLead(rules, { status: "LOST" })).toBe(0);
  });
  it("keeps the existing operators", () => {
    expect(evaluateRuleAgainstLead({ fieldKey: "phone", operator: "IS_NOT_SET", value: null, scoreChange: 1 }, { phone: "" })).toBe(true);
    expect(evaluateRuleAgainstLead({ fieldKey: "score", operator: "GT", value: "10", scoreChange: 1 }, { score: 11 })).toBe(true);
    expect(evaluateRuleAgainstLead({ fieldKey: "source", operator: "UNKNOWN", value: "x", scoreChange: 1 }, { source: "x" })).toBe(false);
  });
  it("loads only active, non-archived rules for the tenant", async () => {
    await loadActiveLeadScoringRules("tenant-1");
    const [sql, params] = db.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('"isActive" = true');
    expect(sql).toContain('"deletedAt" is null');
    expect(params).toEqual(["tenant-1"]);
  });
});

describe("refreshLeadRuleScore", () => {
  it("writes the recomputed score only when it changed", async () => {
    const { refreshLeadRuleScore } = await import("@/lib/server/lead-rule-score");
    const { queryOne } = await import("@/lib/db/query");
    db.query.mockReset();
    (queryOne as any).mockResolvedValueOnce({ id: "l1", source: "web", score: 0 });
    db.query.mockResolvedValueOnce([{ fieldKey: "source", operator: "EQUALS", value: "web", scoreChange: 30 }]).mockResolvedValueOnce([]);
    expect(await refreshLeadRuleScore("t1", "l1")).toBe(30);
    expect((db.query.mock.calls[1] as unknown as [string, unknown[]])[0]).toContain('update "Lead" set score');
    expect((db.query.mock.calls[1] as unknown as [string, unknown[]])[1]).toEqual([30, "t1", "l1"]);
  });
});
