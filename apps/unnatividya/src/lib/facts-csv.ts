import type { CategoryFees } from "@/data/catalog";
import { indianRow, isSaarcRow, SAARC_CATEGORY } from "@/lib/fee-group";

// Fees and eligibility as one spreadsheet (plan Q8): one row per course. Export, edit in Excel or
// Google Sheets, import: the CMS shows every difference and saves changed courses as drafts.

type Content = Record<string, unknown>;
type FeeRow = CategoryFees["rows"][number];

// The applicant groups a course can list, in column order. A blank group removes that row.
const GROUPS = [
  { key: "indian", category: "Indian applicants", currency: "INR" as const, match: (row: FeeRow, all: FeeRow[]) => row === indianRow({ rows: all } as CategoryFees) },
  { key: "nri", category: "NRI applicants", currency: null, match: (row: FeeRow) => /\bNRI\b|non-resident/i.test(row.category) && !isSaarcRow(row) },
  { key: "foreign", category: "Foreign nationals", currency: null, match: (row: FeeRow) => /foreign/i.test(row.category) && !isSaarcRow(row) },
  { key: "international", category: "International applicants", currency: null, match: (row: FeeRow) => /international|overseas/i.test(row.category) && !isSaarcRow(row) },
  { key: "saarc", category: SAARC_CATEGORY, currency: "INR" as const, match: (row: FeeRow) => isSaarcRow(row) },
] as const;
type GroupKey = typeof GROUPS[number]["key"];

export const CSV_COLUMNS = [
  "course_id", "university", "course",
  "indian_fee_inr", "indian_per_semester_inr", "semesters", "application_fee",
  "nri_currency", "nri_total", "nri_per_semester",
  "foreign_currency", "foreign_total", "foreign_per_semester",
  "international_currency", "international_total", "international_per_semester",
  "saarc_total_inr", "saarc_per_semester_inr",
  "fee_source_url", "eligibility", "eligibility_source_url",
] as const;
export type CsvColumn = typeof CSV_COLUMNS[number];
export const CSV_COLUMN_LABEL: Record<CsvColumn, string> = {
  course_id: "Course ID", university: "University", course: "Course",
  indian_fee_inr: "Indian fee (₹)", indian_per_semester_inr: "Indian fee per semester (₹)", semesters: "Semesters", application_fee: "Application fee",
  nri_currency: "NRI currency", nri_total: "NRI fee", nri_per_semester: "NRI fee per semester",
  foreign_currency: "Foreign-national currency", foreign_total: "Foreign-national fee", foreign_per_semester: "Foreign-national fee per semester",
  international_currency: "International currency", international_total: "International fee", international_per_semester: "International fee per semester",
  saarc_total_inr: "Nepal, Bhutan, Bangladesh, Sri Lanka fee (₹)", saarc_per_semester_inr: "Nepal, Bhutan, Bangladesh, Sri Lanka fee per semester (₹)",
  fee_source_url: "Fee source link", eligibility: "Eligibility", eligibility_source_url: "Eligibility source link",
};
// Columns that only identify the row; changing them in the sheet has no effect.
const READ_ONLY: CsvColumn[] = ["university", "course"];

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => value === null || value === undefined ? "" : String(value);

function categoryRows(content: Content) {
  const fees = record(record(content.data)?.categoryFees);
  return Array.isArray(fees?.rows) ? fees!.rows as FeeRow[] : [];
}

function groupRow(rows: FeeRow[], key: GroupKey) {
  const group = GROUPS.find(item => item.key === key)!;
  return rows.find(row => group.match(row, rows)) || null;
}

