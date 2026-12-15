import { setCommunicationFeatureForPlatform } from "@/lib/server/comm-gates";
import { gateErrorResponse } from "@/lib/server/comm-gates-http";
import { noStore, readJsonBody, requireConsoleAdmin } from "@/lib/server/platform-comm-console-http";

// Communications P2 WP-A, Super Admin: switch one Communications feature for one workspace
// ({ featureKey, status, reason, trialEndsAt? }). Goes through the existing module entitlement path
// (dependency rules, trial date, TenantModuleAuditLog + PlatformAuditLog in one transaction).
export async function PATCH(request: Request, { params }: { params: Promise<{ tenantId: string }> }) {
  try {
    const admin = await requireConsoleAdmin(request, { write: true });
    const { tenantId } = await params;
    return noStore(await setCommunicationFeatureForPlatform(admin, tenantId, await readJsonBody(request)));
  } catch (error) {
    return gateErrorResponse(error, "feature_change");
  }
}
