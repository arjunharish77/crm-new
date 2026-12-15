import { requireInternalUser } from "@/lib/server/auth";
import { getCommunicationEntitlementsForTenant } from "@/lib/server/comm-gates";
import { gateErrorResponse } from "@/lib/server/comm-gates-http";
import { noStore } from "@/lib/server/platform-comm-console-http";

// Communications P2 WP-A, tenant side (any internal user of the workspace; not partners): which
// Communications features the workspace has, whether tenant sending is paused by the platform, and
// which Communications actions this user may take. No internal reason or Super Admin detail.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return noStore(await getCommunicationEntitlementsForTenant(user as Parameters<typeof getCommunicationEntitlementsForTenant>[0]));
  } catch (error) {
    return gateErrorResponse(error, "tenant_entitlements");
  }
}
