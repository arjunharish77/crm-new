import { requireTenantAdmin } from "@/lib/server/auth";
import { listRoutingRuleVersions } from "@/lib/server/comm-routing-rules";
import { noStore } from "@/lib/server/comm-sender-http";
import { routingErrorResponse } from "@/lib/server/comm-routing-http";

// Every version of one routing rule (append-only history), newest first.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await listRoutingRuleVersions(user, id));
  } catch (error) {
    return routingErrorResponse(error, "Failed to load the rule history");
  }
}
