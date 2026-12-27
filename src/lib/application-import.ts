// Applications from a CSV file: what the window and the server share. No server code here.

export type ApplicationImportCells = { phone: string; email: string; program: string; university: string; stage: string; course: string; intake: string; owner: string; number: string; created: string };
export type ApplicationImportRow = {
    row: number; contact: string; applicant: string | null; program: string; stage: string; intake: string; owner: string; number: string | null; created: string | null; opportunity: string | null; problem: string | null;
};
export type ApplicationImportCheck = { rows: ApplicationImportRow[]; ready: number; problems: number };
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

/** The rows of the file, or what is wrong with its columns. */
export function applicationRowsOfFile(headers: string[], rows: Record<string, string>[]): { rows: ApplicationImportCells[]; ignored: string[] } | string {
    const found = Object.fromEntries((Object.keys(COLUMNS) as Array<keyof ApplicationImportCells>).map((key) => [key, COLUMNS[key].map((name) => headers.find((header) => plain(header) === name)).find(Boolean) ?? null])) as Record<keyof ApplicationImportCells, string | null>;
    if (!found.phone && !found.email) return 'The file needs a "phone" or an "email" column, to find each lead.';
    if (!found.program) return 'The file has no "program" column.';
    if (rows.length > APPLICATION_IMPORT_ROWS) return `A file can have up to ${APPLICATION_IMPORT_ROWS.toLocaleString("en-IN")} rows. Split it into smaller ones.`;
    const used = new Set(Object.values(found));
    return {
        rows: rows.map((row) => Object.fromEntries(Object.entries(found).map(([key, header]) => [key, header ? row[header] ?? "" : ""])) as ApplicationImportCells),
        ignored: headers.filter((header) => !used.has(header)),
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