export function courseCsvRow(id: string, universityName: string, content: Content): Record<CsvColumn, string> {
  const data = record(content.data) || {};
  const rows = categoryRows(content);
  const pick = (key: GroupKey) => groupRow(rows, key);
  const indian = pick("indian");
  const anySemesters = rows.find(row => typeof row.semesters === "number")?.semesters;
  const out = {
    course_id: id, university: universityName, course: text(content.name),
    indian_fee_inr: text(content.fee_inr), indian_per_semester_inr: text(indian?.perSemester), semesters: text(indian?.semesters ?? anySemesters), application_fee: text(data.applicationFee),
    fee_source_url: text(record(data.feeReview)?.sourceUrl || record(data.categoryFees)?.sourceUrl),
    eligibility: text(data.eligibility), eligibility_source_url: text(record(data.eligibilityReview)?.sourceUrl || record(data.eligibilityRules)?.sourceUrl),
  } as Record<CsvColumn, string>;
  for (const key of ["nri", "foreign", "international"] as const) {
    const row = pick(key);
    out[`${key}_currency`] = text(row?.currency);
    out[`${key}_total`] = text(row?.total);
    out[`${key}_per_semester`] = text(row?.perSemester);
  }
  const saarc = pick("saarc");
  out.saarc_total_inr = text(saarc?.total);
  out.saarc_per_semester_inr = text(saarc?.perSemester);
  return out;
}

function csvCell(value: string) {
  // Cells starting with =, +, - or @ are prefixed so spreadsheets never run them as formulas.
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, "\"\"")}"` : safe;
}

export function toCsv(rows: Array<Record<CsvColumn, string>>) {
  return `﻿${[CSV_COLUMNS.join(","), ...rows.map(row => CSV_COLUMNS.map(column => csvCell(row[column] ?? "")).join(","))].join("\r\n")}\r\n`;
}

export class CsvError extends Error {}

export function parseCsv(input: string): string[][] {
  const source = input.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (char === "\"" && source[i + 1] === "\"") { cell += "\""; i++; }
      else if (char === "\"") quoted = false;
      else cell += char;
    } else if (char === "\"" && cell === "") quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (quoted) throw new CsvError("A quoted cell is never closed. Save the sheet again as CSV and retry.");
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(cells => cells.some(value => value.trim() !== ""));
}

