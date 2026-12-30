import { applicationNamesOf, ownReportField } from "@/lib/report-fields";
import { humanizeEnum, statusLabel, type StatusKind } from "@/lib/display/status";
import type { ReportValueType } from "@/lib/report-format";

// What a report filter can be compared with (UI review 23 Dec 2026, R21): a pick list where the
// workspace has a list, a date or number box where it doesn't. The query engine compares the stored
// value exactly, so a name field offers names and an id field offers ids.

export type ValueOption = { value: string; label: string };
export type ReportLists = {
    users?: Array<{ id: string; name?: string | null; email?: string | null }>;
    opportunityTypes?: Array<{ id: string; name: string; stages?: Array<{ id: string; name: string }> | null }>;
    activityTypes?: Array<{ id: string; name: string }>;
    sources?: string[];
    leadStatuses?: ValueOption[];
    caseTypes?: Array<{ name: string }>;
    caseStatuses?: Array<{ name: string }>;
    casePriorities?: Array<{ name: string }>;
};

const PEOPLE = new Set(["leadOwner", "opportunityOwner", "activityCreator", "assignedTo", "taskOwner", "telephonyAgent", "caseOwner", "partner", "applicationOwner"]);
const NUMBERS = new Set(["score", "order", "duration", "ringSeconds", "defaultSLA", "fitScore", "engagementScore", "conversionProbability", "winProbability", "stallRisk", "confidence", "value", "goal", "sharePercent", "stageDays", "ageDays", "changedDays"]);
const MONEY = new Set(["amount", "baseAmount", "commissionAmount", "totalCommissionAmount"]);
const CODES = new Set(["status", "priority", "slaStatus", "direction", "channel", "category", "scoreBand", "entryType", "triggerEvent", "provider", "entityType", "outcome", "exitReason", "level", "stageState", "eligibility", "cameIn"]);

export function reportFieldType(field: string): ReportValueType {
    const own = ownReportField(field);
    if (own) return own.type;
    if (/At$|Date$/.test(field) || field === "slaTarget") return "date";
    if (/^is[A-Z]/.test(field)) return "yesno";
    if (MONEY.has(field)) return "money";
    if (field === "duration" || field === "ringSeconds") return "seconds";
    if (NUMBERS.has(field)) return "decimal";
    if (CODES.has(field)) return "code";
    return "text";
}

const names = (rows: Array<{ name?: string | null }> | undefined): ValueOption[] =>
    [...new Set((rows ?? []).map((row) => row.name?.trim()).filter((name): name is string => !!name))].map((name) => ({ value: name, label: name }));
const codes = (kind: StatusKind, values: string[]): ValueOption[] => values.map((value) => ({ value, label: statusLabel(kind, value) }));

