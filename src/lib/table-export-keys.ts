// Lists that can be exported but have no export module of their own: the workspace's ExportRequest table
// allows a fixed set of modules, so these go through REPORTS with reportKind "TABLE" (lib/server/table-exports.ts).
export const TABLE_EXPORTS = ["CASES", "APPLICATIONS", "CALL_LOGS", "VOICE_BOT_CALLS", "METRIC_RECORDS", "WHATSAPP_MESSAGES", "INTERNAL_TICKETS", "PORTAL_SUBMISSIONS", "PORTAL_CHARGES", "PORTAL_PAYMENTS", "PORTAL_COLLECTION"] as const;
export type TableExportKey = (typeof TABLE_EXPORTS)[number];

/** Files with phone numbers or email addresses of leads need the template's Export for leads, like the leads file. */
export const tableNeedsLeadExport = (table: unknown) => ["CASES", "CALL_LOGS", "VOICE_BOT_CALLS", "WHATSAPP_MESSAGES", "PORTAL_SUBMISSIONS"].includes(String(table));

/** The filters of an export request for one of these lists; `params` are the list's own address parameters. */
export function tableExportRequest(table: TableExportKey, params: Record<string, string | null | undefined> | URLSearchParams = {}) {
  const entries = params instanceof URLSearchParams ? [...params] : Object.entries(params);
  return { reportKind: "TABLE", table, params: Object.fromEntries(entries.filter(([key, value]) => !!value && key !== "page" && key !== "limit")) };
}
