import { describe, expect, it } from "vitest";
import { cleanStageRules, matchStageReason, NO_STAGE_RULES, readStageRules, stageFieldMissing, stageTime, StageRulesError } from "@/lib/stage-rules";

describe("stage rules", () => {
  it("reads whatever is stored without failing", () => {
    for (const value of [null, undefined, {}, [], "x", { required: "amount", reasons: 4, days: "soon" }, { days: 0 }, { days: null }]) expect(readStageRules(value)).toEqual(NO_STAGE_RULES);
    expect(readStageRules({ required: ["amount", "amount"], reasons: [" Fees  too high "], days: 7 })).toEqual({ required: ["amount"], reasons: ["Fees too high"], days: 7 });
  });

  it("keeps only fields that exist, and what fits the kind of stage", () => {
    const input = { required: ["amount", "custom:course", "custom:gone", "ownerId"], reasons: ["Fees", "fees ", "", "Went elsewhere"], days: "7" };
    expect(cleanStageRules(input, "OPEN", ["course"])).toEqual({ required: ["amount", "custom:course"], reasons: [], days: 7 });
    expect(cleanStageRules(input, "LOST", ["course"])).toEqual({ required: ["amount", "custom:course"], reasons: ["Fees", "Went elsewhere"], days: null });
    expect(cleanStageRules({}, "OPEN", [])).toEqual(NO_STAGE_RULES);
  });

  it("says what is wrong with rules that can't be saved", () => {
    for (const days of [0, -1, 1.5, 366, "soon"]) expect(() => cleanStageRules({ days }, "OPEN", [])).toThrow(StageRulesError);
    expect(() => cleanStageRules({ reasons: ["x".repeat(81)] }, "LOST", [])).toThrow(/80 characters/);
    expect(() => cleanStageRules({ reasons: Array.from({ length: 31 }, (_, index) => `Reason ${index}`) }, "WON", [])).toThrow(/at most 30/);
    expect(() => cleanStageRules([], "OPEN", [])).toThrow(StageRulesError);
  });

  it("knows when a field is still empty", () => {
    expect([null, undefined, "", "  "].map((value) => stageFieldMissing("TEXT", value))).toEqual([true, true, true, true]);
    expect(stageFieldMissing("NUMBER", 0)).toBe(false);
    expect(stageFieldMissing("MULTI_SELECT", [])).toBe(true);
    expect([false, null, true].map((value) => stageFieldMissing("CHECKBOX", value))).toEqual([true, true, false]);
  });

  it("matches a reason ignoring capitals and spaces, and nothing else", () => {
    expect(matchStageReason(["Fees too high"], " fees  TOO high")).toBe("Fees too high");
    expect(matchStageReason(["Fees too high"], "Fees")).toBeNull();
    expect(matchStageReason(["Fees too high"], undefined)).toBeNull();
  });

  it("counts full days, and is over only after the limit has passed", () => {
    const now = new Date("2026-12-27T12:00:00Z");
    expect(stageTime("2026-12-20T11:00:00Z", 7, now)).toEqual({ days: 7, limit: 7, over: 0 });
    expect(stageTime("2026-12-19T12:00:00Z", 7, now)).toEqual({ days: 8, limit: 7, over: 1 });
    expect(stageTime("2026-12-19T12:00:00Z", null, now)).toEqual({ days: 8, limit: null, over: 0 });
    expect(stageTime("2026-12-28T12:00:00Z", 7, now)?.days).toBe(0);
    expect(stageTime(null, 7, now)).toBeNull();
  });
});
