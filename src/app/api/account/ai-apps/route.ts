import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { mcpAddress } from "@/lib/server/mcp/address";
import { listMcpApps } from "@/lib/server/mcp/apps";
import { listMcpConnections } from "@/lib/server/mcp/connections";
import { getMcpAccessLevel, getMcpWorkspaceSettings, isMcpStopped } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readMcpPerson } from "@/lib/server/mcp/settings-http";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";

// My account › AI apps: the address to type into an AI app and the person's own connections. `available`
// false is the whole answer for everyone who can't use AI apps, and it doesn't say why.
export async function GET(request: Request) {
  try {
    const user = await readMcpPerson(request);
    if (!user || !(await isModuleEnabledForTenant(user.tenantId, MCP_MODULE_KEY))) return answer({ available: false });
    const level = await getMcpAccessLevel(user.tenantId, user.id);
    if (level === "OFF") return answer({ available: false });
    if (new URL(request.url).searchParams.get("only") === "available") return answer({ available: true });
    const [settings, apps, connections, stopped] = await Promise.all([
      getMcpWorkspaceSettings(user.tenantId), listMcpApps({ activeOnly: true }), listMcpConnections(user.tenantId, user.id), isMcpStopped(),
    ]);
    return answer({
      available: true, address: mcpAddress(), stopped,
      canChange: level === "CHANGE" && settings.changesEnabled,
      apps: apps.filter((app) => settings.allowedAppIds.includes(app.id)).map((app) => ({ id: app.id, name: app.name })),
      connections: connections.map(({ id, appName, createdAt, lastUsedAt, expiresAt }) => ({ id, appName, createdAt, lastUsedAt, expiresAt })),
    });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load your AI apps");
  }
}
