import { requireCurrentUser } from "@/lib/server/auth";
import { getOwnPublicBranding } from "@/lib/server/tenant-branding-read";
import { brandingError, privateBrandingResponse } from "@/lib/server/tenant-branding-http";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return privateBrandingResponse(user.tenantId ? await getOwnPublicBranding(user.tenantId) : null);
  } catch (error) { return brandingError(error); }
}
