import { queryAsSystem } from "@/lib/db/query";
import type { McpAppRow } from "@/lib/mcp/app-rules";
import { networkDecision } from "@/lib/server/workspace-networks";

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

export const MCP_APP_COLUMNS = `id, "name", "clientId", "clientIdRule", "redirectUris", "loopback", "addressRanges", "isActive"`;

export function toMcpApp(row: any): McpAppRow {
  return { ...row, redirectUris: strings(row.redirectUris), addressRanges: strings(row.addressRanges) };
}

/** The platform's list of approved AI apps. It holds no workspace data, so it is read outside a workspace. */
export async function listMcpApps(options: { activeOnly?: boolean } = {}): Promise<McpAppRow[]> {
  const rows = await queryAsSystem(`select ${MCP_APP_COLUMNS} from "McpApp" ${options.activeOnly ? 'where "isActive"' : ""} order by "name", id`);
  return rows.map(toMcpApp);
}

/** Is this one of the addresses the app's maker publishes? An empty list means no, never yes. */
export function isAddressOfApp(app: Pick<McpAppRow, "addressRanges">, ip: string | null) {
  return app.addressRanges.length > 0 && networkDecision({ enforce: true, allowed: app.addressRanges, blocked: [] }, ip).allowed;
}
