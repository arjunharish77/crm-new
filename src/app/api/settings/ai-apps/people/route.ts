import { z } from "zod";
import { listMcpUserAccess, MAX_ACCESS_CHANGES, McpSettingsError, setMcpUserAccess } from "@/lib/server/mcp/settings";
import { answer, mcpSettingsFailure, readJsonObject, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

// Settings › AI apps and agents › People: who may use AI apps, one person or many at a time.
const change = z.strictObject({ userIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_ACCESS_CHANGES), level: z.enum(["OFF", "READ", "CHANGE"]) });

export async function GET(request: Request) {
  try {
    const user = await requireMcpAdmin(request);
    return answer({ people: await listMcpUserAccess(user.tenantId) });
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the people");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireMcpAdmin(request, { write: true });
    const parsed = change.safeParse(await readJsonObject(request));
    if (!parsed.success) throw new McpSettingsError(`Choose a level, and from 1 to ${MAX_ACCESS_CHANGES} people.`);
    return answer(await setMcpUserAccess(user, parsed.data));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to change the access");
  }
}
