import { disconnectMcp } from "@/lib/server/mcp/connections";
import { answer, limitWrites, mcpSettingsFailure, readMcpPerson } from "@/lib/server/mcp/settings-http";

/** A person closes a connection of their own; anyone else's reads as already closed. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await readMcpPerson(request);
    if (!user) throw new Error("FORBIDDEN");
    await limitWrites(user.id);
    await disconnectMcp(user as Parameters<typeof disconnectMcp>[0], (await context.params).id, "PERSON");
    return answer({ disconnected: true });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to disconnect the AI app");
  }
}
