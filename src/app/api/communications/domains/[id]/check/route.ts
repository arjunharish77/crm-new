import { requireTenantAdmin } from "@/lib/server/auth";
import { recheckDomainForTenant } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// "Check now": advisory DNS lookups answered at once, and the next Amazon SES check moved forward.
// Limited to once a minute per domain and 20 an hour per workspace; audited.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await recheckDomainForTenant(user, id));
  } catch (error) {
    return domainErrorResponse(error, "Failed to check the email domain");
  }
}
