import { query } from "@/lib/db/query";
import { ENDED_STATUSES } from "@/lib/internal-tickets/types";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { ticketScopeSql, ticketViewer, type TicketUser } from "@/lib/server/internal-tickets/access";
import { LATE_SQL } from "@/lib/server/internal-tickets/list";
import { personNames } from "@/lib/server/internal-tickets/store";
import { NO_REPORT_FILTERS, timeZoneBucketSql, type ReportFilters } from "@/lib/server/report-scope";
import { assertReportAccess } from "@/lib/server/reports/access";
import { bucketsBetween, reportPeriod } from "@/lib/server/reports/period";

// The "Internal tickets" report. A ticket counts once, on the day it was raised, and only for someone who can open it:
// the same rule as the list (ticketScopeSql), so an admin's figures leave out private tickets that aren't theirs.
// Everything is counted in the database, so there is no row limit.

export type TicketFigures = {
  raised: number; solved: number; open: number; late: number; reopened: number;
  /** Minutes by the clock; time spent waiting for the raiser isn't in the time to solve. */
  solveMedian: number | null; solveAverage: number | null; replyMedian: number | null; replyAverage: number | null;
};
const NONE: TicketFigures = { raised: 0, solved: 0, open: 0, late: 0, reopened: 0, solveMedian: null, solveAverage: null, replyMedian: null, replyAverage: null };

const SOLVED = `t.status in ('RESOLVED', 'CLOSED')`;
const OPEN = `t.status not in ('RESOLVED', ${ENDED_STATUSES.map((status) => `'${status}'`).join(", ")})`;
const SOLVE_MINUTES = `case when ${SOLVED} and t."resolvedAt" is not null and t."openedAt" is not null then greatest(0, extract(epoch from t."resolvedAt" - t."openedAt") - t."waitedSeconds") / 60 end`;
const REPLY_MINUTES = `case when t."firstRepliedAt" is not null and t."openedAt" is not null then greatest(0, extract(epoch from t."firstRepliedAt" - t."openedAt")) / 60 end`;

export async function getInternalTicketsReport(user: TicketUser, filters: ReportFilters = NO_REPORT_FILTERS, categoryId: string | null = null) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user, "internal_tickets");
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  const values: unknown[] = [tenantId, await getTenantTimeZone(tenantId)];
  const bind = (value: unknown) => `$${values.push(value)}`;
  const clauses = [`t."tenantId" = $1`, ticketScopeSql(viewer, values)];
  if (filters.from) clauses.push(`t."createdAt" >= (${bind(filters.from)}::date::timestamp at time zone $2)`);
  if (filters.to) clauses.push(`t."createdAt" < ((${bind(filters.to)}::date + 1)::timestamp at time zone $2)`);
  if (filters.ownerIds) clauses.push(`t."handlerId" = any(${bind(filters.ownerIds)}::text[])`);
  if (filters.teamId) clauses.push(`t."handlerId" in (select u.id from "User" u where u."tenantId" = $1 and u."teamId"::text = ${bind(filters.teamId)})`);
  if (categoryId) clauses.push(`t."categoryId" = ${bind(categoryId)}`);

  const choiceValues: unknown[] = [tenantId];
  const [rows, categories] = await Promise.all([
    query<TicketFigures & { kind: number; categoryId: string | null; handlerId: string | null; month: string | null }>(
      `with mine as (select t."categoryId", t."handlerId", ${timeZoneBucketSql(`t."createdAt"`, "month", "$2")} as month, ${SOLVED} as solved, ${OPEN} as open,
              (t."wasLate" or ${LATE_SQL}) as late, t."reopenCount" > 0 as reopened, ${SOLVE_MINUTES} as solve, ${REPLY_MINUTES} as reply
         from "InternalTicket" t where ${clauses.join(" and ")})
       select grouping("categoryId", "handlerId", month)::int as kind, "categoryId", "handlerId", month, count(*)::int as raised,
              count(*) filter (where solved)::int as solved, count(*) filter (where open)::int as open, count(*) filter (where late)::int as late, count(*) filter (where reopened)::int as reopened,
              (percentile_cont(0.5) within group (order by solve))::float8 as "solveMedian", avg(solve)::float8 as "solveAverage",
              (percentile_cont(0.5) within group (order by reply))::float8 as "replyMedian", avg(reply)::float8 as "replyAverage"
         from mine group by grouping sets ((), ("categoryId"), ("handlerId"), (month))`, values),
    // Every category this person has a ticket of, whatever the dates: what the category filter offers.
    query<{ id: string; name: string }>(
      `select c.id, c.name from "InternalTicketCategory" c where c."tenantId" = $1 and exists (select 1 from "InternalTicket" t where t."tenantId" = $1 and t."categoryId" = c.id and ${ticketScopeSql(viewer, choiceValues)})
        order by c."position", lower(c.name)`, choiceValues),
  ]);
  const figures = ({ raised, solved, open, late, reopened, solveMedian, solveAverage, replyMedian, replyAverage }: TicketFigures): TicketFigures => ({ raised, solved, open, late, reopened, solveMedian, solveAverage, replyMedian, replyAverage });
  // `grouping` gives one bit for each column that is NOT grouped by, the first column highest.
  const [TOTAL, CATEGORY, HANDLER, MONTH] = [7, 3, 5, 6];
  const of = (kind: number) => rows.filter((row) => row.kind === kind);
  const names = await personNames(tenantId, of(HANDLER).map((row) => row.handlerId));
  const categoryNames = new Map(categories.map((category) => [category.id, category.name]));
  const months = new Map(of(MONTH).map((row) => [row.month!, row]));
  const days = [...months.keys()].sort();
  const total = of(TOTAL)[0];
  return {
    reportKey: "internal_tickets" as const,
    generatedAt: new Date().toISOString(),
    period: reportPeriod(filters),
    categoryId,
    totals: total ? figures(total) : NONE,
    byCategory: of(CATEGORY).map((row) => ({ categoryId: row.categoryId!, category: categoryNames.get(row.categoryId!) ?? "Deleted category", ...figures(row) })),
    byHandler: of(HANDLER).map((row) => ({ handlerId: row.handlerId, handler: row.handlerId ? names.get(row.handlerId) ?? "Someone who left" : null, ...figures(row) })),
    byMonth: days.length ? bucketsBetween(days[0], days[days.length - 1], "month").map(({ start }) => ({ month: start, ...figures(months.get(start) ?? { ...NONE }) })) : [],
    categories,
  };
}
export type InternalTicketsReport = Awaited<ReturnType<typeof getInternalTicketsReport>>;
