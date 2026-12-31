import { canUseModule } from "@/lib/module-access";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { EMAIL_REPORT_DATASETS, EMAIL_REPORT_KEYS, isEmailReportKey } from "@/lib/communication-reports/datasets";
import { canSeeReport } from "@/lib/report-access";
import type { CallReportKey } from "@/lib/call-report-keys";
import { effectiveTenantFeatures } from "@/lib/tenant-provisioning";
import { voiceBotAccess } from "@/lib/voice-bot-access-level";
import type { WhatsAppReportKey } from "@/lib/whatsapp/reports";

// The inbuilt reports as people see them (UI review 23 Dec 2026, R18): plain names, one sentence
// each, and groups by what the reader is looking for. Keys and endpoints are unchanged, so links in
// scheduled emails keep working.

export const REPORT_GROUPS = ["Sales", "Team", "Calls and activity", "Service", "Marketing", "Email", "WhatsApp", "Money", "Data quality and trends"] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export type InbuiltReportOption = {
    value: string;
    label: string;
    category: ReportGroup;
    endpoint: string;
    description: string;
    /** Module entitlement that must be on (or an older feature flag, `feature`). */
    module?: string;
    feature?: "payoutsEnabled" | "opportunityEnabled" | "automationEnabled" | "formBuilderEnabled";
};

const report = (value: string, label: string, category: ReportGroup, slug: string, description: string, extra: Partial<InbuiltReportOption> = {}): InbuiltReportOption => ({
    value, label, category, endpoint: `/reports/inbuilt/${slug}`, description, ...extra,
});

// The call, disposition and counsellor reports share one endpoint.
const callReport = (key: CallReportKey, label: string, description: string, category: ReportGroup = "Calls and activity") => report(key, label, category, `calls/${key}`, description, { module: "TELEPHONY" });

// The WhatsApp reports share one endpoint too; they need WhatsApp switched on for the workspace (owner decision W17).
const whatsAppReport = (key: WhatsAppReportKey, label: string, description: string) => report(key, label, "WhatsApp", `whatsapp/${key}`, description, { module: "COMMUNICATIONS_WHATSAPP" });

