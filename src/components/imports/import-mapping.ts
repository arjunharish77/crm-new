// Piece 4 (import wizard): the pure parts of mapping a CSV file to CRM fields. No React, no fetch,
// so the matching rules are unit-tested on their own (tests/import-wizard-mapping.test.ts).
//
// The built-in field list is the same one the Settings › Integrations import dialog uses
// (IMPORT_FIELDS), so both entry points send the server the same targets. Custom fields are sent as
// "customFields.<key>", which the import engine (mapImportRow → nestCustomFieldTargets) understands.
import { IMPORT_FIELDS, parseCsv } from "@/app/dashboard/settings/integrations/integrations-shared";
import { describeTypedDate, readTypedDate } from "@/lib/typed-date";

export type WizardModule = "LEAD" | "OPPORTUNITY";
export type DuplicateMode = "SKIP" | "UPDATE" | "CREATE";

export const WIZARD_MODULES: readonly WizardModule[] = ["LEAD", "OPPORTUNITY"];

export function parseWizardModule(value: unknown): WizardModule {
    const upper = typeof value === "string" ? value.trim().toUpperCase() : "";
    return upper === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD";
}

export const MODULE_NOUN: Record<WizardModule, { one: string; many: string; listHref: string; listLabel: string }> = {
    LEAD: { one: "lead", many: "leads", listHref: "/dashboard/leads", listLabel: "Leads" },
    OPPORTUNITY: { one: "opportunity", many: "opportunities", listHref: "/dashboard/opportunities", listLabel: "Opportunities" },
};

export const IMPORT_HISTORY_HREF = "/dashboard/settings/integrations?section=imports";

export interface ImportFieldOption {
    /** What the server receives as the mapping target ("email", "customFields.city"). */
    key: string;
    label: string;
    /** Shown next to the field ("Email", "Number", "Yes/No", ...). */
    type: string;
    /** Rows without it fail on the server, so the mapping step blocks until it is mapped. */
    required: boolean;
    custom: boolean;
    /** A custom field marked required on forms: flagged, but the import engine doesn't enforce it. */
    recommended?: boolean;
    /** One line of help ("Only for one opportunity type", "true/false, yes/no or 1/0"). */
    hint?: string;
}

const FLAG_HINT = "true/false, yes/no or 1/0. Imports only turn this on.";

// The type shown for each built-in field, and its help line.
const BUILT_IN_DETAILS: Record<string, { type: string; hint?: string }> = {
    name: { type: "Text" },
    email: { type: "Email", hint: "Used to find an existing lead." },
    phone: { type: "Phone", hint: "Numbers without a country code use the workspace's default country." },
    company: { type: "Text" },
    source: { type: "Text" },
    status: { type: "Lead status", hint: "Must be one of the workspace's lead statuses." },
    title: { type: "Text", hint: "With the lead ID, used to find an existing opportunity." },
    leadId: { type: "Lead ID", hint: "The ID of an existing lead." },
    opportunityTypeId: { type: "Type ID", hint: "The ID of an opportunity type." },
    stageId: { type: "Stage ID", hint: "Blank uses the type's first stage." },
    amount: { type: "Number" },
    expectedCloseDate: { type: "Date", hint: "For example 2026-12-31." },
    priority: { type: "Text" },
    dueAt: { type: "Date and time" },
    doNotEmail: { type: "Yes/No", hint: FLAG_HINT },
    doNotCall: { type: "Yes/No", hint: FLAG_HINT },
    doNotSms: { type: "Yes/No", hint: FLAG_HINT },
    doNotWhatsapp: { type: "Yes/No", hint: FLAG_HINT },
};

export function builtInImportFields(module: keyof typeof IMPORT_FIELDS): ImportFieldOption[] {
    return IMPORT_FIELDS[module].map((field) => ({
        key: field.key,
        label: field.label,
        type: BUILT_IN_DETAILS[field.key]?.type ?? "Text",
        required: "required" in field && field.required === true,
        custom: false,
        hint: BUILT_IN_DETAILS[field.key]?.hint,
    }));
}

