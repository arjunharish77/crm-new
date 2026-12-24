import { MORE_REPORT_SAMPLES } from "./more-report-samples";

// Hand-written responses for the reports that were empty in the demo workspace, and for the fields
// added on 23 Dec 2026. Shapes follow src/lib/server/inbuilt-reports.ts and comm-email-reports.ts.
const id = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const at = "2026-12-22T19:36:53.445Z";
const suggestion = (extra: Record<string, unknown>) => ({ total: 6, accepted: 3, acceptedRate: 50, ...extra });

export const EXTRA_REPORT_SAMPLES: Array<{ name: string; key: string; payload: any }> = [
    ...Object.entries(MORE_REPORT_SAMPLES).map(([key, payload]) => ({ name: key.replaceAll("_", " "), key, payload })),
    { name: "suggested actions", key: "next_best_action_performance", payload: {
        generatedAt: at, totals: { totalRecommendations: 12, totalResponded: 8, acceptedCount: 5, dismissedCount: 2, notUsefulCount: 1, snoozedCount: 0, acceptedRate: 62.5, completedCount: 4, completionRate: 80 },
        byActionType: [suggestion({ actionType: "CALL_LEAD" }), suggestion({ actionType: "SEND_WHATSAPP" })], byModule: [suggestion({ recordType: "LEAD" }), suggestion({ recordType: "OPPORTUNITY" })],
        byOwner: [suggestion({ ownerId: id(1), ownerName: "Person A" })], byRule: [suggestion({ ruleId: id(2), ruleName: "Call new leads" })], bySource: [suggestion({ source: "Google Ads" })], byStage: [suggestion({ stageId: id(3), stageName: "Applied" })], byTeam: [suggestion({ teamId: id(4), teamName: "North" })],
        suppressionBreakdown: [{ reason: "OUTSIDE_WORKING_HOURS", count: 3 }], conversionImpact: { accepted: { total: 5, convertedOrWon: 2, rate: 40 }, notAccepted: { total: 7, convertedOrWon: 1, rate: 14.3 } }, responseImpact: { responded: { total: 8, convertedOrWon: 3, rate: 37.5 }, noResponse: { total: 4, convertedOrWon: 0, rate: 0 } },
    } },
    { name: "voice bots", key: "voice_bot_performance", payload: {
        generatedAt: at, totals: { placed: 40, answered: 25, answerRate: 62.5, inbound: 2, notCalled: 5, interested: 6, callbacks: 3, transferred: 2, toListen: 1, talkMinutes: 50, conversations: 27 },
        rows: [{ botId: id(5), bot: "Admissions", callsPlaced: 30, answered: 20, answerRatePercent: 66.7, incoming: 2, notCalled: 5, averageCallSeconds: 95, interested: 5, callbacks: 2, handedOver: 2, averageQuality: 4.2, toListen: 1 }, { botId: id(6), bot: "Reminders", callsPlaced: 10, answered: 5, answerRatePercent: 50, incoming: 0, notCalled: 0, averageCallSeconds: 40, interested: 1, callbacks: 1, handedOver: 0, averageQuality: null, toListen: 0 }],
    } },
    { name: "credit by source", key: "marketing_attribution_summary", payload: { generatedAt: at, model: "FIRST_TOUCH", bySource: [{ source: "Google Ads", conversions: 5, credit: 3.5 }, { source: "Referral", conversions: 2, credit: 1.5 }] } },
    { name: "paths to conversion", key: "attribution_explorer", payload: {
        generatedAt: at, model: "LINEAR", totalConversions: 3, assistedConversions: 2, totalRevenue: 450000,
        bySource: [{ source: "Google Ads", conversions: 2, credit: 1.5, revenue: 250000 }, { source: "Referral", conversions: 1, credit: 1.5, revenue: 200000 }],
        byJourney: [{ journeyId: id(7), journeyName: "Enquiry nurture", revenue: 250000, costBasis: 10000, roi: 24 }, { journeyId: id(8), revenue: 0, costBasis: 0, roi: null }], byPartner: [{ partner: "Partner A", conversions: 1, revenue: 200000 }],
        touchPaths: [{ recordType: "OPPORTUNITY", recordId: id(9), convertedAt: at, revenue: 250000, partner: "No Partner", touches: [{ source: "Google Ads", channel: "PAID_SEARCH", campaign: null, occurredAt: "2026-12-01T05:00:00.000Z" }, { source: null, channel: "DIRECT_VISIT", campaign: null, occurredAt: "2026-12-05T05:00:00.000Z" }] }, { recordType: "LEAD", recordId: id(10), convertedAt: at, revenue: 0, partner: "Partner A", touches: [{ source: "Referral", channel: "REFERRAL_LINK", campaign: "Winter", occurredAt: "2026-12-02T05:00:00.000Z" }] }],
    } },
    { name: "message delivery", key: "sender_reputation", payload: {
        generatedAt: at, windowDays: 30, topFailureReasons: [{ channel: "EMAIL", reason: "Mailbox is full", count: 3 }],
        byChannel: [{ channel: "EMAIL", total: 100, sent: 90, failed: 5, suppressed: 5, bounced: 2, bounceRate: 2.2, complained: 1, complaintRate: 1.1, unsubscribed: 3, avgDeliveryLatencySeconds: 12 }, { channel: "WHATSAPP", total: 40, sent: 38, failed: 2, suppressed: 0, bounced: 0, bounceRate: 0, complained: 0, complaintRate: 0, unsubscribed: 0, avgDeliveryLatencySeconds: null }],
    } },
    { name: "data quality history", key: "data_quality_history", payload: { generatedAt: at, rows: [
        { id: id(11), generatedAt: "2026-12-22T01:00:00.000Z", totals: { totalLeads: 100, duplicateLeads: 4, staleLeads: 20, missingRequiredFieldLeads: 2, missingOwner: 3, missingEmail: 5, missingPhone: 1, slaBreaches: 6 } },
        { id: id(12), generatedAt: "2026-12-21T01:00:00.000Z", totals: { totalLeads: 98, duplicateLeads: 5, staleLeads: 22, missingRequiredFieldLeads: 2, missingOwner: 3, missingEmail: 5, missingPhone: 1, slaBreaches: 4 } },
    ] } },
    { name: "split tests", key: "split_test_performance", payload: { generatedAt: at, totals: { totalSplitNodes: 1, totalExecutions: 20 }, rows: [{ automationId: id(13), automationName: "Welcome", nodeId: "split_1", variant: "A", executions: 10, percentOfTotal: 0.5, completed: 7, completionRate: 0.7 }, { automationId: id(13), automationName: "Welcome", nodeId: "split_1", variant: "B", executions: 10, percentOfTotal: 0.5, completed: 9, completionRate: 0.9 }] } },
    { name: "pipeline with the new fields", key: "funnel_conversion_by_stage", payload: {
        generatedAt: at, totalOpportunities: 6, totalValue: 600, openValue: 300, wonValue: 200, lostValue: 100, opportunityTypeId: null, opportunityTypes: [{ id: id(20), name: "Admission" }],
        period: { basis: "SELECTED_DATES", from: "2026-12-01", to: "2026-12-23", note: "Open deals are those created in these dates.", ignoredFilters: [] },
        rows: [{ stage: "New", stageId: id(21), stageIds: [id(21), id(22)], order: 0, count: 3, value: 300, reached: 6, isWon: false, isClosed: false, isLost: false }, { stage: "Enrolled", stageId: id(23), stageIds: [id(23)], order: 1, count: 2, value: 200, reached: 2, isWon: true, isClosed: true, isLost: false }, { stage: "Not joining", stageId: id(24), stageIds: [id(24)], order: 2, count: 1, value: 100, reached: 1, isWon: false, isClosed: true, isLost: true }],
    } },
    { name: "activities with dispositions", key: "activity_call_volume_trends", payload: {
        generatedAt: at, grain: "day", totals: { activities: 9, calls: 4, dispositions: 3, botCalls: 1, completed: 5, overdue: 1 },
        rows: [{ periodStart: "2026-12-21", periodEnd: "2026-12-21", activities: 5, calls: 2, dispositions: 2, botCalls: 1, completed: 3, overdue: 1, byType: { Call: 2, "Site Visit": 1 } }, { periodStart: "2026-12-22", periodEnd: "2026-12-22", activities: 4, calls: 2, dispositions: 1, botCalls: 0, completed: 2, overdue: 0, byType: { Call: 2 } }],
    } },
    { name: "people with the new fields", key: "rep_performance", payload: { generatedAt: at, firstResponse: { basis: "WORKING_MINUTES", definition: "First response is the first call or message to a lead after it arrived, in working hours where the team has them." }, rows: [{ repId: id(30), repName: "Person A", leadsOwned: 10, opportunitiesOwned: 4, wonOpportunities: 2, lostOpportunities: 1, wonValue: 50000, convertedLeads: 2, conversionRate: 0.2, activitiesCreated: 12, callsCreated: 6, dispositions: 4, botCalls: 1, avgFirstResponseMinutes: 45 }, { repId: null, repName: "Unassigned", leadsOwned: 3, opportunitiesOwned: 0, wonOpportunities: 0, lostOpportunities: 0, wonValue: 0, convertedLeads: 0, conversionRate: 0, activitiesCreated: 0, callsCreated: 0, dispositions: 0, botCalls: 0, avgFirstResponseMinutes: null }] } },
    { name: "email messages", key: "email_messages", payload: { reportKey: "email_messages", groupBy: "status", notes: ["Test messages are left out."], definitions: { total: "Emails created in the period.", queued: "Waiting to be sent or being sent now (QUEUED, SENDING).", accepted: "Accepted by the provider for delivery (SENT). Acceptance is not delivery." }, rows: [
        { key: "__TOTAL__", label: "All emails in the period", total: 12, queued: 1, accepted: 10, unknownAcceptance: 0, failed: 1, blocked: 0, expired: 0, needsManualDecision: 0 }, { key: "SENT", label: "SENT", total: 10, queued: 0, accepted: 10, unknownAcceptance: 0, failed: 0, blocked: 0, expired: 0, needsManualDecision: 0 }, { key: "UNKNOWN_ACCEPTANCE", label: "UNKNOWN_ACCEPTANCE", total: 2, queued: 1, accepted: 0, unknownAcceptance: 0, failed: 1, blocked: 0, expired: 0, needsManualDecision: 0 },
    ] } },
    { name: "email delivery", key: "email_delivery", payload: { reportKey: "email_delivery", groupBy: "day", notes: ["Legacy rates are N/A."], definitions: { accepted: "Accepted by SES.", legacyDeliveryRatePct: "N/A: the legacy route has no provider delivery events." }, rows: [
        { key: "__TOTAL__", label: "All emails in the period", accepted: 10, delivered: 9, pending: 0, hardBounced: 1, softBounced: 0, complained: 0, rejected: 0, deliveryRatePct: 90, bounceRatePct: 10, complaintRatePct: 0, legacySent: 0, legacyDeliveryRatePct: "N/A" }, { key: "2026-12-21", label: "2026-12-21", accepted: 4, delivered: 4, pending: 0, hardBounced: 0, softBounced: 0, complained: 0, rejected: 0, deliveryRatePct: 100, bounceRatePct: 0, complaintRatePct: 0, legacySent: 0, legacyDeliveryRatePct: "N/A" }, { key: "2026-12-22", label: "2026-12-22", accepted: 6, delivered: 5, pending: 0, hardBounced: 1, softBounced: 0, complained: 0, rejected: 0, deliveryRatePct: 83.3, bounceRatePct: 16.7, complaintRatePct: 0, legacySent: 0, legacyDeliveryRatePct: "N/A" },
    ] } },
    { name: "email credits", key: "email_credits", payload: { reportKey: "email_credits", groupBy: null, notes: [], summary: [{ label: "Available now", value: 900 }, { label: "Set aside", value: 2 }], rows: [{ key: "__TOTAL__", label: "All days in the period", used: 10, reserved: 12, released: 0, granted: 0, expired: 0, adjusted: -2 }, { key: "2026-12-22", label: "2026-12-22", used: 6, reserved: 6, released: 0, granted: 0, expired: 0, adjusted: 0 }, { key: "2026-12-21", label: "2026-12-21", used: 4, reserved: 6, released: 0, granted: 0, expired: 0, adjusted: -2 }] } },
    { name: "email suppressions", key: "email_suppressions", payload: { reportKey: "email_suppressions", groupBy: null, notes: [], rows: [{ key: "ws:HARD_BOUNCE", group: "Workspace suppression", label: "Hard bounce", active: 3, addedInPeriod: 1, removedInPeriod: 0 }, { key: "dne", group: "Do not Email", label: "Leads marked Do not Email", active: 4, addedInPeriod: 2, removedInPeriod: 1 }] } },
];
