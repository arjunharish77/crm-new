import { listMcpApps } from "@/lib/server/mcp/apps";
import { getMcpCeilings, getMcpWorkspaceSettings, isMcpStopped, McpSettingsError, updateMcpWorkspaceSettings, type McpWorkspaceSettings } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";
import { getWorkspaceNetworkPolicy } from "@/lib/server/workspace-networks";

// Settings › AI apps and agents: what the workspace allows. Workspace admins only.
const FIELDS = new Set(["acceptNotice", "changesEnabled", "showContacts", "allowAiNetworks", "aiMayContact", "allowedAppIds", "limits"]);

async function overview(tenantId: string, settings: McpWorkspaceSettings) {
  const [apps, ceilings, stopped, network] = await Promise.all([listMcpApps(), getMcpCeilings(), isMcpStopped(), getWorkspaceNetworkPolicy(tenantId)]);
  return {
    settings: {
      changesEnabled: settings.changesEnabled, showContacts: settings.showContacts, allowAiNetworks: settings.allowAiNetworks, aiMayContact: settings.aiMayContact,
      allowedAppIds: settings.allowedAppIds, limits: settings.limits, noticeAcceptedAt: settings.noticeAcceptedAt,
    },
    // Names only: how an app is recognised is the platform's business.
    apps: apps.map((app) => ({ id: app.id, name: app.name, isActive: app.isActive, onOwnComputer: app.loopback })),
    ceilings, stopped, usesNetworkRule: network.enforce,
  };
}

export async function GET(request: Request) {
  try {
    const user = await requireMcpAdmin(request);
    return answer(await overview(user.tenantId, await getMcpWorkspaceSettings(user.tenantId)));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the AI app settings");
  }
}

export async function PATCH(request: Request) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    const body = await readJsonObject(request);
    if (!body || !Object.keys(body).length || !Object.keys(body).every((key) => FIELDS.has(key))) throw new McpSettingsError("The change couldn't be read. Try again.");
    return answer(await overview(user.tenantId, await updateMcpWorkspaceSettings(user, body)));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to save the AI app settings");
  }
}
