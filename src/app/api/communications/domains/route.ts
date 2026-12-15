import { requireTenantAdmin } from "@/lib/server/auth";
import { addDomainForTenant, listDomainsForTenant } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// P2 domain setup (Q4): Tenant Admins only, and only when a Super Admin has turned on
// COMMUNICATIONS_EMAIL_DOMAINS for the workspace. The workspace always comes from the session.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await listDomainsForTenant(user));
  } catch (error) {
    return domainErrorResponse(error, "Failed to load email domains");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return noStore(await addDomainForTenant(user, { domain: body?.domain, mailFromPrefix: body?.mailFromPrefix }), 201);
  } catch (error) {
    return domainErrorResponse(error, "Failed to add the email domain");
  }
}
