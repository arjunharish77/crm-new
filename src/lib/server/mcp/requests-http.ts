import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { userMessage } from "@/lib/server/http";
import { McpRequestError, type Person } from "@/lib/server/mcp/requests";
import { limitWrites, mcpSettingsFailure, readMcpPerson } from "@/lib/server/mcp/settings-http";
import { assertModuleEnabled } from "@/lib/server/module-entitlements";

// What every AI requests address (/api/ai-requests) checks. Only a person's own CRM session gets here: an AI
// app's pass and an API key are no session, and a Super Admin acting as someone can't decide for them.

export async function requestPerson(request: Request, options: { write?: boolean } = {}): Promise<Person> {
  const user = await requestUser(request, options);
  return { id: user.id, tenantId: user.tenantId };
}

/** The same checks, with the person's role and permission templates: for the AI changes, which show records. */
export async function requestUser(request: Request, options: { write?: boolean } = {}) {
  const user = await readMcpPerson(request);
  if (!user) throw new Error("FORBIDDEN");
  await assertModuleEnabled(user.tenantId, MCP_MODULE_KEY);
  if (options.write) await limitWrites(user.id);
  return user;
}

/** 409: it was decided, changed or closed meanwhile; the page opens it again. */
export function requestFailure(error: unknown, what: string) {
  if (error instanceof McpRequestError) return userMessage(error.message, error.problem === "NOT_FOUND" ? 404 : 409);
  return mcpSettingsFailure(error, what);
}
