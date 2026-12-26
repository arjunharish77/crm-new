import { z } from "zod";
import { deletePrompt, switchPrompt, updatePrompt } from "@/lib/server/mcp/prompts";
import { McpSettingsError } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

type Context = { params: Promise<{ id: string }> };

/** The whole form of one prompt. */
export async function PUT(request: Request, context: Context) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    return answer({ prompt: await updatePrompt(user, (await context.params).id, await readJsonObject(request)) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to save the prompt");
  }
}

/** On or off. */
export async function PATCH(request: Request, context: Context) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    const parsed = z.strictObject({ isActive: z.boolean() }).safeParse(await readJsonObject(request));
    if (!parsed.success) throw new McpSettingsError("Choose on or off.");
    return answer({ prompt: await switchPrompt(user, (await context.params).id, parsed.data.isActive) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to change the prompt");
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    await deletePrompt(user, (await context.params).id);
    return answer({ deleted: true });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to delete the prompt");
  }
}
