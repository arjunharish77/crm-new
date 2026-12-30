import { canUseApplications } from "@/lib/application-access";
import { canUseModule } from "@/lib/module-access";

// Which records a person can use in custom reports, metrics and dashboard widgets (#174): not those
// of a module the workspace switched off, nor of one their role can't open. Pure, so the builder's
// lists and the server use the same rule; the server is what enforces it (reporting-query.ts, crm.ts).

type Rule = { name: string; module?: string; feature?: string; access?: string; /** Not a module of the role's list: applications have a permission of their own. */ allowed?: (viewer: Viewer) => boolean };

const OPPORTUNITIES: Rule = { name: "opportunities", module: "OPPORTUNITIES", feature: "opportunityEnabled", access: "opportunities" };
const CALLS: Rule = { name: "calls", module: "TELEPHONY" };
const CASES: Rule = { name: "cases", module: "SERVICE_DESK" };
const PAYOUTS: Rule = { name: "commission and payouts", module: "PAYOUTS", feature: "payoutsEnabled" };

const APPLICATIONS: Rule = { name: "applications", module: "PRODUCT_CATALOG", allowed: (viewer) => canUseApplications(viewer as any, "read") };

const RULES: Record<string, Rule> = {
  lead: { name: "leads", module: "LEADS", access: "leads" },
  leadOwner: { name: "leads", module: "LEADS", access: "leads" },
  opportunity: OPPORTUNITIES,
  opportunityOwner: OPPORTUNITIES,
  stage: OPPORTUNITIES,
  activity: { name: "activities", module: "ACTIVITIES", access: "activities" },
  activityType: { name: "activities", module: "ACTIVITIES", access: "activities" },
  activityCreator: { name: "activities", module: "ACTIVITIES", access: "activities" },
  task: { name: "tasks", module: "TASKS", access: "tasks" },
  taskOwner: { name: "tasks", module: "TASKS", access: "tasks" },
  telephonyCall: CALLS,
  telephonyAgent: CALLS,
  case: CASES,
  caseType: CASES,
  caseStatus: CASES,
  casePriority: CASES,
  caseOwner: CASES,
  application: APPLICATIONS,
  applicationOwner: APPLICATIONS,
  commissionLedger: PAYOUTS,
  payout: PAYOUTS,
  partner: { name: "partners", module: "PARTNERS" },
  journeyEnrollment: { name: "journeys", module: "MARKETING" },
  recordScore: { name: "scores", module: "PREDICTIVE_SCORING" },
};

type Viewer = {
  isPlatformAdmin?: boolean | null;
  moduleAvailability?: Record<string, unknown> | null;
  moduleEntitlements?: Record<string, string> | null;
  features?: Record<string, boolean> | null;
} | null | undefined;

/** "open", "off" (its module is switched off) or "denied" (this role can't open it). */
export function datasetStatus(viewer: Viewer, object: string): "open" | "off" | "denied" {
  const rule = RULES[object];
  if (!rule) return "open";
  if (rule.module && viewer?.moduleAvailability?.[rule.module]) return "off";
  if (!viewer?.isPlatformAdmin) {
    const status = rule.module ? viewer?.moduleEntitlements?.[rule.module] : undefined;
    if (status === "DISABLED" || status === "SUSPENDED") return "off";
    // The older flag only counts where no module status was loaded (effectiveTenantFeatures).
    if (!viewer?.moduleEntitlements && rule.feature && viewer?.features?.[rule.feature] === false) return "off";
  }
  if (rule.allowed && !rule.allowed(viewer)) return "denied";
  return rule.access && !canUseModule(viewer as any, rule.access, "read") ? "denied" : "open";
}

/** What the records are called in "… are switched off in this workspace." */
export const datasetName = (object: string) => RULES[object]?.name ?? "these records";

const WIDGET_DATASETS: Record<string, string> = { LEADS: "lead", OPPORTUNITIES: "opportunity", ACTIVITIES: "activity" };

/** The records behind a widget made from records (not from a report), or null. */
export function widgetDataset(widget: { type?: string; config?: any }): string | null {
  if (widget.type === "FUNNEL" || widget.type === "SANKEY") return widget.config?.reportKey || widget.config?.appReportKey ? null : "opportunity";
  if (widget.config?.reportKey || widget.config?.appReportKey) return null;
  return WIDGET_DATASETS[String(widget.config?.module ?? "").toUpperCase()] ?? null;
}
