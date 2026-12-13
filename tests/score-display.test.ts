import { describe, expect, it } from "vitest";
import { isModelScoreField, leadScoreDisplay, withoutModelScoreFields } from "@/lib/display/score";

describe("score display (rule scores only while model scoring is off)", () => {
  it("shows the rule score when there is no model score", () => {
    expect(leadScoreDisplay({ score: 30, predictiveScore: null })).toEqual({ kind: "RULE", value: 30, label: "Rule score from your workspace's scoring rules" });
    expect(leadScoreDisplay({ score: 0 })).toMatchObject({ kind: "RULE", value: 0 });
  });
  it("shows the model score only when one is present (model scoring on)", () => {
    expect(leadScoreDisplay({ score: 30, predictiveScore: { conversionProbability: 72.4 } })).toMatchObject({ kind: "PREDICTIVE", value: 72 });
  });
  it("shows nothing without any score", () => {
    expect(leadScoreDisplay({ score: null })).toEqual({ kind: "NONE", value: null, label: "Not scored" });
  });
  it("recognises and removes model-score fields while model scoring is off", () => {
    expect(isModelScoreField("predictiveScoreBand")).toBe(true);
    expect(isModelScoreField("predictiveScore.duplicateRisk")).toBe(true);
    expect(isModelScoreField("score")).toBe(false);
    const fields = [{ key: "score" }, { key: "predictiveScoreBand" }, { key: "predictiveScore.confidence" }];
    expect(withoutModelScoreFields(fields, false).map((field) => field.key)).toEqual(["score"]);
    expect(withoutModelScoreFields(fields, true)).toHaveLength(3);
  });
});
