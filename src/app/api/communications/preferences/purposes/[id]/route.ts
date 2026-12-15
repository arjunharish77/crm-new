import { requireTenantAdmin } from "@/lib/server/auth";
import { updatePurposeForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: rename, describe, reorder or switch off a purpose (audited). The key and
// category never change; the consent mode changes only through .../basis.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return noStoreJson(await updatePurposeForTenant(user, id, body && typeof body === "object" ? body : {}));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to update the consent purpose");
  }
}