const CUSTOM_TYPE_LABEL: Record<string, string> = {
    TEXT: "Text", TEXTAREA: "Long text", LONG_TEXT: "Long text", NUMBER: "Number", CURRENCY: "Number", DECIMAL: "Number",
    DROPDOWN: "Dropdown", SELECT: "Dropdown", PICKLIST: "Dropdown", MULTI_SELECT: "Multi-select", MULTISELECT: "Multi-select",
    BOOLEAN: "Yes/No", CHECKBOX: "Yes/No", DATE: "Date", DATETIME: "Date and time", USER_REF: "User", EMAIL: "Email", PHONE: "Phone", URL: "Link",
};

/** The shape GET /api/custom-fields returns (only the parts used here). */
export interface CustomFieldRow {
    key: string;
    label: string;
    type?: string | null;
    fieldType?: string | null;
    required?: boolean | null;
    isActive?: boolean | null;
    entityTypeId?: string | null;
    order?: number | null;
}

export function customImportFields(rows: CustomFieldRow[] | null | undefined): ImportFieldOption[] {
    return (Array.isArray(rows) ? rows : [])
        .filter((row) => row && row.isActive !== false && typeof row.key === "string" && row.key.trim())
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
        .map((row) => {
            const rawType = String(row.fieldType ?? row.type ?? "TEXT").toUpperCase();
            return {
                key: `customFields.${row.key}`,
                label: row.label || row.key,
                type: CUSTOM_TYPE_LABEL[rawType] ?? "Text",
                required: false,
                custom: true,
                recommended: row.required === true,
                hint: row.entityTypeId ? "Only saved for records of one type." : undefined,
            };
        });
}

/** Lower-case letters and digits only: "Phone Number" → "phonenumber", "E-mail" → "email". */
export function normalizeHeader(value: string): string {
    return String(value ?? "")
        .replace(/^﻿/, "")
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/&/g, "and")
        .replace(/[^a-z0-9]/g, "");
}

// Other common names for the built-in fields (already normalised). Conservative on purpose: a
// "Stage" column usually holds stage *names*, which the engine can't use as a stage ID, so it is not
// matched to stageId automatically.
const SYNONYMS: Record<string, string[]> = {
    name: ["name", "fullname", "contactname", "customername", "studentname", "personname"],
    email: ["emailaddress", "emailid", "mail", "email"],
    phone: ["phonenumber", "phoneno", "mobile", "mobilenumber", "mobileno", "contactnumber", "contactno", "telephone", "tel", "cell", "cellphone"],
    company: ["companyname", "organisation", "organization", "organisationname", "organizationname", "business"],
    source: ["leadsource"],
    status: ["leadstatus"],
    title: ["title", "opportunityname", "dealname", "name"],
    leadId: ["leadid"],
    opportunityTypeId: ["opportunitytypeid", "typeid"],
    stageId: ["stageid"],
    amount: ["amount", "value", "dealvalue", "opportunityvalue"],
    expectedCloseDate: ["closedate", "expectedclose", "expectedclosingdate"],
};

const SCORE_EXACT = 3;
const SCORE_SYNONYM = 2;

function matchScore(header: string, field: ImportFieldOption): number {
    const normalized = normalizeHeader(header);
    if (!normalized) return 0;
    const shortKey = field.custom ? field.key.slice("customFields.".length) : field.key;
    if (normalized === normalizeHeader(shortKey) || normalized === normalizeHeader(field.key) || normalized === normalizeHeader(field.label)) return SCORE_EXACT;
    if (!field.custom && (SYNONYMS[field.key] ?? []).includes(normalized)) return SCORE_SYNONYM;
    return 0;
}

/** Column → field key ("" = not imported). */
export type ColumnMappings = Record<string, string>;

/**
 * Matches each CSV column to at most one field and each field to at most one column. Stronger
 * matches win (exact key/label over a synonym); on a tie the built-in field wins over a custom one,
 * then the earlier column. Columns without a match are left unmapped ("").
 */
export function autoMatchColumns(headers: string[], fields: ImportFieldOption[]): ColumnMappings {
    const candidates: Array<{ header: string; headerIndex: number; field: ImportFieldOption; fieldIndex: number; score: number }> = [];
    headers.forEach((header, headerIndex) => {
        fields.forEach((field, fieldIndex) => {
            const score = matchScore(header, field);
            if (score > 0) candidates.push({ header, headerIndex, field, fieldIndex, score });
        });
    });
    candidates.sort((a, b) =>
        b.score - a.score
        || Number(a.field.custom) - Number(b.field.custom)
        || a.headerIndex - b.headerIndex
        || a.fieldIndex - b.fieldIndex);
    const result: ColumnMappings = Object.fromEntries(headers.map((header) => [header, ""]));
    const usedFields = new Set<string>();
    const usedHeaders = new Set<string>();
    for (const candidate of candidates) {
        if (usedFields.has(candidate.field.key) || usedHeaders.has(candidate.header)) continue;
        result[candidate.header] = candidate.field.key;
        usedFields.add(candidate.field.key);
        usedHeaders.add(candidate.header);
    }
    return result;
}

