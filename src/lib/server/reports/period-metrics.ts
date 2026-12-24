import { query } from "@/lib/db/query";
import { amountHiddenTypeIds } from "@/lib/repositories/opportunities-postgres";
import { scopedRecordsSql, type ReportFilters } from "@/lib/server/report-scope";
import type { DateRange } from "@/lib/server/reports/period";

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

export type PeriodMetrics = { leadsCreated: number; opportunitiesCreated: number; opportunitiesWon: number; opportunitiesLost: number; wonValue: number };

// New leads, new opportunities, and the deals won and lost, for each range. A deal counts as won or
// lost on the day it closed, not the day it was created. Owner and team filters apply.
export async function loadPeriodMetrics(user: ReportUser, ranges: DateRange[], filters: ReportFilters): Promise<PeriodMetrics[]> {
  const scope = { ...filters, from: null, to: null };
  const [leads, deals, hiddenTypes] = await Promise.all([
    scopedRecordsSql(user, "lead", scope, `"createdAt"`),
    scopedRecordsSql(user, "opportunity", scope, `"stageId", amount, "createdAt", "closedAt", "opportunityTypeId"`),
    amountHiddenTypeIds(user as any),
  ]);
  const bounds = [ranges.map((range) => range.start.toISOString()), ranges.map((range) => range.end.toISOString())];
  const periods = (from: number) => `unnest($${from}::timestamptz[], $${from + 1}::timestamptz[]) with ordinality as period(starts, ends, n)`;
  const [leadRows, dealRows] = await Promise.all([
    query<{ n: string; created: number }>(
      `with scoped as (${leads.sql})
       select period.n, count(scoped."createdAt")::int as created
       from ${periods(leads.values.length + 1)} left join scoped on scoped."createdAt" >= period.starts and scoped."createdAt" < period.ends
       group by period.n`,
      [...leads.values, ...bounds],
    ),
    query<{ n: string; created: number; won: number; lost: number; wonValue: number }>(
      `with scoped as (select d.*, coalesce(stage."isWon", false) as "isWon" from (${deals.sql}) d left join "StageDefinition" stage on stage.id = d."stageId")
       select period.n,
              count(*) filter (where scoped."createdAt" >= period.starts and scoped."createdAt" < period.ends)::int as created,
              count(*) filter (where scoped."closedAt" >= period.starts and scoped."closedAt" < period.ends and scoped."isWon")::int as won,
              count(*) filter (where scoped."closedAt" >= period.starts and scoped."closedAt" < period.ends and not scoped."isWon")::int as lost,
              coalesce(sum(scoped.amount) filter (where scoped."closedAt" >= period.starts and scoped."closedAt" < period.ends and scoped."isWon" and coalesce(scoped."opportunityTypeId", '') <> all($${deals.values.length + 3}::text[])), 0)::float8 as "wonValue"
       from ${periods(deals.values.length + 1)} cross join scoped
       group by period.n`,
      [...deals.values, ...bounds, hiddenTypes],
    ),
  ]);
  return ranges.map((_, index) => {
    const lead = leadRows.find((row) => Number(row.n) === index + 1);
    const deal = dealRows.find((row) => Number(row.n) === index + 1);
    return {
      leadsCreated: lead?.created ?? 0,
      opportunitiesCreated: deal?.created ?? 0,
      opportunitiesWon: deal?.won ?? 0,
      opportunitiesLost: deal?.lost ?? 0,
      wonValue: Number(deal?.wonValue ?? 0),
    };
  });
}
