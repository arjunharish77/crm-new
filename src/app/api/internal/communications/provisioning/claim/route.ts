import { ProvisioningClaimRequest } from "@comm/contracts/provisioning";
import { commInternalRoute, isCommProvisioningApiEnabled } from "@/lib/server/comm-internal-route";
import { handleProvisioningOperation, provisioningRouteReply } from "@/lib/server/comm-domain-provisioning";

// Communications P2 domain setup (p2-1 task 1.3): the provisioner role claims due domain jobs
// (provision, check, repair), round-robin by workspace. Signed and dark by default like every
// /api/internal/communications route (comm-internal-route.ts). The tenant comes from the job row.
// Also needs COMM_PROVISIONING_API_ENABLED=true (isCommProvisioningApiEnabled); otherwise the same 404.
export async function POST(request: Request) {
  return commInternalRoute(request, ProvisioningClaimRequest, async body => provisioningRouteReply(await handleProvisioningOperation("claim", body)), { enabled: isCommProvisioningApiEnabled() });
}
