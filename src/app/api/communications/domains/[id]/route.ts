import { requireTenantAdmin } from "@/lib/server/auth";
import { getDomainForTenant } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// One domain with its DNS records, record status and recent checks. Another workspace's id is 404.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await getDomainForTenant(user, id));
  } catch (error) {
    return domainErrorResponse(error, "Failed to load the email domain");
  }
}
