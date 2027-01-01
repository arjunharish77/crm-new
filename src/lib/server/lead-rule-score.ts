import { query, queryOne, type Queryable } from "@/lib/db/query";
import { looseSource } from "@/lib/source-match";

// Rule-based lead score (Settings › Automation › Lead scoring › Rules): the sum of the active
// rules a lead matches, 0..100. Model scoring is switched off, so this is the only score people
// see; it is kept current on create and update, not only by "Recompute All".
export type LeadScoringRuleRow = { fieldKey: string; operator: string; value: unknown; scoreChange: number | string | null; order?: number };

export function evaluateRuleAgainstLead(rule: LeadScoringRuleRow, lead: Record<string, unknown>) {
  const [fieldValue, compareValue] = looseSource(rule.fieldKey, lead[rule.fieldKey], rule.value);
  switch (rule.operator) {
    case "EQUALS":
      return String(fieldValue ?? "") === String(compareValue ?? "");
    case "NOT_EQUALS":
      return String(fieldValue ?? "") !== String(compareValue ?? "");
    case "CONTAINS":
      return String(fieldValue ?? "").toLowerCase().includes(String(compareValue ?? "").toLowerCase());
    case "GT":
      return Number(fieldValue ?? 0) > Number(compareValue ?? 0);
    case "LT":
      return Number(fieldValue ?? 0) < Number(compareValue ?? 0);
    case "IS_SET":
      return fieldValue !== null && fieldValue !== undefined && String(fieldValue) !== "";
    case "IS_NOT_SET":
      return fieldValue === null || fieldValue === undefined || String(fieldValue) === "";
    default:
      return false;
  }
}

export function ruleScoreForLead(rules: LeadScoringRuleRow[], lead: Record<string, unknown>) {
  let score = 0;
  for (const rule of rules) if (evaluateRuleAgainstLead(rule, lead)) score += Number(rule.scoreChange ?? 0);
  return Math.max(0, Math.min(100, score));
}

export async function loadActiveLeadScoringRules(tenantId: string | null | undefined, client?: Queryable) {
  if (!tenantId) return [];
  return query<LeadScoringRuleRow>(
    `select "fieldKey", operator, value, "scoreChange", "order" from "LeadScoringRule"
      where "tenantId" = $1 and "isActive" = true and "deletedAt" is null order by "order" asc`,
    [tenantId],
    client,
  );
}

// Re-scores a lead after a write that bypassed the normal lead update (automation steps, form
// duplicate updates), on the caller's client so it joins the same transaction.
export async function refreshLeadRuleScore(tenantId: string | null | undefined, leadId: string, client?: Queryable) {
  if (!tenantId || !leadId) return null;
  const lead = await queryOne<Record<string, unknown>>('select * from "Lead" where "tenantId" = $1 and id = $2', [tenantId, leadId], client);
  if (!lead) return null;
  const score = ruleScoreForLead(await loadActiveLeadScoringRules(tenantId, client), lead);
  if (Number(lead.score) !== score) await query('update "Lead" set score = $1 where "tenantId" = $2 and id = $3', [score, tenantId, leadId], client);
  return score;
}
