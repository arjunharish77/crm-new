import { EligibilityRequest } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
import { checkCommEligibility } from "@/lib/server/comm-claims";
import { commOperationReply } from "@/lib/server/comm-operation-support";

// Communications P1 WP-5 (p1-2): the claim-fenced eligibility re-check just before a send.
export async function POST(request: Request) {
  return commInternalRoute(request, EligibilityRequest, async body => commOperationReply(await checkCommEligibility(body)));
}
