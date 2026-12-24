import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere } from "@/lib/repositories/opportunities-postgres";
import { recordAccessLevel } from "@/lib/server/record-scope";

// Form submissions and voice bot calls hang on a lead and have no owner of their own. Owner decision,
// 24 Dec 2026 ("A"): they follow the same record access as the lead list (own, team, everyone below in
// the hierarchy, shared), so a person sees those of the leads they can open. One with no lead goes by
// its opportunity; one with neither is only for roles that see every record.

type ScopedUser = Parameters<typeof buildLeadWhere>[0];
type Condition = { sql: string; values: unknown[] };

/** True when this person sees only some of the workspace's leads, so lists and counts are shortened. */
export function seesOnlySomeRecords(user: { role?: unknown }): boolean {
  return recordAccessLevel(user as never) !== "ALL";
}

/**
 * The condition for a list of things linked to a lead, placeholders from $1; null when the person sees
 * every record. Add it with `andWhere(values, ...)` (report-scope.ts), which renumbers placeholders.
 * `alias` is the listed table's alias in the caller's query.
 */
export function linkedRecordScope(user: ScopedUser, alias: string): Condition | null {
  if (!seesOnlySomeRecords(user as never)) return null;
  const lead = buildLeadWhere(user, null);
  const deal = buildOpportunityWhere(user as never, null, null);
  const dealSql = deal.sql.replace(/\$(\d+)/g, (_match, index) => `$${Number(index) + lead.values.length}`);
  return {
    sql: `(${alias}."leadId" in (select id from "Lead" ${lead.sql}) or (${alias}."leadId" is null and ${alias}."opportunityId" in (select id from "Opportunity" ${dealSql})))`,
    values: [...lead.values, ...deal.values],
  };
}

/** The same for voice bot calls, plus the test calls this person made to their own phone. */
export function voiceBotCallScope(user: ScopedUser, alias: string): Condition | null {
  const scope = linkedRecordScope(user, alias);
  if (!scope) return null;
  return {
    sql: `(${scope.sql} or (${alias}.trigger = 'TEST_PHONE' and ${alias}."startedBy" = $${scope.values.length + 1}))`,
    values: [...scope.values, user.id],
  };
}
