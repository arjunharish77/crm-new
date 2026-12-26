import { z } from "zod";
import { renewAgent, switchAgent, updateAgent } from "@/lib/server/mcp/agents";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

type Context = { params: Promise<{ id: string }> };
const oneChange = z.union([z.strictObject({ isActive: z.boolean() }), z.strictObject({ renew: z.literal(true) })]);

/** The whole form of one agent. */
export async function PUT(request: Request, context: Context) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    return answer({ agent: await updateAgent(user, (await context.params).id, await readJsonObject(request)) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to save the agent");
  }
}

/** On or off, or another 90 days. */
export async function PATCH(request: Request, context: Context) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    const { id } = await context.params;
    const parsed = oneChange.safeParse(await readJsonObject(request));
    if (!parsed.success) throw new McpSettingsError("The change couldn't be read. Try again.");
    return answer({ agent: "renew" in parsed.data ? await renewAgent(user, id) : await switchAgent(user, id, parsed.data.isActive) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to change the agent");
  }
}
