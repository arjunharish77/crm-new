// Model scores are switched off platform-wide (MODEL_SCORING_ENABLED), so the score people see is
// the rule score (Lead.score, from Settings › Lead scoring › Rules). When model scoring is on and
// a record has a model score, that is shown instead.
export type LeadScoreDisplay = { kind: "PREDICTIVE" | "RULE" | "NONE"; value: number | null; label: string };

export function leadScoreDisplay(lead: { score?: number | null; predictiveScore?: { conversionProbability?: number | null } | null }): LeadScoreDisplay {
  const model = lead.predictiveScore?.conversionProbability;
  if (typeof model === "number") return { kind: "PREDICTIVE", value: Math.round(model), label: "Model score" };
  if (typeof lead.score === "number") return { kind: "RULE", value: Math.round(lead.score), label: "Rule score from your workspace's scoring rules" };
  return { kind: "NONE", value: null, label: "Not scored" };
}

export function isModelScoreField(key: string) {
  return key.startsWith("predictive");
}

export function withoutModelScoreFields<T extends { key: string }>(fields: T[], modelScoringOn: boolean): T[] {
  return modelScoringOn ? fields : fields.filter((field) => !isModelScoreField(field.key));
}
