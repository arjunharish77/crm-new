import { canSeeReport, reportAudience } from "@/lib/report-access";
import { reportStatus } from "@/lib/report-catalog";
import { AccessDeniedError } from "@/lib/server/module-access-error";

// Owner decision Q4 (23 Dec 2026): who sees which built-in report. The rule itself is in
// lib/report-access.ts; this is where the server applies it. Every get…ReportForTenant function
// calls assertReportAccess, so routes, dashboard widgets, exports, schedules and rollups can't
// differ from each other.

export const REPORT_ACCESS_DENIED = "REPORT_ACCESS_DENIED";
export const REPORT_ACCESS_MESSAGE = "Your role can't open this report. Ask an admin if you need it.";
export const REPORT_OFF_MESSAGE = "This report is switched off in this workspace.";

export type ReportViewer = {
  id: string;
  isPlatformAdmin?: boolean | null;
  isTenantAdmin?: boolean | null;
  hasReports?: boolean | null; // someone reports to them, so they count as a manager
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
};

// Work no person asked for: the daily data quality scan, the case snapshot and scheduled rollups.
// These ids are never a real user's (users have uuids), and such a caller carries no role.
const SYSTEM_CALLERS = new Set(["system", "report-refresh-worker"]);

export function isSystemReportCaller(user: ReportViewer) {
  return SYSTEM_CALLERS.has(user.id) && !user.role;
}

export function assertReportAccess(user: ReportViewer, reportKey: string) {
  if (isSystemReportCaller(user)) return;
  if (!canSeeReport(user, reportKey)) throw new AccessDeniedError(REPORT_ACCESS_MESSAGE, REPORT_ACCESS_DENIED);
  // The catalogue hides a report whose module is off for the workspace; asked for directly, it is refused too.
  if (reportStatus(user, reportKey) === "off") throw new AccessDeniedError(REPORT_OFF_MESSAGE, REPORT_ACCESS_DENIED);
}

// Commission and payout figures inside other reports (forecast, unusual days, the scorecard).
export function canSeePayoutFigures(user: ReportViewer) {
  return isSystemReportCaller(user) || canSeeReport(user, "commission_payout_summary");
}

// Marketing spend and return inside other reports (paths to conversion).
export function canSeeSpendFigures(user: ReportViewer) {
  return isSystemReportCaller(user) || canSeeReport(user, "campaign_roi");
}

export { reportAudience };
