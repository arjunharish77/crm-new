import { requireTenantAdmin } from "@/lib/server/auth";
import { BrandingError } from "@/lib/server/tenant-branding-rules";
import { brandingError, brandingJson, limitBrandingChanges, privateBrandingResponse } from "@/lib/server/tenant-branding-http";
import { setWorkspaceDomain, removeWorkspaceDomain } from "@/lib/server/tenant-branding-write";

async function change(request: Request, remove: boolean) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace is required.", 403);
    await limitBrandingChanges(user.tenantId);
    const body = await brandingJson(request);
    if (!body || typeof body.hostname !== "string") throw new BrandingError("DOMAIN_REQUIRED", "Enter a subdomain.");
    return privateBrandingResponse(await (remove ? removeWorkspaceDomain(user, body.hostname) : setWorkspaceDomain(user, body.hostname)));
  } catch (error) { return brandingError(error); }
}
export async function POST(request: Request) { return change(request, false); }
export async function DELETE(request: Request) { return change(request, true); }
