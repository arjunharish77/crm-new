import { requireTenantAdmin } from "@/lib/server/auth";
import { createRoutingRule, listRoutingRulesForAdmin } from "@/lib/server/comm-routing-rules";
import { jsonBody, noStore } from "@/lib/server/comm-sender-http";
import { routingErrorResponse } from "@/lib/server/comm-routing-http";

// Communications P3 WP-3J: the workspace's email routing rules (Tenant Admin; the WP-A gate
// communication.sender.manage is applied inside the service). The workspace comes from the session only.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await listRoutingRulesForAdmin(user));
  } catch (error) {
    return routingErrorResponse(error, "Failed to load the routing rules");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await createRoutingRule(user, await jsonBody(request)), 201);
  } catch (error) {
    return routingErrorResponse(error, "Failed to add the routing rule");
  }
}
