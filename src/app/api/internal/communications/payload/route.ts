import { PayloadRequest } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
import { fetchCommPayload } from "@/lib/server/comm-claims";
import { commOperationReply } from "@/lib/server/comm-operation-support";

// Communications P1 WP-5 (p1-2, G2): the opened message payload, once per claim, platform intents
// only. The wrapper answers no-store and never logs a request or response body; nothing here logs
// either.
export async function POST(request: Request) {
  return commInternalRoute(request, PayloadRequest, async body => commOperationReply(await fetchCommPayload(body)));
}
