import { REPORT_RANGE_KEYS, type ReportRangeKey } from "@/lib/report-filter-support";

// The filter every dashboard starts with until a person chooses their own (owner decision, 23 Dec
// 2026), kept in TenantConfig."featureFlags" under "dashboardFilter". Dates, and everyone or a
// person's own records. One person or one team can't be the start for everyone: whoever can't see
// their records would open an empty dashboard. Pure, so the screen and the server agree.
export type DashboardStartingFilter = { range: ReportRangeKey; from: string; to: string; owner: "" | "me" };

export const ONE_PERSON_OR_TEAM = "One person or team can't be the start for everyone. Choose everyone or My records.";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const realDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

/** The filter, or null when it isn't one that can be kept. */
export function readDashboardStartingFilter(raw: unknown): DashboardStartingFilter | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { range, from, to, owner, team } = raw as Record<string, unknown>;
  if (!REPORT_RANGE_KEYS.includes(range as ReportRangeKey) || team || (owner && owner !== "me")) return null;
  const dates = range === "CUSTOM" ? { from: from || "", to: to || "" } : { from: "", to: "" };
  if ([dates.from, dates.to].some((date) => date !== "" && !realDate(date))) return null;
  if (range === "CUSTOM" && ((!dates.from && !dates.to) || (dates.from && dates.to && dates.from > dates.to))) return null;
  return { range: range as ReportRangeKey, from: dates.from as string, to: dates.to as string, owner: owner ? "me" : "" };
}
