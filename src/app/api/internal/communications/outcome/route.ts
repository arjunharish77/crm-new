import { OutcomeReport } from "@comm/contracts/envelopes";
import { commInternalRoute } from "@/lib/server/comm-internal-route";
import { reportCommOutcome } from "@/lib/server/comm-outcomes";
import { commOperationReply } from "@/lib/server/comm-operation-support";

// Communications P1 WP-5 (p1-2): the sender reports an attempt's recorded result. The CRM re-reads
// comm.attempt / comm.attempt_result and refuses a report that does not match them.
export async function POST(request: Request) {
  return commInternalRoute(request, OutcomeReport, async body => commOperationReply(await reportCommOutcome(body)));
}