export function reportValueOptions(object: string, field: string, lists: ReportLists): ValueOption[] {
    const users = lists.users ?? [];
    if (object === "application" && applicationNamesOf(field)?.length) return applicationNamesOf(field)!.map((name) => ({ value: name, label: name }));
    if (object === "customField" && ownReportField(field)?.options.length) return ownReportField(field)!.options.map((option) => ({ value: option, label: option }));
    if (field === "ownerId" || field === "createdBy") return users.map((user) => ({ value: user.id, label: user.name || user.email || "Unnamed" }));
    if (PEOPLE.has(object)) {
        if (field === "name") return names(users);
        if (field === "email") return names(users.map((user) => ({ name: user.email })));
        return [];
    }
    if (reportFieldType(field) === "yesno") return [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];
    const types = lists.opportunityTypes ?? [];
    if (field === "stageId") return types.flatMap((type) => (type.stages ?? []).map((stage) => ({ value: stage.id, label: types.length > 1 ? `${type.name}: ${stage.name}` : stage.name })));
    if (field === "opportunityTypeId") return types.map((type) => ({ value: type.id, label: type.name }));
    if (field === "typeId" && object === "activity") return (lists.activityTypes ?? []).map((type) => ({ value: type.id, label: type.name }));
    switch (`${object}.${field}`) {
        case "application.stageState": return [{ value: "OPEN", label: "Open" }, { value: "WON", label: "Won" }, { value: "CLOSED", label: "Closed" }];
        case "application.eligibility": return ["MET", "NOT_MET", "NEEDS_INFO", "MANUAL_REVIEW", "NOT_CONFIGURED"].map((value) => ({ value, label: humanizeEnum(value) }));
        case "application.cameIn": return ["PORTAL", "PARTNER", "IMPORTED_FILE", "ADDED_BY_STAFF"].map((value) => ({ value, label: humanizeEnum(value) }));
        case "target.kind": return [{ value: "Person", label: "Person" }, { value: "Team", label: "Team" }];
        case "target.periodType": return [{ value: "Week", label: "Weekly" }, { value: "Month", label: "Monthly" }];
        case "target.who": return names(users);
        case "stage.name": return names(types.flatMap((type) => type.stages ?? []));
        case "activityType.name": return names(lists.activityTypes);
        case "caseType.name": return names(lists.caseTypes);
        case "caseStatus.name": return names(lists.caseStatuses);
        case "casePriority.name": return names(lists.casePriorities);
        case "caseStatus.category": return codes("lifecycle", ["OPEN", "PENDING", "RESOLVED", "CLOSED"]);
        case "lead.source": return (lists.sources ?? []).map((source) => ({ value: source, label: source }));
        case "lead.status": return lists.leadStatuses ?? [];
        case "task.status": return codes("taskStatus", ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"]);
        case "task.priority": return codes("priority", ["LOW", "MEDIUM", "HIGH", "URGENT"]);
        case "opportunity.priority": return codes("priority", ["LOW", "MEDIUM", "HIGH"]);
        case "activity.slaStatus": return codes("sla", ["PENDING", "MET", "BREACHED"]);
        case "telephonyCall.direction": return [{ value: "INBOUND", label: "Incoming" }, { value: "OUTBOUND", label: "Outgoing" }];
        case "recordScore.scoreBand": return codes("scoreBand", ["HOT", "WARM", "COLD", "RISK"]);
        default: return [];
    }
}

/** The options with the saved value kept, so a value no longer on the list still shows. */
export function withSavedValue(options: ValueOption[], value: unknown): ValueOption[] {
    const text = String(value ?? "");
    if (!text || options.some((option) => option.value === text)) return options;
    return [...options, { value: text, label: /^[0-9a-f-]{36}$/i.test(text) ? "No longer available" : text }];
}

const OPERATORS: Array<{ value: string; label: string; date?: string }> = [
    { value: "equals", label: "Is" },
    { value: "not_equals", label: "Is not" },
    { value: "contains", label: "Contains" },
    { value: "greater_than", label: "More than", date: "After" },
    { value: "less_than", label: "Less than", date: "Before" },
    { value: "gte", label: "At least", date: "On or after" },
    { value: "lte", label: "At most", date: "On or before" },
    { value: "is_empty", label: "Is empty" },
    { value: "is_not_empty", label: "Has any value" },
];
const NO_VALUE = new Set(["is_empty", "is_not_empty"]);
export const operatorNeedsValue = (operator: string) => !NO_VALUE.has(operator);

// Only the comparisons that can match this kind of field. A date is stored with its time, so "is"
// would never match one. `saved` keeps an older filter's operator on the list.
export function reportOperators(field: string, hasOptions: boolean, saved?: string): ValueOption[] {
    const type = reportFieldType(field);
    const isDate = type === "date";
    const allowed = isDate ? ["gte", "lte", "greater_than", "less_than"]
        : hasOptions ? ["equals", "not_equals"]
            : type === "text" || type === "code" ? ["contains", "equals", "not_equals"]
                : ["equals", "not_equals", "greater_than", "gte", "less_than", "lte"];
    return OPERATORS.filter((item) => allowed.includes(item.value) || NO_VALUE.has(item.value) || item.value === saved)
        .map(({ value, label, date }) => ({ value, label: isDate && date ? date : label }));
}

/** A filter for a newly chosen field: its first comparison, and no value yet. */
export function startReportFilter(object: string, field: string, lists: ReportLists) {
    return { object, field, operator: reportOperators(field, reportValueOptions(object, field, lists).length > 0)[0].value, value: "" };
}
