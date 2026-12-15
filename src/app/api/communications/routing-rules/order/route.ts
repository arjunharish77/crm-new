import { requireTenantAdmin } from "@/lib/server/auth";
import { reorderRoutingRules } from "@/lib/server/comm-routing-rules";
import { jsonBody, noStore } from "@/lib/server/comm-sender-http";
import { routingErrorResponse } from "@/lib/server/comm-routing-http";

// The new order of every live routing rule ({ order: [ruleId, ...] }, first = checked first).
export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await reorderRoutingRules(user, await jsonBody(request)));
  } catch (error) {
    return routingErrorResponse(error, "Failed to reorder the routing rules");
  }
}
