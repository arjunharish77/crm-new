import { requireTenantAdmin } from "@/lib/server/auth";
import { getPreferenceSettingsForTenant, updatePreferenceSettingsForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H (owner input I6): the links and sender name the public preference page
// shows. Empty values are simply not shown.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStoreJson(await getPreferenceSettingsForTenant(user));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to load preference page settings");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStoreJson(await updatePreferenceSettingsForTenant(user, body && typeof body === "object" ? body : {}));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to save preference page settings");
  }
}
