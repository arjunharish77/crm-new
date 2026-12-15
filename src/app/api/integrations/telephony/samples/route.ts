import { NextResponse } from "next/server";
import { appBaseUrlString } from "@/lib/app-url";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { CALL_UPDATE_TOKEN_PLACEHOLDER, callUpdateUrl } from "@/lib/server/telephony-call-update-token";
import { callUpdateSamples } from "@/lib/server/telephony-samples";
import { getTelephonySettingsForTenant } from "@/lib/server/telephony-settings";
import { normalizeCallUpdateFieldMap, telephonyProviderKind } from "@/lib/telephony-config";

// Sample call updates built from the SAVED field mapping. The browser sees these, so the secret URL
// carries YOUR_TOKEN in place of its token (G5 review fix 7) and the signed sample reads
// $WEBHOOK_SECRET. Admin-only and never cached all the same.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    if (!user.tenantId) return badRequest("A workspace is required");
    const settings = await getTelephonySettingsForTenant(user) as { id?: string; webhookToken?: string | null; config?: Record<string, unknown> };
    const config = settings.config ?? {};
    const isCustom = telephonyProviderKind(config.provider) === "custom";
    const samples = callUpdateSamples({
      callUpdateUrl: isCustom && settings.id && settings.webhookToken ? callUpdateUrl(settings.id, CALL_UPDATE_TOKEN_PLACEHOLDER) : null,
      signedUrl: `${appBaseUrlString()}/api/integrations/telephony/webhook`,
      fieldMap: normalizeCallUpdateFieldMap(config.callUpdateFieldMap),
      tenantId: user.tenantId,
    });
    return NextResponse.json({ samples }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to build telephony samples", error);
  }
}
