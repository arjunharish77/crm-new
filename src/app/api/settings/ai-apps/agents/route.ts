import { mcpAddress } from "@/lib/server/mcp/address";
import { agentChoices, createAgent, listAgents } from "@/lib/server/mcp/agents";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

// Settings › AI apps and agents › Agents: the workspace's agents, and what the form can offer.
export async function GET(request: Request) {
  try {
    const { tenantId } = await requireMcpAdmin(request);
    const [agents, choices] = await Promise.all([listAgents(tenantId), agentChoices(tenantId)]);
    return answer({ agents, choices, address: mcpAddress() });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the agents");
  }
}

/** A new agent. The answer holds its key, this one time. */
export async function POST(request: Request) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    return answer(await createAgent(user, await readJsonObject(request)));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to create the agent");
  }
}
