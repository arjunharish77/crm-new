import { requireTenantAdmin } from "@/lib/server/auth";
import { consentHistoryForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: consent history for an address or a record, newest first. A POST so the
// address stays out of URLs and access logs.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStoreJson(await consentHistoryForTenant(user, { address: body?.address, entityType: body?.entityType, entityId: body?.entityId }));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to load consent history");
  }
}
