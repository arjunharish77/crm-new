import { requireTenantAdmin } from "@/lib/server/auth";
import { revokeSuppressionForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: lift a suppression. A recorded update with the admin and the reason; the
// row is never deleted. Audited.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return noStoreJson(await revokeSuppressionForTenant(user, id, { reason: body?.reason }));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to lift the suppression");
  }
}
