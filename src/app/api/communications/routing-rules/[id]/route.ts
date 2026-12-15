import { requireTenantAdmin } from "@/lib/server/auth";
import { archiveRoutingRule, updateRoutingRule } from "@/lib/server/comm-routing-rules";
import { jsonBody, noStore } from "@/lib/server/comm-sender-http";
import { routingErrorResponse } from "@/lib/server/comm-routing-http";

// Change a routing rule (name, kinds of message, conditions, sender, on/off; `expectedVersion` required)
// or archive it (final). Another workspace's id is 404. The database bumps the version.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await updateRoutingRule(user, id, await jsonBody(request)));
  } catch (error) {
    return routingErrorResponse(error, "Failed to save the routing rule");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await archiveRoutingRule(user, id));
  } catch (error) {
    return routingErrorResponse(error, "Failed to archive the routing rule");
  }
}
