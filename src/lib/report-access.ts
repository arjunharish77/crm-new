import { canUseModule, effectiveModuleLevels } from "@/lib/module-access";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { CALL_REPORT_KEYS } from "@/lib/call-report-keys";
import { MORE_REPORT_KEYS, MORE_REPORTS } from "@/lib/more-report-keys";
import { canUseApplications } from "@/lib/application-access";
import { isFieldHidden } from "@/lib/field-permission-map";
import { WHATSAPP_REPORT_KEYS, WHATSAPP_REPORTS } from "@/lib/whatsapp/reports";

// Who sees which inbuilt report (owner decision Q4, 23 Dec 2026: one fixed split). Pure, so the
// report library, dashboards and the server use the same rule; the server is what enforces it.
//   EVERYONE    any staff member who can use Reports; the numbers cover only records they can open
//   MANAGER     roles that see team or all records, and anyone other people report to
//   PAYOUTS     admins, and roles where Payouts access was granted
//   ALL_RECORDS admins, and roles that see all records
export type ReportAudience = "EVERYONE" | "MANAGER" | "PAYOUTS" | "ALL_RECORDS";

export const REPORT_AUDIENCE: Record<string, ReportAudience> = {
  funnel_conversion_by_stage: "EVERYONE",
  activity_call_volume_trends: "EVERYONE",
  telephony_call_performance: "EVERYONE",
  rep_performance: "EVERYONE",
  sla_response_breaches: "EVERYONE",
  task_sla_performance: "EVERYONE",
  case_analytics: "EVERYONE",
  internal_tickets: "EVERYONE",
  portal_results: "EVERYONE",
  // A counsellor sees only their own numbers in these, a manager their people's
  // (server/reports/calls), so everyone may open them.
  ...Object.fromEntries(CALL_REPORT_KEYS.map((key) => [key, "EVERYONE" as const])),
  // Tasks, forms, applications, partners, campaigns, points and disputes keep theirs with their keys.
  ...Object.fromEntries(MORE_REPORT_KEYS.map((key) => [key, MORE_REPORTS[key].audience])),
  // WhatsApp: a counsellor sees their own figures, a manager their people's (server/whatsapp/report-scope.ts).
  ...Object.fromEntries(WHATSAPP_REPORT_KEYS.map((key) => [key, WHATSAPP_REPORTS[key].audience])),

  commission_payout_summary: "PAYOUTS",

  campaign_roi: "ALL_RECORDS",
  lead_source_roi: "ALL_RECORDS",
  executive_scorecard: "ALL_RECORDS",
  // Saved once a day for the whole workspace, so it can't be narrowed to a team.
  data_quality_history: "ALL_RECORDS",
};

type Viewer = {
  tenantId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  hasReports?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
};

// A report missing from the list is for managers: a new report is never open to everyone by accident.
export function reportAudience(reportKey: string): ReportAudience {
  return REPORT_AUDIENCE[reportKey] ?? "MANAGER";
}

// Reports made of one field. They are closed to somebody from whom that field is hidden: narrowed to one
// person and day, the totals would say it (owner, 27 Dec 2026; AI apps already worked this way).
const MADE_OF: Record<string, ["leads" | "opportunities", string]> = {
  funnel_conversion_by_stage: ["opportunities", "stageId"], funnel_explorer: ["opportunities", "stageId"], cohort_funnel_progression: ["opportunities", "stageId"],
  lead_coverage: ["leads", "status"], lead_sources: ["leads", "source"],
};
export const isReportOfHiddenField = (viewer: Pick<Viewer, "role" | "permissionTemplates">, reportKey: string) => Object.hasOwn(MADE_OF, reportKey) && isFieldHidden(viewer, ...MADE_OF[reportKey]);

export function canSeeReport(viewer: Viewer | null | undefined, reportKey: string): boolean {
  if (!viewer || isReportOfHiddenField(viewer, reportKey)) return false;
  const permissions = viewer.role && typeof viewer.role === "object" ? viewer.role.permissions : null;
  if (viewer.isPlatformAdmin || viewer.isTenantAdmin || isTenantAdminPermissions(permissions)) return true;
  if (permissions?.isPartnerRole) return false;
  const levels = effectiveModuleLevels(viewer);
  if (!canUseModule(viewer, "reports", "read", levels)) return false;
  // Applications have a permission of their own; a report can't show more than their page does.
  if (reportKey === "admissions_funnel" && !canUseApplications({ tenantId: viewer.tenantId, role: viewer.role, permissionTemplates: viewer.permissionTemplates }, "read")) return false;
  if (reportKey === "portal_results" && !canUseModule(viewer, "portals", "read", levels)) return false;
  if (reportKey === "internal_tickets" && !canUseModule(viewer, "internalTickets", "read", levels)) return false;
  switch (reportAudience(reportKey)) {
    case "EVERYONE":
      return true;
    case "MANAGER":
      // A role that never set record access sees every record (record-scope.ts), so it counts here.
      // Someone with people reporting to them is a manager, whatever their role's record access.
      return !!viewer.hasReports || permissions?.recordAccess !== "OWN";
    case "PAYOUTS":
      // Money needs access that was granted: "not set" means open for other modules, not for this.
      return !!levels.payouts && levels.payouts !== "none";
    case "ALL_RECORDS":
      return permissions?.recordAccess === "ALL";
  }
}
