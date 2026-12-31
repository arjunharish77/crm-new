import { MORE_REPORTS, type MoreReportKey } from "@/lib/more-report-keys";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { assertReportAccess } from "@/lib/server/reports/access";
import { reportPeriod } from "@/lib/server/reports/period";
import { NO_REPORT_FILTERS, usableReportFilters, type ReportFilters } from "@/lib/server/report-scope";
import { admissionsFunnel } from "@/lib/server/reports/more/applications";
import { campaignInfluence } from "@/lib/server/reports/more/campaigns";
import { closeReasons } from "@/lib/server/reports/more/close-reasons";
import { loadMoreEnv, type MoreEnv, type ReportUser, type Row } from "@/lib/server/reports/more/env";
import { firstCallsReport } from "@/lib/server/reports/more/first-calls";
import { formResults } from "@/lib/server/reports/more/forms";
import { gamificationActivity } from "@/lib/server/reports/more/gamification";
import { leadSourcesReport } from "@/lib/server/reports/more/lead-sources";
import { partnerPerformance } from "@/lib/server/reports/more/partners";
import { payoutDisputes } from "@/lib/server/reports/more/payouts";
import { targetsReport } from "@/lib/server/reports/more/targets";
import { taskProductivity } from "@/lib/server/reports/more/tasks";

// The way in to the reports in this folder: routes, exports, schedules and widgets all come through
// here, so the same access checks, module switches and filters apply everywhere.

const REPORTS: Record<MoreReportKey, { modules: string[]; build: (env: MoreEnv) => Promise<Row>; note?: string }> = {
  task_productivity: { modules: ["TASKS"], build: taskProductivity },
  form_results: { modules: ["FORMS"], build: formResults },
  admissions_funnel: { modules: ["PRODUCT_CATALOG"], build: admissionsFunnel },
  close_reasons: { modules: ["OPPORTUNITIES"], build: closeReasons },
  lead_sources: { modules: [], build: leadSourcesReport },
  first_calls: { modules: ["TELEPHONY"], build: firstCallsReport },
  partner_performance: { modules: ["PARTNERS"], build: partnerPerformance },
  campaign_influence: { modules: ["MARKETING", "OPPORTUNITIES"], build: campaignInfluence },
  gamification_activity: { modules: ["GAMIFICATION"], build: gamificationActivity },
  targets: { modules: [], build: targetsReport, note: "Weeks and months that share a day with the dates are shown whole." },
  payout_disputes: { modules: ["PAYOUTS"], build: payoutDisputes, note: "Disputes belong to partners, so the person and team filters don't apply." },
};

export async function getMoreReportForTenant(user: ReportUser, key: MoreReportKey, filters: ReportFilters = NO_REPORT_FILTERS, now = new Date()): Promise<Row> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  assertReportAccess(user, key);
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin ?? undefined });
  const { modules, build, note } = REPORTS[key];
  for (const moduleKey of modules) await assertTenantModule(user as any, moduleKey);
  const { dates, owner } = MORE_REPORTS[key];
  filters = usableReportFilters(user, key, filters);
  const report = await build(await loadMoreEnv(user, key, filters, now));
  return { reportKey: key, generatedAt: now.toISOString(), period: reportPeriod(filters, { dates, owner, team: owner }, null, note ?? null), ...report };
}
