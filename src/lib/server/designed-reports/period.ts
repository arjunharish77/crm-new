import type { ReportRangeKey } from "@/lib/report-filter-support";
import { getTenantTimeZone } from "@/lib/server/date-format";

/** The days a named range stands for, as the filter bar works them out (reportFilterDates), in the workspace's time zone. */
export function datesOfPeriod(period: string, timeZone: string, now = new Date()): { from: string | null; to: string | null } {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [year, month, day] = today.split("-").map(Number);
  const on = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  const daysAgo = (days: number) => on(year, month, day - days);
  const ranges: Partial<Record<ReportRangeKey, [string, string]>> = {
    TODAY: [today, today], YESTERDAY: [daysAgo(1), daysAgo(1)],
    LAST_7_DAYS: [daysAgo(6), today], LAST_30_DAYS: [daysAgo(29), today], LAST_90_DAYS: [daysAgo(89), today],
    THIS_MONTH: [on(year, month, 1), today], LAST_MONTH: [on(year, month - 1, 1), on(year, month, 0)], THIS_YEAR: [on(year, 1, 1), today],
  };
  const [from, to] = Object.hasOwn(ranges, period) ? ranges[period as ReportRangeKey]! : [null, null];
  return { from, to };
}

export const periodDates = async (tenantId: string, period: string) => datesOfPeriod(period, await getTenantTimeZone(tenantId));
