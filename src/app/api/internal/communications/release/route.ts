import { ReleaseRequest } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
import { releaseCommClaim } from "@/lib/server/comm-claims";
import { commOperationReply } from "@/lib/server/comm-operation-support";

// Communications P1 WP-5 release: the sender hands back a claim it stopped before writing any attempt
// row (limiter denial, quota pause, draining), so the message is re-queued without waiting out its
// lease. Signed and dark by default like every /api/internal/communications route.
export async function POST(request: Request) {
  return commInternalRoute(request, ReleaseRequest, async body => commOperationReply(await releaseCommClaim(body)));
}
