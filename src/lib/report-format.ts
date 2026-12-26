import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount, formatMoney, formatMoneyCompact, formatPercent } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";

// How a report value is written (UI review 23 Dec 2026, R15). Every value that reaches a report
// screen goes through formatReportValue, which never prints an id, JSON, an ISO timestamp or a
// stored code.

export type ReportValueType =
    | "text" // names and other text people typed
    | "code" // a stored value such as PENDING_APPROVAL
    | "count" | "decimal" | "signed"
    | "money"
    | "rate" // 0–1
    | "percent" // 0–100
    | "change" // 0–100, written with its sign
    | "minutes" | "seconds" | "days"
    | "date" | "datetime" | "yesno";

export const NUMERIC_TYPES: ReadonlySet<ReportValueType> = new Set(["count", "decimal", "signed", "money", "rate", "percent", "change", "minutes", "seconds", "days"]);

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SNAKE_CODE = /^[A-Z][A-Z]+(?:_[A-Z]+)+$/;
const CAMEL_KEY = /^[a-z]+(?:[A-Z][a-z0-9]*)+$/;
const EMPTY = "—";

/** "wonConversionRate" or "WON_VALUE" → "Won conversion rate" / "Won value". */
export function plainLabel(key: string): string {
    const words = key.replace(/Ids?$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_.-]+/g, " ").trim().toLowerCase();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Value";
}

/** "2026-12-23" → "23/12/2026", without moving it into another time zone. */
export function formatReportDay(day: string): string {
    const [year, month, date] = day.slice(0, 10).split("-");
    return `${date}/${month}/${year}`;
}

function formatDuration(totalMinutes: number): string {
    if (totalMinutes < 0) return `-${formatDuration(-totalMinutes)}`;
    if (totalMinutes < 1) return `${Math.round(totalMinutes * 60)} sec`;
    const minutes = Math.round(totalMinutes);
    if (minutes < 60) return `${minutes} min`;
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const rest = minutes % 60;
    if (days) return hours ? `${days} d ${hours} h` : `${days} d`;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function safeText(value: unknown): string {
    if (value === null || value === undefined || value === "") return EMPTY;
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "number") return Number.isFinite(value) ? formatCount(Math.round(value * 100) / 100) : EMPTY;
    if (value instanceof Date) return formatWorkspaceDate(value);
    if (Array.isArray(value)) {
        const items = value.filter((item) => item === null || typeof item !== "object").map(safeText).filter((item) => item !== EMPTY);
        return items.length ? items.join(", ") : value.length ? formatCount(value.length) : EMPTY;
    }
    if (typeof value === "object") {
        const pairs = Object.entries(value).filter(([key, item]) => !/id$/i.test(key) && item !== null && typeof item !== "object");
        return pairs.length ? pairs.map(([key, item]) => `${/^[a-z]+(?:[A-Z]|$)/.test(key) ? plainLabel(key) : safeText(key)}: ${safeText(item)}`).join(", ") : EMPTY;
    }
    const text = String(value).trim();
    if (UUID.test(text)) return "Unnamed";
    if (ISO_INSTANT.test(text)) return formatWorkspaceDate(text);
    if (ISO_DAY.test(text)) return formatReportDay(text);
    // "[number hidden]" (record-privacy.ts) says why there is nothing; any other bracketed text is raw data.
    if (/^[[{]/.test(text) && /[\]}]$/.test(text) && !/^\[(number|email|name) hidden\]$/.test(text)) return EMPTY;
    if (SNAKE_CODE.test(text)) return humanizeEnum(text);
    return text;
}

export function formatReportValue(value: unknown, type: ReportValueType = "text", options: { compact?: boolean } = {}): string {
    if (value === null || value === undefined || value === "") return EMPTY;
    // The email reports write "N/A" for something that isn't measured at all.
    if (value === "N/A") return "Not measured";
    if (NUMERIC_TYPES.has(type)) {
        const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
        if (!Number.isFinite(number)) return safeText(value);
        switch (type) {
            case "money": return options.compact ? formatMoneyCompact(number) : formatMoney(Math.round(number * 100) / 100);
            case "rate": return formatPercent(number, { digits: 1 });
            case "percent": return formatPercent(number, { fromPercent: true, digits: number !== 0 && Math.abs(number) < 1 ? 2 : 1 });
            case "change": return `${number > 0 ? "+" : ""}${formatPercent(number, { fromPercent: true, digits: 1 })}`;
            case "minutes": return formatDuration(number);
            case "seconds": return formatDuration(number / 60);
            case "days": return `${formatCount(Math.round(number * 10) / 10)} ${number === 1 ? "day" : "days"}`;
            case "signed": return `${number > 0 ? "+" : ""}${formatCount(Math.round(number * 10) / 10)}`;
            case "decimal": return formatCount(Math.round(number * 100) / 100);
            default: return formatCount(Math.round(number * 100) / 100);
        }
    }
    if (type === "yesno") return value ? "Yes" : "No";
    if (type === "date" || type === "datetime") {
        const text = String(value);
        if (ISO_DAY.test(text)) return formatReportDay(text);
        const formatted = type === "date" ? formatWorkspaceDate(value as string) : formatWorkspaceDateTime(value as string);
        return formatted === "-" ? safeText(value) : formatted;
    }
    if (type === "code") {
        const safe = safeText(value);
        if (CAMEL_KEY.test(safe)) return plainLabel(safe);
        return typeof value === "string" && safe === value.trim() ? humanizeEnum(value) : safe;
    }
    return safeText(value);
}
