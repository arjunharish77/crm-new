import { TABLE_EXPORT_LABELS } from "@/lib/export-labels";
import type { TableExportKey } from "@/lib/table-export-keys";

// The one line the export box shows when a list has no rows to choose between (UI review K8):
// what goes into the file, in words, so nothing starts by surprise.

export type ExportFileType = "CSV" | "XLSX" | "PDF";

export const FILE_TYPE_LABELS: Record<ExportFileType, string> = { CSV: "CSV", XLSX: "Excel", PDF: "PDF" };

/** The file types a list offers; the server falls back to CSV for anything else (createExportRequest in lib/server/exports.ts). */
export function exportFileTypes(moduleName: string, filters: Record<string, unknown> = {}): ExportFileType[] {
  if (moduleName !== "REPORTS") return ["CSV"];
  // `designed`: a saved report an AI app made, which has charts and tables like an inbuilt one.
  if (filters.reportKind === "INBUILT" || (filters.reportKind === "CUSTOM" && filters.designed)) return ["CSV", "XLSX", "PDF"];
  return filters.reportKind === "TABLE" ? ["CSV", "XLSX"] : ["CSV"];
}

const NOUNS: Record<string, string> = {
  LEADS: "leads",
  OPPORTUNITIES: "opportunities",
  ACTIVITIES: "activities",
  TASKS: "tasks",
  PARTNERS: "partners",
  PAYOUTS: "payouts",
  REPORTS: "saved reports",
  FORMS: "forms",
  AUDIT_LOGS: "audit log entries",
  USERS: "users",
};

// These say which list or report the file is of, not how it is narrowed.
const NOT_A_FILTER = new Set(["reportKind", "table", "reportKey", "customReportId", "designed", "exportScope", "formId", "payoutCycleId"]);

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return !!value.trim() && value !== "[]" && value !== "{}";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(hasValue);
  return true;
}

function isWholeReport(moduleName: string, filters: Record<string, unknown>) {
  if (moduleName !== "REPORTS") return false;
  if (filters.reportKind === "CUSTOM") return !(filters.reportFilters as Record<string, unknown> | undefined)?.show;
  return filters.reportKind === "INBUILT" && (filters.reportFilters as Record<string, unknown> | undefined)?.records !== "1";
}

function nounFor(moduleName: string, filters: Record<string, unknown>): string {
  if (moduleName === "REPORTS" && filters.reportKind === "TABLE") return (TABLE_EXPORT_LABELS[filters.table as TableExportKey] ?? "Rows").toLowerCase();
  if (moduleName === "REPORTS" && (filters.reportKind === "INBUILT" || filters.reportKind === "CUSTOM")) return "records in this report";
  if (moduleName === "FORMS" && filters.exportScope === "SUBMISSIONS") return "submissions to this form";
  if (moduleName === "PAYOUTS" && filters.exportScope === "CYCLE_FINANCE") return "payouts in this cycle";
  return NOUNS[moduleName] ?? "rows";
}

/** "All cases that match the current filters will go into one file (87 rows)." */
export function exportSummary({ moduleName, filters = {}, totalItems }: { moduleName: string; filters?: Record<string, unknown>; totalItems?: number | null }): string {
  const file = exportFileTypes(moduleName, filters).length > 1 ? "one file" : "one CSV file";
  if (isWholeReport(moduleName, filters)) {
    return filters.reportKind === "INBUILT" || filters.designed ? `This report, with the filters set now, will go into ${file}.` : `This report will go into ${file}.`;
  }
  const filtered = Object.entries(filters).some(([key, value]) => !NOT_A_FILTER.has(key) && hasValue(value));
  const rows = typeof totalItems === "number" ? ` (${totalItems.toLocaleString("en-IN")} ${totalItems === 1 ? "row" : "rows"})` : "";
  return `All ${nounFor(moduleName, filters)}${filtered ? " that match the current filters" : ""} will go into ${file}${rows}.`;
}

export type ExportScope = "SELECTED" | "CURRENT_PAGE" | "FULL_VIEW";
/** The person's own choice in the box, and whether rows were ticked when they made it. */
export type PickedExportScope = { scope: ExportScope; withSelection: boolean } | null;

/**
 * Which rows the box stands on. Ticked rows: "Selected rows", so pressing Export after ticking two
 * rows never sends the whole list. Nothing ticked: everything that matches. The person's own choice
 * wins while it still applies; it is forgotten when the ticks appear or go, and when the rows it
 * named are gone.
 */
export function exportScopeFor(picked: PickedExportScope, selected: number, onPage: number): ExportScope {
  const hasSelection = selected > 0;
  if (picked && picked.withSelection === hasSelection) {
    const stillThere = picked.scope === "SELECTED" ? hasSelection : picked.scope === "CURRENT_PAGE" ? onPage > 0 : true;
    if (stillThere) return picked.scope;
  }
  return hasSelection ? "SELECTED" : "FULL_VIEW";
}
