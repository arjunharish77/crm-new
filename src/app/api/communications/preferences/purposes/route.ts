import { requireTenantAdmin } from "@/lib/server/auth";
import { createPurposeForTenant, listPurposesForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: the workspace's consent purposes (starter set plus custom ones) and the
// lawful-basis history. Tenant Admins only; the workspace always comes from the session.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStoreJson(await listPurposesForTenant(user));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to load consent purposes");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStoreJson(await createPurposeForTenant(user, body && typeof body === "object" ? body : {}), 201);
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to add the consent purpose");
  }
}
