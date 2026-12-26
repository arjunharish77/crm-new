import { csvQuotedCell } from "@/lib/csv-safe";
import { askedName, askedValue, levelWords, outcomeWords, recordCountWords } from "@/lib/mcp/words";
import { activityRange } from "@/lib/security-activity";
import { writeAuditRow } from "@/lib/server/audit-write";
import { formatTenantDateTime, getTenantTimeZone } from "@/lib/server/date-format";
import { userMessage } from "@/lib/server/http";
import { MCP_ACTIVITY_EXPORT_MAX, readMcpActivityFilters, readMcpActivityForExport } from "@/lib/server/mcp/activity-list";
import { mcpSettingsFailure, requireMcpAdmin } from "@/lib/server/mcp/settings-http";
import { checkRateLimit } from "@/lib/server/rate-limit";

// The Activity list as a CSV file: the same filters, the newest 5,000 rows at most, formula-safe cells.
const HEADER = ["When", "Person or agent", "App", "What", "Kind", "Result", "Asked for", "Records"];

export async function GET(request: Request) {
  try {
    // Refused while acting as someone, like the changes: the file would leave under that person's name.
    const user = await requireMcpAdmin(request, { write: true });
    const limited = await checkRateLimit({ key: `mcp-activity-export:${user.id}`, limit: 30, windowSeconds: 3600 });
    if (!limited.allowed) return userMessage("Too many exports. Try again later.", 429);
    const params = new URL(request.url).searchParams;
    const range = activityRange({ from: params.get("from"), before: params.get("before") });
    const filters = readMcpActivityFilters(params);
    const [{ rows, more }, zone] = await Promise.all([readMcpActivityForExport(user.tenantId, range, filters), getTenantTimeZone(user.tenantId)]);
    const lines = rows.map((row) => [
      formatTenantDateTime(row.at, zone), row.isAgent ? `Agent: ${row.who}` : row.who, row.app, row.tool, levelWords(row.level), outcomeWords(row.outcome).label,
      Object.entries(row.asked).map(([name, value]) => `${askedName(name)}: ${askedValue(value)}`).join("; "), recordCountWords(row.recordType, row.recordCount),
    ]);
    if (more) lines.push([`Only the newest ${MCP_ACTIVITY_EXPORT_MAX.toLocaleString("en-IN")} rows are in this file. Choose fewer days for the rest.`]);
    // Written before the file is sent, so a file never leaves without its line in the audit log.
    await writeAuditRow(user, { action: "EXPORT", entityType: "MCP_ACTIVITY", entityId: user.tenantId, extraMetadata: { rows: rows.length, from: range.from, to: range.before, ...filters } });
    const csv = `\uFEFF${[HEADER, ...lines].map((cells) => cells.map(csvQuotedCell).join(",")).join("\r\n")}\r\n`;
    return new Response(csv, {
      headers: {
        "Cache-Control": "no-store", "Content-Type": "text/csv; charset=utf-8", "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename="ai-app-activity-${range.from.slice(0, 10)}-to-${range.before.slice(0, 10)}.csv"`,
      },
    });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to export the activity");
  }
}
