import { requireTenantAdmin } from "@/lib/server/auth";
import { BrandingError } from "@/lib/server/tenant-branding-rules";
import { brandingError, limitBrandingChanges, privateBrandingResponse } from "@/lib/server/tenant-branding-http";
import { verifyWorkspaceDomain } from "@/lib/server/tenant-branding-write";

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace is required.", 403);
    await limitBrandingChanges(user.tenantId);
    return privateBrandingResponse(await verifyWorkspaceDomain(user));
  } catch (error) { return brandingError(error); }
}
