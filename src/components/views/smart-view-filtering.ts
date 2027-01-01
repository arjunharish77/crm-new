import { daysInFilter, KNOWN_OPERATORS, lastDaysRange, resolveRelativeDateRange } from "@/lib/query-filters";
import { DATE_TOKENS } from "@/components/views/smart-view-server-query";
import { getDisplaySettingsSnapshot } from "@/lib/date-format";
import { looseSource } from "@/lib/source-match";
import { FilterCondition, FilterConfig } from "@/types/filters";

export function applySmartViewFilters<T extends Record<string, any>>(records: T[], filters: FilterConfig): T[] {
    if (!filters.conditions.length) return records;
    const dates = filters.conditions.map(relativeDates);

    return records.filter((record) => {
        const results = filters.conditions.map((condition, index) => conditionMatches(record, condition, dates[index]));
        return filters.logic === "OR" ? results.some(Boolean) : results.every(Boolean);
    });
}

/**
 * The first condition that can't be told here: a field that is gone (this module doesn't offer it and no record has it), or
 * an unknown operator. Left in, it would show every record or none, without a word. `offered`: the keys of the module's fields.
 */
export function unusableCondition(records: Record<string, any>[], filters: FilterConfig, offered: ReadonlySet<string>): FilterCondition | null {
    return filters.conditions.find(({ field, operator, value }) =>
        !KNOWN_OPERATORS.has(operator)
        || ((operator === "in_last_days" || operator === "not_in_last_days") && daysInFilter(value) === null)
        || (!offered.has(field) && !records.some((record) => readValue(record, field) !== undefined))) ?? null;
}

// "Today", "This week" and so on, by the same rule as a list filtered on the server: the workspace's days.
function relativeDates({ operator, value }: FilterCondition) {
    const token = operator === "equals" && typeof value === "string" ? DATE_TOKENS[value] : undefined;
    const range = token ? resolveRelativeDateRange(token, getDisplaySettingsSnapshot().timezone) : null;
    return range && { start: Date.parse(range.start), end: Date.parse(range.end) };
}

function conditionMatches(record: Record<string, any>, condition: FilterCondition, dates: { start: number; end: number } | null) {
    const [actual, expected] = looseSource(condition.field, readValue(record, condition.field), condition.value);

    if (condition.operator === "is_empty") return actual === null || actual === undefined || actual === "";
    if (condition.operator === "is_not_empty") return actual !== null && actual !== undefined && actual !== "";

    if (condition.operator === "in_last_days" || condition.operator === "not_in_last_days") {
        const days = daysInFilter(expected);
        if (days === null) return true;
        const { start, end } = lastDaysRange(days, getDisplaySettingsSnapshot().timezone);
        const time = actual ? new Date(String(actual)).getTime() : Number.NaN;
        if (condition.operator === "not_in_last_days") return Number.isNaN(time) || time < Date.parse(start);
        return time >= Date.parse(start) && time < Date.parse(end);
    }

    const actualString = String(actual ?? "").toLowerCase();
    const expectedString = String(expected ?? "").toLowerCase();
    const actualNumber = Number(actual);
    const expectedNumber = Number(expected);

    if (dates) {
        const time = actual ? new Date(String(actual)).getTime() : Number.NaN;
        return time >= dates.start && time < dates.end;
    }
    if (condition.operator === "equals") {
        if (typeof actual === "boolean") return actual === expected || String(actual) === String(expected);
        return actualString === expectedString;
    }
    if (condition.operator === "not_equals") return actualString !== expectedString;
    if (condition.operator === "contains") return actualString.includes(expectedString);
    if (condition.operator === "not_contains") return !actualString.includes(expectedString);
    if (condition.operator === "starts_with") return actualString.startsWith(expectedString);
    if (condition.operator === "ends_with") return actualString.endsWith(expectedString);
    if (condition.operator === "greater_than") return actualNumber > expectedNumber;
    if (condition.operator === "less_than") return actualNumber < expectedNumber;
    if (condition.operator === "greater_than_or_equal") return actualNumber >= expectedNumber;
    if (condition.operator === "less_than_or_equal") return actualNumber <= expectedNumber;
    if (condition.operator === "in") return Array.isArray(expected) ? expected.map(String).includes(String(actual)) : false;
    if (condition.operator === "not_in") return Array.isArray(expected) ? !expected.map(String).includes(String(actual)) : true;
    if (condition.operator === "before") return compareDate(actual, expected) < 0;
    if (condition.operator === "after") return compareDate(actual, expected) > 0;
    if (condition.operator === "between" && Array.isArray(expected)) {
        const actualTime = actual ? new Date(String(actual)).getTime() : Number.NaN;
        const [start, end] = expected.map((value) => new Date(String(value)).getTime());
        return !Number.isNaN(actualTime) && actualTime >= start && actualTime <= end;
    }
    return true;
}

function compareDate(actual: unknown, expected: unknown) {
    const actualTime = actual ? new Date(String(actual)).getTime() : Number.NaN;
    const expectedTime = expected ? new Date(String(expected)).getTime() : Number.NaN;
    if (Number.isNaN(actualTime) || Number.isNaN(expectedTime)) return 0;
    return actualTime - expectedTime;
}

function readValue(record: Record<string, any>, path: string) {
    if (path in record) return record[path];
    return path.split(".").reduce((value, key) => value?.[key], record);
}
