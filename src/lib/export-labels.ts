import type { TableExportKey } from "@/lib/table-export-keys";

const MODULES: Record<string, string> = { LEADS: "Leads", OPPORTUNITIES: "Opportunities", ACTIVITIES: "Activities", TASKS: "Tasks", PARTNERS: "Partners", PAYOUTS: "Payouts", REPORTS: "Reports", FORMS: "Form submissions", AUDIT_LOGS: "Audit log", USERS: "Users" };
export const TABLE_EXPORT_LABELS: Record<TableExportKey, string> = { CASES: "Cases", APPLICATIONS: "Applications", CALL_LOGS: "Phone system calls", VOICE_BOT_CALLS: "Voice bot calls", METRIC_RECORDS: "Metric records", WHATSAPP_MESSAGES: "WhatsApp messages", INTERNAL_TICKETS: "Internal tickets", PORTAL_SUBMISSIONS: "Portal submissions", PORTAL_CHARGES: "Portal fees", PORTAL_PAYMENTS: "Portal payments", PORTAL_COLLECTION: "Portal collection" };

/** What an export is of, in words. Lists without an export module of their own travel as REPORTS / TABLE. */
export function exportLabel(moduleName: string, filters?: Record<string, unknown> | null): string {
  if (moduleName === "REPORTS" && filters?.reportKind === "TABLE") return TABLE_EXPORT_LABELS[filters.table as TableExportKey] ?? "List";
  if (moduleName === "REPORTS" && filters?.reportKind === "INBUILT" && (filters.reportFilters as any)?.records === "1") return "Report records";
  return MODULES[moduleName] ?? moduleName;
}

/** The most rows one export file holds. */
export const EXPORT_ROW_LIMIT = 25_000;

/** Why a file isn't everything: it stopped at `most` rows, or was worked out from the newest `most` records. */
export type ExportCut = { kind: "rows" | "records"; most: number };

export function exportCutNote(cut: unknown): string | null {
  const { kind, most } = (cut && typeof cut === "object" ? cut : {}) as Partial<ExportCut>;
  if (typeof most !== "number" || !(most > 0)) return null;
  const count = most.toLocaleString("en-IN");
  if (kind === "rows") return `Only the first ${count} rows. Narrow the filters to get the rest.`;
  return kind === "records" ? `Worked out from the newest ${count} records only. Narrow the filters to include the rest.` : null;
}

/** The same in the file's own name, for someone who only gets the file. */
export function exportCutInName(cut: ExportCut | null | undefined): string {
  return cut ? (cut.kind === "rows" ? `-first-${cut.most}-rows` : `-newest-${cut.most}-records`) : "";
}