// Reads an uploaded sheet into rows keyed by column. Unknown or missing columns are refused, so
// a wrong file never half-applies.
export function readSheet(input: string) {
  const rows = parseCsv(input);
  if (!rows.length) throw new CsvError("The file is empty.");
  const header = rows[0].map(cell => cell.trim().replace(/^'/, ""));
  const missing = CSV_COLUMNS.filter(column => !header.includes(column));
  if (missing.length) throw new CsvError(`This doesn't look like the exported sheet: missing columns ${missing.join(", ")}. Export a fresh sheet and edit that.`);
  const seen = new Set<string>();
  return rows.slice(1).map((cells, index) => {
    const value = Object.fromEntries(CSV_COLUMNS.map(column => [column, (cells[header.indexOf(column)] ?? "").trim().replace(/^'(?=[=+\-@])/, "")])) as Record<CsvColumn, string>;
    const line = index + 2;
    if (seen.has(value.course_id)) throw new CsvError(`Course ${value.course_id} appears twice (line ${line}).`);
    seen.add(value.course_id);
    return { line, value };
  });
}

function amount(raw: string, column: CsvColumn, errors: string[]) {
  if (raw === "") return null;
  const cleaned = raw.replace(/[₹,\s]|US\$|\$|INR|USD/gi, "");
  if (!/^\d+$/.test(cleaned) || Number(cleaned) <= 0) { errors.push(`${CSV_COLUMN_LABEL[column]}: "${raw}" isn't a whole amount.`); return null; }
  return Number(cleaned);
}

function currency(raw: string, column: CsvColumn, errors: string[]): "INR" | "USD" | null {
  const value = raw.toUpperCase();
  if (value === "") return null;
  if (value === "INR" || value === "USD") return value;
  errors.push(`${CSV_COLUMN_LABEL[column]}: use INR or USD, not "${raw}".`);
  return null;
}

const httpsUrl = (raw: string) => raw === "" || /^https:\/\/[^\s]+$/.test(raw);

// Applies one sheet row to a course's working content. Returns the new content, the changed
// columns and any errors (a row with errors changes nothing).
export function applySheetRow(content: Content, original: Record<CsvColumn, string>, row: Record<CsvColumn, string>, today: string) {
  const errors: string[] = [];
  const changed = CSV_COLUMNS.filter(column => !READ_ONLY.includes(column) && column !== "course_id" && original[column] !== row[column]);
  if (!changed.length) return { content, changed, errors };
  const data = { ...(record(content.data) || {}) };
  const fee = amount(row.indian_fee_inr, "indian_fee_inr", errors);
  if (fee === null && !errors.length) errors.push("Indian fee (₹) is required.");
  const semesters = amount(row.semesters, "semesters", errors);
  const perSemester = (column: CsvColumn) => amount(row[column], column, errors);
  if (!httpsUrl(row.fee_source_url)) errors.push("Fee source link must start with https://.");
  if (!httpsUrl(row.eligibility_source_url)) errors.push("Eligibility source link must start with https://.");
  if (!row.eligibility) errors.push("Eligibility can't be blank.");
  const rows = categoryRows(content);
  const kept = rows.filter(existing => !GROUPS.some(group => group.match(existing, rows)));
  const next: FeeRow[] = [];
  const indianSemester = perSemester("indian_per_semester_inr");
  const existingIndian = groupRow(rows, "indian");
  if (fee !== null && (indianSemester !== null || existingIndian)) {
    const per = indianSemester ?? null;
    const sems = semesters ?? existingIndian?.semesters ?? null;
    if (per === null || sems === null) errors.push("Indian fee per semester and Semesters are needed for the fee table (or clear the whole fee table row).");
    else next.push({ ...(existingIndian || {}), category: existingIndian?.category || "Indian applicants", currency: "INR", total: fee, perSemester: per, semesters: sems });
  }
  for (const key of ["nri", "foreign", "international"] as const) {
    const total = amount(row[`${key}_total`], `${key}_total`, errors);
    const cur = currency(row[`${key}_currency`], `${key}_currency`, errors);
    const per = perSemester(`${key}_per_semester`);
    if (total === null && per === null && !row[`${key}_currency`]) continue;
    if (total === null || per === null || cur === null) { errors.push(`${CSV_COLUMN_LABEL[`${key}_total`]}: fill in currency, total and per semester together, or leave all three blank.`); continue; }
    const existing = groupRow(rows, key);
    const sems = semesters ?? existing?.semesters ?? null;
    if (sems === null) { errors.push("Semesters is needed for the fee table."); continue; }
    next.push({ ...(existing || {}), category: existing?.category || GROUPS.find(group => group.key === key)!.category, currency: cur, total, perSemester: per, semesters: sems });
  }
  const saarcTotal = amount(row.saarc_total_inr, "saarc_total_inr", errors);
  const saarcPer = perSemester("saarc_per_semester_inr");
  if (saarcTotal !== null || saarcPer !== null) {
    const existing = groupRow(rows, "saarc");
    const sems = semesters ?? existing?.semesters ?? null;
    if (saarcTotal === null || saarcPer === null || sems === null) errors.push("Nepal, Bhutan, Bangladesh, Sri Lanka fee: fill in the total, per semester and semesters together.");
    else next.push({ ...(existing || {}), category: existing?.category || SAARC_CATEGORY, currency: "INR", total: saarcTotal, perSemester: saarcPer, semesters: sems });
  }
  if (errors.length) return { content, changed, errors };
  const allRows = [...next, ...kept];
  const categoryFees = record(data.categoryFees);
  const feeSource = row.fee_source_url || text(categoryFees?.sourceUrl);
  if (allRows.length) {
    if (!feeSource) return { content, changed, errors: ["Add the fee source link for the fee table."] };
    data.categoryFees = { ...(categoryFees || {}), checkedAt: text(categoryFees?.checkedAt) || today, sourceUrl: feeSource, sourceLabel: text(categoryFees?.sourceLabel) || "Official program page", rows: allRows };
  } else delete data.categoryFees;
  if (row.application_fee) data.applicationFee = row.application_fee; else delete data.applicationFee;
  if (row.eligibility !== original.eligibility) {
    data.eligibility = row.eligibility;
    // Changed eligibility text no longer matches the structured checker rules.
    delete data.eligibilityRules;
    data.dataQuality = { ...(record(data.dataQuality) || {}), eligibility: "generic" };
  }
  for (const [column, field] of [["fee_source_url", "feeReview"], ["eligibility_source_url", "eligibilityReview"]] as const) {
    if (row[column] && row[column] !== original[column]) data[field] = { ...(record(data[field]) || {}), checkedAt: text(record(data[field])?.checkedAt) || today, sourceUrl: row[column] };
  }
  return { content: { ...content, fee_inr: fee, data }, changed, errors };
}
