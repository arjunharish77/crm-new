import { plainLabel, type ReportValueType } from "@/lib/report-format";

// The names people read for the report builder's records and fields (UI review 23 Dec 2026, R21).
// The keys are the query engine's own (reporting-query.ts) and never appear on screen.

/** A field the workspace made itself. A report keeps it by its id, so the screens learn its name and kind from GET /reports/query (loadReportCatalog). */
export type OwnReportField = { id: string; label: string; type: ReportValueType; /** Its choices, for a pick list. */ options: string[] };
const ownFields = new Map<string, OwnReportField>();
export const rememberOwnFields = (fields: OwnReportField[]) => { for (const field of fields) ownFields.set(field.id, field); };
/** The names of programmes, stages, intakes … to choose from in a filter, by field; they come with the same answer. */
const applicationNames = new Map<string, string[]>();
export const rememberApplicationNames = (names: Record<string, string[]>) => { for (const [field, list] of Object.entries(names)) applicationNames.set(field, list); };
export const applicationNamesOf = (field: string) => applicationNames.get(field);
export const ownReportField = (field: string) => ownFields.get(field);

export const OBJECT_LABELS: Record<string, string> = {
    lead: "Lead", leadOwner: "Lead owner", opportunity: "Opportunity", opportunityOwner: "Opportunity owner", stage: "Stage",
    activity: "Activity", activityType: "Activity type", activityCreator: "Logged by", assignmentLog: "Assignment", assignedTo: "Assigned to",
    task: "Task", taskOwner: "Task owner", telephonyCall: "Call", telephonyAgent: "Person on the call",
    case: "Case", caseType: "Case type", caseStatus: "Case status", casePriority: "Case priority", caseOwner: "Case owner",
    commissionLedger: "Commission entry", partner: "Partner", payout: "Payout", communication: "Message", journeyEnrollment: "Journey", recordScore: "Score", target: "Result of a target",
    application: "Application", applicationOwner: "Application owner", customField: "Application field",
};

const FIELD_LABELS: Record<string, string> = {
    leadName: "Lead's name", ownerId: "Owner", amount: "Deal value", stageId: "Stage", typeId: "Type", opportunityTypeId: "Opportunity type", slaStatus: "Deadline status", slaTarget: "Deadline", createdBy: "Created by",
    createdAt: "Created on", updatedAt: "Last changed", assignedAt: "Assigned on", dueAt: "Due", completedAt: "Completed on", expectedCloseDate: "Expected close", isWon: "Is a won stage", isClosed: "Is a closed stage", isClosedStatus: "Is a closed status", isActive: "Is active",
    applicationNumber: "Number", applicantName: "Applicant", opportunityTitle: "Opportunity", universityName: "University", programName: "Programme", courseName: "Course", intakeName: "Intake", stageName: "Stage", stageState: "Open, won or closed",
    stageChangedAt: "In this stage since", stageDays: "Days in this stage", eligibility: "Eligibility", cameIn: "How it came in", submittedAt: "Sent in on", ageDays: "Days since created", changedDays: "Days since last changed",
    order: "Position", defaultSLA: "Default deadline", defaultOutcome: "Default outcome", startedAt: "Started", endedAt: "Ended", duration: "Length in seconds", ringSeconds: "Ring time in seconds", fromNumber: "From number", toNumber: "To number",
    firstResponseDueAt: "First response due", resolutionDueAt: "Resolution due", resolvedAt: "Resolved on", closedAt: "Closed on", entryType: "Kind of entry", baseAmount: "Amount it is based on", commissionAmount: "Commission",
    triggerEvent: "Earned when", totalCommissionAmount: "Total commission", approvedAt: "Approved on", paidAt: "Paid on", sentAt: "Sent on", enrolledAt: "Added on", exitedAt: "Left on", exitReason: "Reason for leaving",
    fitScore: "Fit score", conversionProbability: "Chance to convert", winProbability: "Chance to win", stallRisk: "Risk of stalling", scoreBand: "Score band", calculatedAt: "Scored on", entityType: "Record type", recipient: "Sent to", category: "Kind", level: "Level",
    who: "Person or team", kind: "Person or team result", period: "Week or month", periodType: "Weekly or monthly", startDate: "Starts on", value: "Result", goal: "Number to reach", sharePercent: "Share reached, %", isReached: "Is reached", isFinal: "Is final",
};

export function formatFieldLabel(field: string) {
    return ownFields.get(field)?.label ?? FIELD_LABELS[field] ?? plainLabel(field);
}

/** "Lead owner: Name", the way a column or measure is written in a sentence. */
export function fieldRefLabel(ref: { object: string; field: string } | null | undefined): string {
    if (!ref) return "";
    if (ref.object === "customField") return ownFields.get(ref.field)?.label ?? OBJECT_LABELS.customField;
    const field = formatFieldLabel(ref.field);
    const object = OBJECT_LABELS[ref.object] ?? plainLabel(ref.object);
    return /^name$/i.test(field) ? object : `${object}: ${field.charAt(0).toLowerCase()}${field.slice(1)}`;
}
