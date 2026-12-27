import { inbuiltReportOption } from "@/lib/report-catalog";
import type { ExportFilterPart } from "@/lib/security-activity";
import { daysWords, isDaysOperator } from "@/types/filters";

// The filters saved with an export, in plain words, for Settings › Security & compliance › Export
// activity. Used on the server (it needs the list of reports, which the screen doesn't have to load).

const OPERATOR_WORDS: Record<string, [text: string, date: string]> = {
    equals: ["is", "is"],
    not_equals: ["is not", "is not"],
    in: ["is one of", "is one of"],
    not_in: ["is none of", "is none of"],
    contains: ["contains", "contains"],
    not_contains: ["doesn't contain", "doesn't contain"],
    starts_with: ["starts with", "starts with"],
    greater_than: ["is more than", "is after"],
    less_than: ["is less than", "is before"],
    gte: ["is at least", "is on or after"],
    lte: ["is at most", "is on or before"],
    in_last_days: ["is in the last", "is in the last"],
    not_in_last_days: ["isn't in the last", "isn't in the last"],
    is_empty: ["is empty", "is empty"],
    is_not_empty: ["is filled in", "is filled in"],
};
const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^c[a-z0-9]{20,}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_FILTER_PARTS = 6;

const asObject = (value: unknown): Record<string, unknown> => {
    if (typeof value === "string" && value.trim().startsWith("{")) { try { return asObject(JSON.parse(value)); } catch { return {}; } }
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
};
const shorten = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** "ownerId" → "Owner", "created_at" → "Created at". */
export function fieldWords(field: string): string {
    const words = field.replace(/Id$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_.\-]+/g, " ").trim().toLowerCase();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : "A field";
}

function valueWords(value: unknown): { text: string; date?: string } {
    if (value === null || value === undefined || value === "") return { text: "" };
    if (Array.isArray(value)) {
        const shown = value.filter((item) => item !== null && item !== undefined && !ID_LIKE.test(String(item))).map((item) => shorten(String(item), 24));
        if (!shown.length) return { text: `${value.length} chosen ${value.length === 1 ? "value" : "values"}` };
        return { text: shown.length > 3 ? `${shown.slice(0, 3).join(", ")} and ${shown.length - 3} more` : shown.join(", ") };
    }
    if (typeof value === "boolean") return { text: value ? "yes" : "no" };
    if (typeof value === "object") return { text: "a chosen value" };
    const text = String(value);
    if (ID_LIKE.test(text)) return { text: "a chosen value" };
    if (ISO_DATE.test(text) && Number.isFinite(Date.parse(text))) return { text: "", date: text };
    return { text: shorten(text) };
}

function filterGroupsOf(filters: Record<string, unknown>): Array<{ logic: "AND" | "OR"; conditions: Array<{ field?: unknown; operator?: unknown; value?: unknown }> }> {
    let source: unknown = filters;
    if (typeof filters.urlFilters === "string") { try { const parsed = JSON.parse(filters.urlFilters); if (Array.isArray(parsed)) source = parsed; } catch { /* the filters as saved */ } }
    const groups: unknown[] = Array.isArray(source) ? source : Array.isArray((source as Record<string, unknown>).conditions) ? [source] : [];
    return groups.map((group) => asObject(group)).map((group) => ({
        logic: group.logic === "OR" ? ("OR" as const) : ("AND" as const),
        conditions: Array.isArray(group.conditions) ? (group.conditions as Array<{ field?: unknown; operator?: unknown; value?: unknown }>) : [],
    })).filter((group) => group.conditions.length > 0);
}

/**
 * The filters saved with an export, in plain words, for the Export activity list. Facts about the
 * export only: ids are never shown, chosen records are counted, and the value of a field the viewer
 * may not see (`isHidden`) is left out.
 */
export function describeExportFilters(moduleName: string, rawFilters: unknown, options: { isHidden?: (field: string) => boolean; reportName?: string | null } = {}): ExportFilterPart[] {
    const filters = asObject(rawFilters);
    const isHidden = options.isHidden ?? (() => false);
    const parts: ExportFilterPart[] = [];
    if (moduleName === "REPORTS" && filters.reportKind === "INBUILT") {
        parts.push({ text: `Report: ${inbuiltReportOption(String(filters.reportKey ?? ""))?.label ?? "A report"}` });
        const period = asObject(filters.reportFilters);
        if (typeof period.from === "string" && ISO_DATE.test(period.from)) parts.push({ text: "From", date: period.from });
        if (typeof period.to === "string" && ISO_DATE.test(period.to)) parts.push({ text: "To", date: period.to });
    } else if (moduleName === "REPORTS" && filters.reportKind === "CUSTOM") {
        parts.push({ text: `Saved report: ${options.reportName || "one that has been deleted"}` });
    } else if (moduleName === "REPORTS" && filters.reportKind === "TABLE") {
        // A list exported as a table carries the list's own address parameters.
        for (const [key, raw] of Object.entries(asObject(filters.params))) {
            if (key === "q" || key === "search") { parts.push({ text: `Search: “${shorten(String(raw))}”` }); continue; }
            const value = valueWords(raw);
            parts.push(value.date ? { text: `${fieldWords(key)} is`, date: value.date } : { text: `${fieldWords(key)} is ${value.text || "empty"}` });
        }
    }
    const selected = Array.isArray(filters.selectedIds) ? filters.selectedIds.length : 0;
    if (selected) parts.push({ text: `${selected.toLocaleString("en-IN")} chosen ${selected === 1 ? "record" : "records"}` });
    if (typeof filters.q === "string" && filters.q.trim()) {
        parts.push({ text: ["name", "email", "phone"].some(isHidden) ? "A search" : `Search: “${shorten(filters.q.trim())}”` });
    }
    for (const group of filterGroupsOf(filters)) {
        const texts: ExportFilterPart[] = [];
        for (const condition of group.conditions) {
            const field = typeof condition.field === "string" ? condition.field : "";
            if (!field) continue;
            const operator = typeof condition.operator === "string" && condition.operator ? condition.operator : "equals";
            const value = isHidden(field) ? { text: "a hidden value" } : isDaysOperator(operator) ? { text: daysWords(condition.value) } as ReturnType<typeof valueWords> : valueWords(condition.value);
            const [plain, dated] = OPERATOR_WORDS[operator] ?? [operator.replace(/_/g, " "), operator.replace(/_/g, " ")];
            texts.push(value.date ? { text: `${fieldWords(field)} ${dated}`, date: value.date } : { text: `${fieldWords(field)} ${plain}${value.text ? ` ${value.text}` : ""}` });
        }
        // "Match any" stays one line, so it doesn't read as several conditions that must all hold.
        if (group.logic === "OR" && texts.length > 1) parts.push({ text: `Any of: ${texts.map((part) => (part.date ? `${part.text} ${part.date.slice(0, 10)}` : part.text)).join("; ")}` });
        else parts.push(...texts);
    }
    if (filters.flagged === true) parts.push({ text: "Unusual entries only" });
    if (filters.legalHold === true) parts.push({ text: "On legal hold only" });
    if (parts.length <= MAX_FILTER_PARTS) return parts;
    return [...parts.slice(0, MAX_FILTER_PARTS), { text: `and ${parts.length - MAX_FILTER_PARTS} more` }];
}
