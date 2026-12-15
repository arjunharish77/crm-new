import { requireTenantAdmin } from "@/lib/server/auth";
import { addSuppressionForTenant, listSuppressionsForTenant, parseSuppressionListQuery } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: the workspace's email suppression list. Addresses are always masked in the
// answer. Searching by address is a POST (.../search) so no address lands in a URL or access log. Admins add MANUAL suppressions;
// bounces and complaints come from provider events. Additions are audited without the address.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStoreJson(await listSuppressionsForTenant(user, parseSuppressionListQuery(new URL(request.url).searchParams)));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to load the suppression list");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStoreJson(await addSuppressionForTenant(user, body && typeof body === "object" ? body : {}), 201);
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to add the suppression");
  }
}
