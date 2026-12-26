import { listMcpConnections } from "@/lib/server/mcp/connections";
import { answer, mcpSettingsFailure, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

// Settings › AI apps and agents › Connections: every open connection of the workspace.
export async function GET(request: Request) {
  try {
    const user = await requireMcpAdmin(request);
    return answer({ connections: await listMcpConnections(user.tenantId) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the connections");
  }
}
