import type { PlannedOptions } from "@/lib/new-options";
import { addsNewValues } from "@/lib/option-match";

// Applications from a CSV file: what the window and the server share. No server code here.

export type ApplicationImportCells = { phone: string; email: string; program: string; university: string; stage: string; course: string; intake: string; owner: string; number: string; created: string };
/** `fields`: what the file has for the workspace's own application fields, by the field's key. */
export type ApplicationImportLine = ApplicationImportCells & { fields: Record<string, string> };
export type ApplicationImportField = { key: string; label: string };
export type ApplicationImportRow = {
    row: number; contact: string; applicant: string | null; program: string; stage: string; intake: string; owner: string; number: string | null; created: string | null; opportunity: string | null; fields: number; problem: string | null;
};
/** `newOptions`: what dropdowns that take new values would get, by field. */
export type ApplicationImportCheck = { rows: ApplicationImportRow[]; ready: number; problems: number; newOptions: PlannedOptions[] };
export type RecentApplicationImport = { id: string; fileName: string | null; by: string | null; at: string; created: number; canUndo: number };

export const APPLICATION_IMPORT_ROWS = 2000;
export const APPLICATION_IMPORT_UNDO_DAYS = 30;

/** The names a column can have in the file, whatever its capitals. */
const COLUMNS: Record<keyof ApplicationImportCells, string[]> = {
    phone: ["phone", "phone number", "mobile", "mobile number", "lead phone", "applicant phone"],
    email: ["email", "email id", "email address", "e-mail", "lead email", "applicant email"],
    program: ["program", "programme", "program name", "programme name"],
    university: ["university", "university name", "college", "institute"],
    stage: ["stage", "application stage", "status"],
    course: ["course", "course name"],
    intake: ["intake", "intake name", "session"],
    owner: ["owner", "owner email", "counsellor", "counsellor email"],
    number: ["number", "application number", "application no", "application id"],
    created: ["created", "created on", "created at", "created date", "date", "application date"],
};
const plain = (text: string) => text.trim().toLowerCase().replace(/[\s_]+/g, " ");

/** The rows of the file, or what is wrong with its columns. A column named like one of the `fields` (its name or its key) fills that field. */
export function applicationRowsOfFile(headers: string[], rows: Record<string, string>[], fields: ApplicationImportField[] = []): { rows: ApplicationImportLine[]; ignored: string[]; filled: string[] } | string {
    const found = Object.fromEntries((Object.keys(COLUMNS) as Array<keyof ApplicationImportCells>).map((key) => [key, COLUMNS[key].map((name) => headers.find((header) => plain(header) === name)).find(Boolean) ?? null])) as Record<keyof ApplicationImportCells, string | null>;
    if (!found.phone && !found.email) return 'The file needs a "phone" or an "email" column, to find each lead.';
    if (!found.program) return 'The file has no "program" column.';
    if (rows.length > APPLICATION_IMPORT_ROWS) return `A file can have up to ${APPLICATION_IMPORT_ROWS.toLocaleString("en-IN")} rows. Split it into smaller ones.`;
    const used = new Set<string | null>(Object.values(found));
    // The fixed columns come first: a field called "Stage" is filled through a column with its key.
    const own: Array<[string, string]> = [];
    for (const name of [(field: ApplicationImportField) => field.label, (field: ApplicationImportField) => field.key]) {
        for (const field of fields) {
            const header = own.some(([key]) => key === field.key) ? undefined : headers.find((entry) => !used.has(entry) && plain(entry) === plain(name(field)));
            if (header) { own.push([field.key, header]); used.add(header); }
        }
    }
    return {
        rows: rows.map((row) => ({ ...Object.fromEntries(Object.entries(found).map(([key, header]) => [key, header ? row[header] ?? "" : ""])) as ApplicationImportCells, fields: Object.fromEntries(own.map(([key, header]) => [key, row[header] ?? ""]).filter(([, value]) => value.trim())) })),
        ignored: headers.filter((header) => !used.has(header)),
        filled: own.map(([key]) => fields.find((field) => field.key === key)!.label),
    };
}

/** "2026-06-30", "30/06/2026" and "30-06-2026" are one day; null when it is none. */
export function readImportDay(text: string): string | null {
    const value = text.trim();
    const other = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value);
    const day = other ? `${other[3]}-${other[2].padStart(2, "0")}-${other[1].padStart(2, "0")}` : value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const date = new Date(`${day}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day && day >= "1990-01-01" ? day : null;
}

const choicesOf = (options: unknown) => (Array.isArray(options) ? options : []).map((option) => (option && typeof option === "object" ? option.value ?? option.label : option)).filter((option) => option !== null && option !== undefined).map(String);
/** What a cell of the file means for a field of this type, or what is wrong with it. Several choices are parted by commas or semicolons. */
export function readImportField(field: { label: string; type: string; options?: unknown; addNewValues?: boolean }, cell: string): { value: unknown } | { problem: string } {
    const text = cell.trim(), type = field.type.toUpperCase();
    const no = (problem: string) => ({ problem: `${field.label}: ${problem}` });
    if (!text) return { value: null };
    if (["NUMBER", "CURRENCY", "PERCENT", "DECIMAL"].includes(type)) {
        const digits = text.replace(/,(?=\d)/g, "").replace(/\s*%$/, "");
        return /^-?\d+(\.\d+)?$/.test(digits) ? { value: Number(digits) } : no("this isn't a number");
    }
    if (type === "BOOLEAN" || type === "CHECKBOX") return /^(yes|y|true|1)$/i.test(text) ? { value: true } : /^(no|n|false|0)$/i.test(text) ? { value: false } : no('write "yes" or "no"');
    if (type === "DATE") { const day = readImportDay(text); return day ? { value: day } : no('write the date like "2026-06-30" or "30/06/2026"'); }
    if (type === "DATETIME") {
        const [, date, time] = /^(\S+?)(?:[T ](\d{1,2}:\d{2})(?::\d{2})?)?$/.exec(text) ?? [], day = date ? readImportDay(date) : null;
        return day && (!time || /^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) ? { value: `${day}T${(time ?? "00:00").padStart(5, "0")}` } : no('write the date and time like "2026-06-30 15:30"');
    }
    if (["SELECT", "DROPDOWN", "PICKLIST", "MULTI_SELECT", "MULTISELECT"].includes(type)) {
        const choices = choicesOf(field.options), find = (name: string) => choices.find((choice) => plain(choice) === plain(name));
        const whole = find(text), open = addsNewValues(field);
        if (!type.startsWith("MULTI")) return whole === undefined && !open ? no(`"${text.slice(0, 60)}" isn't one of the choices`) : { value: whole ?? text };
        const parts = whole !== undefined ? [whole] : text.split(/[;,]/).map((part) => part.trim()).filter(Boolean);
        const wrong = parts.find((part) => find(part) === undefined);
        return wrong !== undefined && !open ? no(`"${wrong.slice(0, 60)}" isn't one of the choices`) : { value: [...new Set(parts.map((part) => find(part) ?? part))] };
    }
    return { value: text };
}