export const INBUILT_REPORT_OPTIONS: InbuiltReportOption[] = [
    report("funnel_conversion_by_stage", "Pipeline by stage", "Sales", "funnel-by-stage", "How many opportunities are at each stage, what they are worth, and how many were won or lost.", { feature: "opportunityEnabled" }),
    report("funnel_conversion_by_source_campaign", "Results by source and campaign", "Sales", "funnel-by-source-campaign", "Which sources and campaigns bring leads that become opportunities and wins."),
    report("funnel_explorer", "Where deals get stuck", "Sales", "funnel-explorer", "How long deals sit in each stage, where they are lost, and which segments win most.", { feature: "opportunityEnabled" }),
    report("close_reasons", "Why opportunities are won or lost", "Sales", "more/close_reasons", "The reasons chosen when opportunities were won or lost, what they were worth and who owned them.", { module: "OPPORTUNITIES", feature: "opportunityEnabled" }),
    report("admissions_funnel", "Admissions funnel", "Sales", "more/admissions_funnel", "Applications by stage, program, intake and person, and the documents still missing.", { module: "PRODUCT_CATALOG" }),
    report("portal_results", "Portal results", "Sales", "portal-results", "The way from a visit to a paid fee on a portal: where people stop, and who hasn't finished.", { module: "PORTALS" }),
    report("partner_performance", "Partner performance", "Sales", "more/partner_performance", "Leads, wins and first response for each partner, with commission for people with payouts access.", { module: "PARTNERS" }),
    report("cohort_funnel_progression", "Lead groups over time", "Sales", "cohort-funnel-progression", "How far each group of leads, such as each month's new leads, gets through the stages."),
    report("period_comparison", "This period and last period", "Sales", "period-comparison", "Leads, opportunities, wins and win rate next to the period before."),

    callReport("counsellor_day_summary", "Counsellor day", "What each person did: calls, talk time, dispositions, follow-ups and working time.", "Team"),
    callReport("counsellor_performance", "Counsellor performance", "Each person's calls and results next to the period before and the team's average.", "Team"),
    callReport("lead_coverage", "Leads being missed", "Open leads that were never called, never reached or not followed up in time.", "Team"),
    callReport("callback_follow_up", "Follow-ups and callbacks", "Whether promised callbacks were made on time, late or not at all.", "Team"),
    report("rep_performance", "Rep performance", "Team", "rep-performance", "Leads, wins, activities and first response for each person."),
    report("sla_response_breaches", "First response", "Team", "sla-response-breaches", "Leads that waited too long for a first response, by owner."),
    report("task_sla_performance", "Task deadlines", "Team", "task-sla-performance", "Tasks done on time and late, by owner."),
    report("task_productivity", "Task productivity", "Team", "more/task_productivity", "Tasks added, done on time and still open, for each person.", { module: "TASKS" }),
    report("targets", "Targets", "Team", "more/targets", "How people and teams did against their weekly and monthly targets, now and in past weeks and months."),
    report("gamification_activity", "Points and rewards", "Team", "more/gamification_activity", "Points, badges and rewards for each person, and what the points were given for.", { module: "GAMIFICATION" }),
    report("reassignment_impact", "Effect of reassigning leads", "Team", "reassignment-impact", "Whether leads that change owner convert less or wait longer."),
    report("distribution_fairness", "Assignment fairness", "Team", "distribution-fairness", "How evenly new leads and opportunities are shared out."),
    report("next_best_action_performance", "Suggested actions", "Team", "next-best-action-performance", "How often people accept the suggested next action.", { module: "NEXT_BEST_ACTION" }),

    report("activity_call_volume_trends", "Activities and calls", "Calls and activity", "activity-call-volume-trends", "Activities and calls logged each day, and how many are overdue."),
    report("telephony_call_performance", "Call results", "Calls and activity", "telephony-call-performance", "Connect rate and call length, overall and for each person.", { module: "TELEPHONY" }),
    report("first_calls", "First calls", "Calls and activity", "more/first_calls", "How soon new leads are called and reached, who takes the calls they are asked for, and which booked calls took place.", { module: "TELEPHONY" }),
    callReport("call_log", "Call log", "Every call, with the lead, the result, its length and the disposition given."),
    callReport("calls_by_hour", "Best times to call", "Calls made and the share that connected, for each hour and weekday."),
    callReport("call_attempts", "Calls needed to reach a lead", "How many calls it takes before a lead answers, and when people stop trying."),
    callReport("missed_calls", "Missed incoming calls", "Incoming calls nobody took, whether someone called back, and how soon."),
    callReport("disposition_summary", "Dispositions by outcome", "How often each outcome was given, by person, source and opportunity type."),
    callReport("disposition_log", "Disposition log", "Every disposition, with its outcome, notes, next action and callback."),
    callReport("call_disposition_gaps", "Calls without a disposition", "Connected calls with no outcome recorded, and dispositions with no call."),
    callReport("disposition_results", "What happens after each outcome", "How many leads moved forward, were won or were lost after each outcome."),
    report("voice_bot_performance", "Voice bots", "Calls and activity", "voice-bot-performance", "Calls, answers and results for each voice bot.", { module: "VOICE_BOT" }),

    report("case_analytics", "Cases", "Service", "case-analytics", "Open cases, response and resolution times met, and who is handling them.", { module: "SERVICE_DESK" }),
    report("internal_tickets", "Internal tickets", "Service", "internal-tickets", "Tickets staff raise to each other: how many are solved, how many are late, and how long they take.", { module: "INTERNAL_TICKETS" }),

    report("lead_source_roi", "Return by lead source", "Marketing", "lead-source-roi", "What each lead source costs and what it brings in."),
    report("lead_sources", "Lead sources", "Marketing", "more/lead_sources", "What each ad form and agency sent, how many were new, and what a lead, an opportunity and an enrolment cost."),
    report("campaign_roi", "Return by journey", "Marketing", "campaign-roi", "What each marketing journey costs and the won value credited to it.", { module: "MARKETING" }),
    report("journey_performance", "Journeys", "Marketing", "journey-performance", "How many people are in each marketing journey, and how many converted or left.", { module: "MARKETING" }),
    report("marketing_attribution_summary", "Credit by source", "Marketing", "marketing-attribution-summary", "Which sources get the credit for conversions.", { module: "MARKETING" }),
    report("attribution_explorer", "Paths to conversion", "Marketing", "attribution-explorer", "The touches each converted record had, with credit by source, journey and partner.", { module: "MARKETING" }),
    report("campaign_influence", "Opportunities reached by campaigns", "Marketing", "more/campaign_influence", "Opportunities whose lead was sent a campaign message first, and how many were won.", { module: "MARKETING", feature: "opportunityEnabled" }),
    report("form_results", "Form results", "Marketing", "more/form_results", "The leads and wins each form and link source brought in, and which questions people answer.", { feature: "formBuilderEnabled" }),
    report("form_drop_off", "Form drop-off", "Marketing", "form-drop-off", "The step at which people leave a form before sending it.", { feature: "formBuilderEnabled" }),
    report("sender_reputation", "Message delivery by channel", "Marketing", "sender-reputation", "Messages sent, failed and bounced on each channel, with the main reasons."),

    ...EMAIL_REPORT_KEYS.map((key) => ({ value: key, label: EMAIL_REPORT_DATASETS[key].label, category: "Email" as const, endpoint: `/reports/inbuilt/email/${key}`, description: EMAIL_REPORT_DATASETS[key].description })),

    whatsAppReport("whatsapp_messages", "WhatsApp messages", "Messages sent, delivered, read, replied to and received, by day, by our number and by source."),
    whatsAppReport("whatsapp_templates", "WhatsApp templates", "How each template does: sent, and its delivery, read, reply and failure rates."),
    whatsAppReport("whatsapp_people", "WhatsApp by person and team", "Messages sent and received for each person and team."),
    whatsAppReport("whatsapp_failures", "WhatsApp messages not delivered", "Why messages weren't delivered, most common reason first."),
    whatsAppReport("whatsapp_reply_times", "WhatsApp reply times", "How long customers waited for a person's reply, by the clock and in working hours, and how many chats are waiting now."),
    whatsAppReport("whatsapp_opt_outs", "WhatsApp opt-outs", "STOP replies and leads marked Do not WhatsApp, day by day."),
    whatsAppReport("whatsapp_billing", "WhatsApp billing categories", "How many messages fall in each of Meta's billing categories. Counts only, no amounts."),

    report("commission_payout_summary", "Commission and payouts", "Money", "commission-payout-summary", "Commission earned, paid and still to pay, for each partner.", { feature: "payoutsEnabled" }),
    report("payout_disputes", "Payout disputes", "Money", "more/payout_disputes", "Disputes raised, how long they took to decide, and payouts on hold.", { feature: "payoutsEnabled" }),

    report("executive_scorecard", "Business overview", "Data quality and trends", "executive-scorecard", "The main figures from sales, calls, cases, partners and marketing on one page."),
    report("anomaly_detection", "Unusual days", "Data quality and trends", "anomaly-detection", "Figures that are far above or below their usual level today."),
    report("forecast", "Next 7 days", "Data quality and trends", "forecast", "Where the last 30 days suggest tasks, late follow-ups and payouts are heading."),
    report("data_quality", "Data quality", "Data quality and trends", "data-quality", "Duplicate, old or incomplete records that need fixing."),
    report("data_quality_history", "Data quality over time", "Data quality and trends", "data-quality-history", "The daily data quality check, day by day."),
    report("automation_performance", "Automations", "Data quality and trends", "automation-performance", "How often each automation ran and how often it failed.", { feature: "automationEnabled" }),
    report("split_test_performance", "Automation split tests", "Data quality and trends", "split-test-performance", "How each version in an automation split test performed.", { feature: "automationEnabled" }),
];

