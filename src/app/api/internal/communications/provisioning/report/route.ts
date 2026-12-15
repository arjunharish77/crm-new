import { ProvisioningReportRequest } from "@comm/contracts/provisioning";
import { commInternalRoute, isCommProvisioningApiEnabled } from "@/lib/server/comm-internal-route";
import { handleProvisioningOperation, provisioningRouteReply } from "@/lib/server/comm-domain-provisioning";

// Communications P2 domain setup (p2-1 task 1.3): the provisioner reports one job's redacted
// observation. The CRM checks the claim fence, projects it monotonically, records the history row
// and schedules the next step. A repeated report is a NOOP; a superseded claim is refused (409).
// Also needs COMM_PROVISIONING_API_ENABLED=true (isCommProvisioningApiEnabled); otherwise the same 404.
export async function POST(request: Request) {
  return commInternalRoute(request, ProvisioningReportRequest, async body => provisioningRouteReply(await handleProvisioningOperation("report", body)), { enabled: isCommProvisioningApiEnabled() });
}
