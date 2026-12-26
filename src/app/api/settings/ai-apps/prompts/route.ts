import { createPrompt, listWorkspacePrompts } from "@/lib/server/mcp/prompts";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";
import { MCP_PROMPTS } from "@/mcp/registry";

// Settings › AI apps and agents › Prompts: the workspace's own prompts, and the built-in ones they stand beside.
export async function GET(request: Request) {
  try {
    const { tenantId } = await requireMcpAdmin(request);
    const builtIn = MCP_PROMPTS.filter((prompt) => prompt.callers.includes("PERSON")).map(({ name, title, description }) => ({ name, title, description }));
    return answer({ prompts: await listWorkspacePrompts(tenantId), builtIn });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the prompts");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    return answer({ prompt: await createPrompt(user, await readJsonObject(request)) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to add the prompt");
  }
}
