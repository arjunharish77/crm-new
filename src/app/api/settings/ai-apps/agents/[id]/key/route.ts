import { z } from "zod";
import { replaceAgentKey } from "@/lib/server/mcp/agents";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

const input = z.strictObject({ keepOld: z.boolean() });

/** A new key for an agent. The answer holds it, this one time. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    const parsed = input.safeParse(await readJsonObject(request));
    if (!parsed.success) throw new McpSettingsError("Choose what happens to the old key.");
    return answer(await replaceAgentKey(user, (await context.params).id, parsed.data.keepOld));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to replace the key");
  }
}