export function inbuiltReportOption(key: string) {
    return INBUILT_REPORT_OPTIONS.find((option) => option.value === key) ?? null;
}

// Whether this person's role lets them open the report (the server decides for real). Email reports
// keep their own rule: all-records roles, and admins only for credits and suppressions.
export function canOpenInbuiltReport(viewer: any, key: string): boolean {
    if (!isEmailReportKey(key)) return canSeeReport(viewer, key);
    if (!viewer) return false;
    const permissions = viewer.role && typeof viewer.role === "object" ? viewer.role.permissions : null;
    if (viewer.isPlatformAdmin || viewer.isTenantAdmin || isTenantAdminPermissions(permissions)) return true;
    if (permissions?.isPartnerRole || !canUseModule(viewer, "reports", "read")) return false;
    return EMAIL_REPORT_DATASETS[key].access === "WORKSPACE" && permissions?.recordAccess !== "OWN" && permissions?.recordAccess !== "TEAM";
}

// The same module and feature checks as the useModuleEnabled and useFeature hooks, for a list of
// reports at once.
function isReportOn(viewer: any, option: Pick<InbuiltReportOption, "module" | "feature">): boolean {
    if (option.module) {
        if (viewer.moduleAvailability?.[option.module]) return false;
        const status = viewer.moduleEntitlements?.[option.module];
        if (!viewer.isPlatformAdmin && (status === "DISABLED" || status === "SUSPENDED")) return false;
    }
    if (option.feature && !viewer.isPlatformAdmin) {
        const defaults = { opportunityEnabled: true, automationEnabled: true, formBuilderEnabled: true, payoutsEnabled: true };
        return !!(effectiveTenantFeatures({ ...defaults, ...viewer.features }, viewer.moduleEntitlements ?? {}) as Record<string, unknown>)[option.feature];
    }
    return true;
}

/** "open", "off" (its module is switched off), "denied" (this role can't see it) or "unknown". */
export function reportStatus(viewer: any, key: string): "open" | "off" | "denied" | "unknown" {
    const option = inbuiltReportOption(key);
    if (!option) return "unknown";
    if (!canOpenInbuiltReport(viewer, key)) return "denied";
    if (!isReportOn(viewer, option)) return "off";
    if (option.module === "VOICE_BOT" && voiceBotAccess(viewer) === "none") return "denied";
    return "open";
}

/** The inbuilt reports this person can open. */
export function openInbuiltReports(viewer: any): InbuiltReportOption[] {
    return INBUILT_REPORT_OPTIONS.filter((option) => reportStatus(viewer, option.value) === "open");
}
