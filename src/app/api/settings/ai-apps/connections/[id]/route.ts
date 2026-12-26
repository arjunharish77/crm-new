import { disconnectMcp } from "@/lib/server/mcp/connections";
import { answer, mcpSettingsFailure, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

/** An admin closes anyone's connection in their own workspace. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    await disconnectMcp(user as Parameters<typeof disconnectMcp>[0], (await context.params).id, "ADMIN");
    return answer({ disconnected: true });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to disconnect the AI app");
  }
}
