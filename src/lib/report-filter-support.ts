import { CALL_REPORT_KEYS, callReportDefinition, type CallFilterName } from "@/lib/call-report-keys";
import { MORE_REPORT_KEYS, MORE_REPORTS } from "@/lib/more-report-keys";
import { EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";
import { WHATSAPP_REPORT_KEYS, WHATSAPP_REPORTS, type WhatsAppFilterName } from "@/lib/whatsapp/reports";

/** The date ranges the filter bar offers. */
export const REPORT_RANGE_KEYS = ["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "THIS_MONTH", "LAST_MONTH", "THIS_YEAR", "ALL_TIME", "CUSTOM"] as const;
export type ReportRangeKey = (typeof REPORT_RANGE_KEYS)[number];

/** `more`: the filters only the call and disposition reports have. `madeByDefault`: looks at calls
 *  made or at calls received, never at both. */
export type ReportFilterSupport = { dates: boolean; owner: boolean; more?: CallFilterName[]; madeByDefault?: boolean; /** The WhatsApp reports' own filters (our number, account, template, source). */ whatsapp?: WhatsAppFilterName[] };

// Which reports take which filters. Anomaly detection and the forecast use fixed recent windows,
// so they take owner/team only; automation, form and split-test reports aren't owned by anyone.
export const REPORT_FILTER_SUPPORT: Record<string, ReportFilterSupport> = {
    funnel_conversion_by_stage: { dates: true, owner: true },
    funnel_conversion_by_source_campaign: { dates: true, owner: true },
    rep_performance: { dates: true, owner: true },
    sla_response_breaches: { dates: true, owner: true },
    lead_source_roi: { dates: true, owner: true },
    reassignment_impact: { dates: true, owner: true },
    activity_call_volume_trends: { dates: true, owner: true },
    case_analytics: { dates: true, owner: true },
    telephony_call_performance: { dates: true, owner: true },
    voice_bot_performance: { dates: true, owner: false },
    next_best_action_performance: { dates: true, owner: true },
    funnel_explorer: { dates: true, owner: true },
    cohort_funnel_progression: { dates: true, owner: true },
    executive_scorecard: { dates: true, owner: true },
    data_quality: { dates: true, owner: true },
    task_sla_performance: { dates: true, owner: true },
    anomaly_detection: { dates: false, owner: true },
    forecast: { dates: false, owner: true },
    automation_performance: { dates: true, owner: false },
    form_drop_off: { dates: true, owner: false },
    split_test_performance: { dates: true, owner: false },
    // Leads being missed shows how things stand now, so it takes no dates.
    ...Object.fromEntries(CALL_REPORT_KEYS.map((key) => { const { dates, filters } = callReportDefinition(key); return [key, { dates, owner: true, more: [...filters], ...(key === "calls_by_hour" ? { madeByDefault: true } : {}) }]; })),
    ...Object.fromEntries(MORE_REPORT_KEYS.map((key) => [key, { dates: MORE_REPORTS[key].dates, owner: MORE_REPORTS[key].owner }])),
    ...Object.fromEntries(EMAIL_REPORT_KEYS.map((key) => [key, { dates: true, owner: false }])), // Communications P2 WP-M
    ...Object.fromEntries(WHATSAPP_REPORT_KEYS.map((key) => [key, { dates: WHATSAPP_REPORTS[key].dates, owner: true, whatsapp: [...WHATSAPP_REPORTS[key].filters] }])),
};

// What a scheduled report covers (owner decision, 23 Dec 2026): it follows how often it is sent.
export const SCHEDULE_COVERS: Record<string, string> = {
    DAILY: "Covers the day before it is sent.",
    WEEKLY: "Covers the 7 days before it is sent.",
    MONTHLY: "Covers the whole month before.",
};
export const scheduleFollowsDates = (reportKey: string) => REPORT_FILTER_SUPPORT[reportKey]?.dates === true;