/** Sets one column's field; a field already used by another column is moved, never mapped twice. */
export function setColumnMapping(mappings: ColumnMappings, header: string, target: string): ColumnMappings {
    const next: ColumnMappings = { ...mappings };
    if (target) for (const [other, value] of Object.entries(next)) if (other !== header && value === target) next[other] = "";
    next[header] = target;
    return next;
}

export function missingRequiredFields(mappings: ColumnMappings, fields: ImportFieldOption[]): ImportFieldOption[] {
    const mapped = new Set(Object.values(mappings).filter(Boolean));
    return fields.filter((field) => field.required && !mapped.has(field.key));
}

/** Field keys mapped from more than one column (the UI prevents it; a check for safety). */
export function duplicateTargets(mappings: ColumnMappings): string[] {
    const counts = new Map<string, number>();
    for (const target of Object.values(mappings)) if (target) counts.set(target, (counts.get(target) ?? 0) + 1);
    return [...counts].filter(([, count]) => count > 1).map(([target]) => target);
}

export function mappedCount(mappings: ColumnMappings): number {
    return Object.values(mappings).filter(Boolean).length;
}

/** A saved mapping (import template) applied to this file: unknown columns and fields are ignored. */
export function applySavedMapping(saved: Array<{ source: string; target: string }> | undefined, headers: string[], fields: ImportFieldOption[]): { mappings: ColumnMappings; applied: number; ignored: number } {
    const fieldKeys = new Set(fields.map((field) => field.key));
    let mappings: ColumnMappings = Object.fromEntries(headers.map((header) => [header, ""]));
    let applied = 0;
    let ignored = 0;
    const used = new Set<string>();
    for (const entry of saved ?? []) {
        if (!entry || !headers.includes(entry.source) || !fieldKeys.has(entry.target) || used.has(entry.target)) { ignored += 1; continue; }
        mappings = setColumnMapping(mappings, entry.source, entry.target);
        used.add(entry.target);
        applied += 1;
    }
    return { mappings, applied, ignored };
}

/** The mapping list the server takes ({ source, target }, mapped columns only, in column order). */
export function mappingsToPayload(headers: string[], mappings: ColumnMappings): Array<{ source: string; target: string }> {
    return headers.filter((header) => mappings[header]).map((header) => ({ source: header, target: mappings[header] }));
}

/**
 * The rows sent to the server: only the mapped columns (the engine reads nothing else when a
 * mapping is given, and the row report doesn't use the raw cells). Row order and count are kept,
 * so row numbers in the preview and report match the file's data rows.
 */
export function projectRows(rows: Record<string, string>[], headers: string[], mappings: ColumnMappings): Record<string, string>[] {
    const mapped = headers.filter((header) => mappings[header]);
    return rows.map((row) => Object.fromEntries(mapped.map((header) => [header, row[header] ?? ""])));
}

/** How one column mapped to a date will be read: its first values, and how many values the import will refuse. */
export interface DateColumnPreview {
    header: string;
    /** The field the column fills. */
    label: string;
    /** `read`: the day in words nobody can take for another ("5 Jan 2004"); null when the value can't be read as a date. */
    samples: Array<{ typed: string; read: string | null }>;
    refused: number;
}

const DATE_FIELD_TYPES = new Set(["Date", "Date and time"]);

/**
 * For the preview step: every column mapped to a Date or Date and time field, with its first few different
 * values as the server will read them (the same reader, lib/typed-date.ts: 05/01/2004 is 5 January), and the
 * number of values it will refuse. When some are refused, one of them is always among the values shown.
 */
