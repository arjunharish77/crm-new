import { requireTenantAdmin } from "@/lib/server/auth";
import { recordConsentForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: consent records with evidence (form, import batch, note). Recording is
// append-only and audited. History: POST .../consent/history (no address in a URL).
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStoreJson(await recordConsentForTenant(user, body && typeof body === "object" ? body : {}), 201);
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to record consent");
  }
}
