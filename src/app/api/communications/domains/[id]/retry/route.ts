import { requireTenantAdmin } from "@/lib/server/auth";
import { retryDomainSetupForTenant } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// "Retry setup": queues a fresh setup for a domain whose setup failed (state FAILED), for example
// after an AWS permission fix. Only FAILED domains, never while setup is running, at most once per
// 5 minutes per domain; audited.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return noStore(await retryDomainSetupForTenant(user, id));
  } catch (error) {
    return domainErrorResponse(error, "Failed to retry the email domain setup");
  }
}