export function dateColumnPreviews(rows: Record<string, string>[], headers: string[], mappings: ColumnMappings, fields: ImportFieldOption[] | null | undefined, shown = 3): DateColumnPreview[] {
    const byKey = new Map((fields ?? []).map((field) => [field.key, field]));
    const previews: DateColumnPreview[] = [];
    for (const header of headers) {
        const field = byKey.get(mappings[header] ?? "");
        if (!field || !DATE_FIELD_TYPES.has(field.type)) continue;
        const seen = new Set<string>();
        const samples: DateColumnPreview["samples"] = [];
        let refused = 0, refusedShown = false;
        for (const row of rows) {
            const typed = String(row[header] ?? "").trim();
            if (!typed) continue;
            const date = readTypedDate(typed);
            if (!date) refused += 1;
            if (seen.has(typed)) continue;
            seen.add(typed);
            if (samples.length < shown || (!date && !refusedShown)) {
                samples.push({ typed, read: date ? describeTypedDate(date) : null });
                refusedShown ||= !date;
            }
        }
        if (samples.length) previews.push({ header, label: field.label, samples, refused });
    }
    return previews;
}

// The server refuses an import above 10 MB (MAX_IMPORT_BODY_BYTES in lib/server/import-body.ts); stay
// safely below, so the person hears it here, before anything is sent.
export const MAX_REQUEST_BYTES = 9 * 1024 * 1024;
// Files bigger than this aren't read into the browser at all.
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function requestBytes(body: unknown): number {
    const json = JSON.stringify(body);
    return typeof TextEncoder !== "undefined" ? new TextEncoder().encode(json).length : json.length;
}

export function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} bytes`;
}

export interface ParsedCsvFile {
    fileName: string;
    headers: string[];
    rows: Record<string, string>[];
    /** The row of the file each of them stands in. */
    lines: number[];
}

export type CsvCheck = { ok: true; file: ParsedCsvFile } | { ok: false; error: string };

/** Checks a file's name and size before it is read. */
export function checkCsvFileMeta(name: string, size: number): string | null {
    const lower = name.toLowerCase();
    if (/\.(xlsx|xls|numbers|ods)$/.test(lower)) return "This looks like a spreadsheet file. Save it as CSV (Comma separated values) and upload that.";
    if (!lower.endsWith(".csv") && !lower.endsWith(".txt")) return "Choose a .csv file.";
    if (size === 0) return "This file is empty.";
    if (size > MAX_FILE_BYTES) return `This file is ${formatBytes(size)}. Files up to ${formatBytes(MAX_FILE_BYTES)} can be imported; split it into smaller files.`;
    return null;
}

/** Parses the text of a CSV file and checks it has a usable header row and data. */
export function checkCsvText(fileName: string, text: string): CsvCheck {
    if (!text.trim()) return { ok: false, error: "This file is empty." };
    if (text.includes("\u0000")) return { ok: false, error: "This doesn't look like a CSV text file. Save it as CSV and try again." };
    const parsed = parseCsv(text.replace(/^﻿/, ""));
    const headers = parsed.headers;
    if (headers.length === 0) return { ok: false, error: "The file has no header row." };
    const blank = headers.findIndex((header) => !header.trim());
    if (blank >= 0) return { ok: false, error: `Column ${blank + 1} has no name in the header row. Give every column a name.` };
    const seen = new Set<string>();
    for (const header of headers) {
        if (seen.has(header)) return { ok: false, error: `Two columns are both named "${header}". Rename one so each column has its own name.` };
        seen.add(header);
    }
    if (parsed.rows.length === 0) return { ok: false, error: "The file has a header row but no data rows." };
    return { ok: true, file: { fileName: fileName, headers, rows: parsed.rows, lines: parsed.lines } };
}

/** A sample file for the module: every field as a column, with example values in the first row. */
export function buildSampleCsv(fields: ImportFieldOption[]): string {
    const example = (field: ImportFieldOption) => {
        if (field.key === "name") return "Demo Student 1";
        if (field.key === "email") return "demo.student1@example.com";
        // A number the import accepts: the example row can be imported as it is.
        if (field.key === "phone") return "+919876543210";
        if (field.key === "title") return "Annual plan";
        if (field.type === "Yes/No") return "no";
        if (field.type === "Number") return "1000";
        if (field.type === "Date") return "2026-12-31";
        if (field.required) return `sample_${field.key}`;
        return "";
    };
    const cell = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
    return `${fields.map((field) => cell(field.key)).join(",")}\n${fields.map((field) => cell(example(field))).join(",")}\n`;
}
