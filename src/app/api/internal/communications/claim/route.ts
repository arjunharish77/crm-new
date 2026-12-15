import { ClaimRequest } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
import { claimCommWork } from "@/lib/server/comm-claims";
import { commOperationReply } from "@/lib/server/comm-operation-support";

// Communications P1 WP-5 (p1-2): the communications sender claims due work. Signed and dark by
// default like every /api/internal/communications route (comm-internal-route.ts).
export async function POST(request: Request) {
  return commInternalRoute(request, ClaimRequest, async body => commOperationReply(await claimCommWork(body)));
}
