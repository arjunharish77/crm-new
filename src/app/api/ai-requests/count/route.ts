import { hasRequests, countWaitingRequests } from "@/lib/server/mcp/requests";
import { requestFailure } from "@/lib/server/mcp/requests-http";
import { getMcpAccessLevel } from "@/lib/server/mcp/settings";
import { answer, readMcpPerson } from "@/lib/server/mcp/settings-http";
import { hasAiChanges } from "@/lib/server/mcp/undo";
import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";

// For the menu: whether this person has AI requests or AI changes at all, and how many requests wait.
export async function GET(request: Request) {
  try {
    const person = await readMcpPerson(request);
    if (!person || !(await isModuleEnabledForTenant(person.tenantId, MCP_MODULE_KEY))) return answer({ show: false, waiting: 0 });
    const waiting = await countWaitingRequests(person);
    return answer({ show: waiting > 0 || (await getMcpAccessLevel(person.tenantId, person.id)) === "CHANGE" || (await hasRequests(person)) || (await hasAiChanges(person)), waiting });
  } catch (error) {
    return requestFailure(error, "Failed to count the AI requests");
  }
}
