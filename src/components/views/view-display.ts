import { humanizeEnum } from "@/lib/display/status";
import { formatWorkspaceDate } from "@/lib/date-format";
import { daysWords, isDaysOperator, type FilterCondition, type FilterConfig, type FilterField, type FilterOperator } from "@/types/filters";
import type { SmartViewModule } from "@/types/smart-views";

// Plain words for a view's filters and cells (UI review 23 Dec 2026, P9).

const OPERATOR_WORDS: Record<FilterOperator, string> = {
    equals: "is",
    not_equals: "is not",
    contains: "contains",
    not_contains: "doesn't contain",
    starts_with: "starts with",
    ends_with: "ends with",
    greater_than: "is more than",
    less_than: "is less than",
    greater_than_or_equal: "is at least",
    less_than_or_equal: "is at most",
    in: "is any of",
    not_in: "is none of",
    is_empty: "is empty",
    is_not_empty: "isn't empty",
    before: "is before",
    after: "is after",
    between: "is between",
    in_last_days: "is in the last",
    not_in_last_days: "isn't in the last",
    includes: "includes",
    includes_all: "includes all of",
    includes_any: "includes any of",
};

const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function valueList(value: unknown): unknown[] {
    if (value === null || value === undefined || value === "") return [];
    if (Array.isArray(value)) return value.filter((item) => item !== null && item !== undefined && item !== "");
    if (typeof value === "object") return Object.values(value as object).filter((item) => item !== null && item !== undefined && item !== "");
    return [value];
}

function valueWords(condition: FilterCondition, field: FilterField | undefined): string {
    const values = valueList(condition.value);
    if (!values.length) return "…";
    if (isDaysOperator(condition.operator)) return daysWords(values[0]);
    if (field?.type === "record") return values.length === 1 ? "one chosen record" : `any of ${values.length} chosen records`;
    const words = values.map((value) => {
        const text = String(value);
        const option = field?.options?.find((item) => item.value === text);
        if (option) return option.label;
        if (field?.type === "date") return formatWorkspaceDate(text) || text;
        if (typeof value === "boolean" || text === "true" || text === "false") return text === "true" ? "Yes" : "No";
        // An id whose name isn't loaded: never show the id itself.
        if (RECORD_ID.test(text)) return "a chosen record";
        return field?.type === "select" ? humanizeEnum(text) : text;
    });
    if (condition.operator === "between") return words.join(" and ");
    if (words.length > 3) return `${words.slice(0, 3).join(", ")} and ${words.length - 3} more`;
    return words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words.at(-1)}` : words[0];
}

/** "Status is New or Contacted": one phrase per filter. */
export function filterPhrases(filters: FilterConfig | null | undefined, fields: FilterField[]): string[] {
    return (filters?.conditions ?? []).filter((condition) => condition.field).map((condition) => {
        const field = fields.find((item) => item.key === condition.field);
        const label = field?.label ?? humanizeEnum(condition.field.replace(/^customFields\./, ""));
        const operator = OPERATOR_WORDS[condition.operator] ?? humanizeEnum(condition.operator).toLowerCase();
        if (condition.operator === "is_empty" || condition.operator === "is_not_empty") return `${label} ${operator}`;
        // Several values read "is any of …", never "is A or B" for "equals".
        const words = valueWords(condition, field);
        return `${label} ${operator} ${words}`;
    });
}

/** The whole filter in one line, e.g. "Leads where Status is New and Source is Website". */
export function filterSummary(noun: string, filters: FilterConfig | null | undefined, fields: FilterField[]): string {
    const phrases = filterPhrases(filters, fields);
    if (!phrases.length) return `All ${noun.toLowerCase()}`;
    return `${noun} where ${phrases.join(filters?.logic === "OR" ? " or " : " and ")}`;
}

export type ViewCellKind = "leadStatus" | "taskStatus" | "priority" | "sla" | "scoreBand" | "neutralPill" | "namePill" | "words" | "plain";

/** How a stored value is shown: as a pill, in words instead of the stored code, or as it is. */
export function viewCellKind(module: SmartViewModule, key: string): ViewCellKind {
    if (key === "status") return module === "LEADS" ? "leadStatus" : module === "TASKS" ? "taskStatus" : "neutralPill";
    // Names the workspace chose itself, shown as they are.
    if (key === "stageName" || (module === "CASES" && (key === "statusId" || key === "priorityId"))) return "namePill";
    if (key === "priority") return "priority";
    if (key === "slaStatus") return "sla";
    if (key === "predictiveScoreBand") return "scoreBand";
    if (["source", "outcome", "caseState", "stageState", "nextTaskState", "due", "module", "partnerLoginRole", "ownerSegment", "teamSegment", "activitySegment"].includes(key)) return "words";
    return "plain";
}

/** The column shown as the pill on a phone card, if the view has one. */
export function cardPillColumn(module: SmartViewModule, columns: string[]): string | null {
    return columns.slice(1).find((key) => !["words", "plain"].includes(viewCellKind(module, key))) ?? null;
}
