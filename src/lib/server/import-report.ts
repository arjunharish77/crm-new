import { csvQuotedCell } from "@/lib/csv-safe";
import { TOO_LONG_FOR_LEAD } from "@/lib/record-input";

// P3 WP-3M: the per-row outcome of a CSV import ("ImportJob".report, migration 0203), and the
// downloadable report built from it. Stored values stay raw; every CSV cell goes through csvQuotedCell
// (formula-injection protection) on export.
//
// Storage is compact (one short array per row) because a large import keeps it in "progress" while it runs:
//   [row (1-based), outcome code, record id | null, reason | null, notes | null]
// Rows a resumed run could not account for are kept as `gaps` ([from, to) 0-based indexes); rows at or after
// `processedUntil` were never reached (cancelled or stopped).

export type ImportOutcomeCode = "C" | "U" | "S" | "F";
export type ImportReportEntry = [row: number, outcome: ImportOutcomeCode, recordId: string | null, reason: string | null, notes: string[] | null];
export type ImportReport = { version: 1; entries: ImportReportEntry[]; gaps: Array<[number, number]>; processedUntil: number };

const OUTCOME_LABEL: Record<ImportOutcomeCode, string> = { C: "Created", U: "Updated", S: "Skipped", F: "Failed" };
/** Reasons repeat raw cell text (e.g. a rejected flag value); kept short. */
const MAX_REASON = 500;
const MAX_NOTE = 300;

export function reportEntry(row: number, outcome: ImportOutcomeCode, recordId: string | null, reason: string | null, notes: readonly string[] = []): ImportReportEntry {
  const cleanNotes = notes.filter(Boolean).map(note => note.slice(0, MAX_NOTE));
  return [row, outcome, recordId, reason ? reason.slice(0, MAX_REASON) : null, cleanNotes.length ? cleanNotes : null];
}

/** The error text a failed row shows (stable codes get a sentence; anything else is kept as raised). */
export function importRowFailureReason(message: string): string {
  if (message.startsWith("CONTACT_FLAG_VALUE_INVALID: ")) return message.slice("CONTACT_FLAG_VALUE_INVALID: ".length);
  if (message.startsWith("DUPLICATE_RULE_BLOCK: ")) return `Blocked by the duplicate rule "${message.slice("DUPLICATE_RULE_BLOCK: ".length)}".`;
  if (message === "LEAD_STATUS_UNKNOWN") return "Unknown lead status. Use one of the workspace's lead statuses (key or label).";
  if (message === "IMPORT_UPDATE_TARGET_NOT_FOUND") return "The matching record was no longer there.";
  if (message === "CUSTOM_FIELD_VALUE_INVALID") return "A custom field has a value of the wrong kind (for example text in a number field).";
  if (message.includes("Lead_lengths_check")) return TOO_LONG_FOR_LEAD;
  return message;
}

export type ImportFailureGroup = { reason: string; count: number; examples: Array<{ row: number; message: string }> };

/**
 * The rows a preview says won't be imported, by reason: how many, and a few example rows with the
 * message each would get. A row without a reason of its own is grouped by its message. Most rows first.
 */
export function groupImportFailures(failures: Array<{ row: number; message: string; reason?: string | null }>, examples = 3): ImportFailureGroup[] {
  const groups = new Map<string, ImportFailureGroup>();
  for (const failure of failures) {
    const reason = (failure.reason || failure.message).slice(0, MAX_REASON);
    const group = groups.get(reason) ?? { reason, count: 0, examples: [] };
    group.count += 1;
    if (group.examples.length < examples) group.examples.push({ row: failure.row, message: failure.message.slice(0, MAX_REASON) });
    groups.set(reason, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function isEntry(value: unknown): value is ImportReportEntry {
  return Array.isArray(value) && typeof value[0] === "number" && typeof value[1] === "string";
}

function asReport(value: unknown): ImportReport | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.entries)) return null;
  return {
    version: 1,
    entries: raw.entries.filter(isEntry),
    gaps: Array.isArray(raw.gaps) ? raw.gaps.filter((gap): gap is [number, number] => Array.isArray(gap) && Number.isInteger(gap[0]) && Number.isInteger(gap[1])) : [],
    processedUntil: Number.isInteger(raw.processedUntil) ? Number(raw.processedUntil) : 0,
  };
}

export type ImportJobForReport = {
  status?: string | null;
  stats?: { total?: unknown } | null;
  errors?: Array<{ row?: unknown; message?: unknown }> | null;
  report?: unknown;
};

const HEADER = ["Row", "Outcome", "Record ID", "Reason", "Notes"];

/** Every row of the import, one CSV line each (CRLF), header first. */
export function buildImportReportCsv(job: ImportJobForReport): string {
  const total = Math.max(0, Math.trunc(Number(job.stats?.total ?? 0)) || 0);
  const report = asReport(job.report);
  const lines: string[][] = [HEADER];
  if (!report) {
    // An import that ran before row reports were kept (or is still running): failures only are known.
    const failures = new Map<number, string>();
    for (const error of job.errors ?? []) if (Number.isInteger(error?.row)) failures.set(Number(error.row), String(error.message ?? ""));
    const running = job.status === "QUEUED" || job.status === "PROCESSING" || job.status === "PENDING_APPROVAL";
    for (let row = 1; row <= total; row++) {
      const failure = failures.get(row);
      if (failure !== undefined) lines.push([String(row), OUTCOME_LABEL.F, "", importRowFailureReason(failure), ""]);
      else lines.push([String(row), running ? "Pending" : "Not recorded", "", running ? "The import hasn't finished yet." : "This import ran before row outcomes were kept; only failed rows are listed.", ""]);
    }
    for (const [row, message] of failures) if (row < 1 || row > total) lines.push([String(row), OUTCOME_LABEL.F, "", importRowFailureReason(message), ""]);
    return lines.map(cells => cells.map(csvQuotedCell).join(",")).join("\r\n") + "\r\n";
  }
  const byRow = new Map<number, ImportReportEntry>();
  for (const entry of report.entries) byRow.set(entry[0], entry);
  const inGap = (index: number) => report.gaps.some(([from, to]) => index >= from && index < to);
  const last = report.entries.reduce((max, entry) => Math.max(max, entry[0]), total);
  for (let row = 1; row <= last; row++) {
    const entry = byRow.get(row);
    if (entry) {
      lines.push([String(row), OUTCOME_LABEL[entry[1]] ?? entry[1], entry[2] ?? "", entry[3] ?? "", (entry[4] ?? []).join("; ")]);
    } else if (row - 1 >= report.processedUntil) {
      lines.push([String(row), "Not processed", "", job.status === "CANCELLED" ? "The import was cancelled before this row." : "The import stopped before this row.", ""]);
    } else if (inGap(row - 1)) {
      lines.push([String(row), "Not recorded", "", "Processed before the import restarted; the outcome was not recorded (the counts include it).", ""]);
    } else {
      lines.push([String(row), "Not recorded", "", "", ""]);
    }
  }
  return lines.map(cells => cells.map(csvQuotedCell).join(",")).join("\r\n") + "\r\n";
}
