import { requireTenantAdmin } from "@/lib/server/auth";
import { requestDomainRemovalForTenant } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// Owner decision Q3: the application never deletes anything in AWS. This records the request
// (audited) and stops the checks; an administrator removes the SES identity by hand.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return noStore(await requestDomainRemovalForTenant(user, id, { reason: body?.reason }));
  } catch (error) {
    return domainErrorResponse(error, "Failed to request removal of the email domain");
  }
}
