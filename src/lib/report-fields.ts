import { plainLabel } from "@/lib/report-format";

// The names people read for the report builder's records and fields (UI review 23 Dec 2026, R21).
// The keys are the query engine's own (reporting-query.ts) and never appear on screen.

export const OBJECT_LABELS: Record<string, string> = {
    lead: "Lead", leadOwner: "Lead owner", opportunity: "Opportunity", opportunityOwner: "Opportunity owner", stage: "Stage",
    activity: "Activity", activityType: "Activity type", activityCreator: "Logged by", assignmentLog: "Assignment", assignedTo: "Assigned to",
    task: "Task", taskOwner: "Task owner", telephonyCall: "Call", telephonyAgent: "Person on the call",
    case: "Case", caseType: "Case type", caseStatus: "Case status", casePriority: "Case priority", caseOwner: "Case owner",
    commissionLedger: "Commission entry", partner: "Partner", payout: "Payout", communication: "Message", journeyEnrollment: "Journey", recordScore: "Score", target: "Result of a target",
};

const FIELD_LABELS: Record<string, string> = {
    leadName: "Lead's name", ownerId: "Owner", amount: "Deal value", stageId: "Stage", typeId: "Type", opportunityTypeId: "Opportunity type", slaStatus: "Deadline status", slaTarget: "Deadline", createdBy: "Created by",
    createdAt: "Created on", updatedAt: "Last changed", assignedAt: "Assigned on", dueAt: "Due", completedAt: "Completed on", expectedCloseDate: "Expected close", isWon: "Is a won stage", isClosed: "Is a closed stage", isClosedStatus: "Is a closed status", isActive: "Is active",
    order: "Position", defaultSLA: "Default deadline", defaultOutcome: "Default outcome", startedAt: "Started", endedAt: "Ended", duration: "Length in seconds", ringSeconds: "Ring time in seconds", fromNumber: "From number", toNumber: "To number",
    firstResponseDueAt: "First response due", resolutionDueAt: "Resolution due", resolvedAt: "Resolved on", closedAt: "Closed on", entryType: "Kind of entry", baseAmount: "Amount it is based on", commissionAmount: "Commission",
    triggerEvent: "Earned when", totalCommissionAmount: "Total commission", approvedAt: "Approved on", paidAt: "Paid on", sentAt: "Sent on", enrolledAt: "Added on", exitedAt: "Left on", exitReason: "Reason for leaving",
    fitScore: "Fit score", conversionProbability: "Chance to convert", winProbability: "Chance to win", stallRisk: "Risk of stalling", scoreBand: "Score band", calculatedAt: "Scored on", entityType: "Record type", recipient: "Sent to", category: "Kind", level: "Level",
    who: "Person or team", kind: "Person or team result", period: "Week or month", periodType: "Weekly or monthly", startDate: "Starts on", value: "Result", goal: "Number to reach", sharePercent: "Share reached, %", isReached: "Is reached", isFinal: "Is final",
};

export function formatFieldLabel(field: string) {
    return FIELD_LABELS[field] ?? plainLabel(field);
}

/** "Lead owner: Name", the way a column or measure is written in a sentence. */
export function fieldRefLabel(ref: { object: string; field: string } | null | undefined): string {
    if (!ref) return "";
    const field = formatFieldLabel(ref.field);
    const object = OBJECT_LABELS[ref.object] ?? plainLabel(ref.object);
    return /^name$/i.test(field) ? object : `${object}: ${field.charAt(0).toLowerCase()}${field.slice(1)}`;
}
