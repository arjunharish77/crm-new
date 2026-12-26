import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** A bulk change's new value in words: a date in the workspace's format, "empty" for a field that was emptied. */
export function bulkValueText(input: string | null | undefined, value: unknown, label: string): string {
    if (blank(value)) return label || "empty";
    if (input === "DATE") return formatWorkspaceDate(value as string) || label;
    if (input === "DATETIME") return formatWorkspaceDateTime(value as string) || label;
    return label || String(value);
}
