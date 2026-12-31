import type { ReportAudience } from "@/lib/report-access";

// The built-in reports on tasks, forms, applications, lead sources, first calls, partners, campaigns, rewards and payout
// disputes (docs/crm/modules/reports-analytics.md). Client-safe: the catalog, the access rules, the
// filter bar, the screens and the server share this list.

export type MoreReportDefinition = {
  audience: ReportAudience;
  /** The filter bar's dates, and its person and team. */
  dates: boolean;
  owner: boolean;
};

export const MORE_REPORTS = {
  task_productivity: { audience: "EVERYONE", dates: true, owner: true },
  form_results: { audience: "MANAGER", dates: true, owner: true },
  // Everyone with access to Applications (report-access.ts); it covers the applications they can open.
  admissions_funnel: { audience: "EVERYONE", dates: true, owner: true },
  // Everyone: it covers the opportunities they can open, and leaves out those whose stage is hidden from them.
  close_reasons: { audience: "EVERYONE", dates: true, owner: true },
  // Costs belong to a source, never to a person, so there is no person filter.
  lead_sources: { audience: "ALL_RECORDS", dates: true, owner: false },
  // A manager sees the first calls of the leads they can open, and what their own people did with them.
  first_calls: { audience: "MANAGER", dates: true, owner: true },
  partner_performance: { audience: "ALL_RECORDS", dates: true, owner: true },
  campaign_influence: { audience: "MANAGER", dates: true, owner: true },
  gamification_activity: { audience: "MANAGER", dates: true, owner: true },
  // Everyone: a person their own, a manager their people's (lib/server/targets/progress.ts).
  targets: { audience: "EVERYONE", dates: true, owner: true },
  payout_disputes: { audience: "PAYOUTS", dates: true, owner: false },
} as const satisfies Record<string, MoreReportDefinition>;

export type MoreReportKey = keyof typeof MORE_REPORTS;
export const MORE_REPORT_KEYS = Object.keys(MORE_REPORTS) as MoreReportKey[];

export function isMoreReportKey(key: unknown): key is MoreReportKey {
  return typeof key === "string" && Object.hasOwn(MORE_REPORTS, key);
}
