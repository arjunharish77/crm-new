import { requireTenantAdmin } from "@/lib/server/auth";
import { getCreditViewForTenant } from "@/lib/server/comm-credit-admin";
import { creditErrorResponse, creditJson } from "@/lib/server/comm-credit-http";

// Tenant Admin, read only (Communications P2 WP-I): this workspace's email credit balance and usage.
// The workspace always comes from the session. There is no write on this path.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return creditJson(await getCreditViewForTenant(user));
  } catch (error) {
    return creditErrorResponse(error, "Failed to load email credits");
  }
}
