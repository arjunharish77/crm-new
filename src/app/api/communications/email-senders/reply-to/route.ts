import { requireTenantAdmin } from "@/lib/server/auth";
import { requestReplyToConfirmation } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";
// P2 WP-J: registers the delivery of the confirmation link (a platform system message).
import "@/lib/server/comm-reply-to-confirmation";

// Ask an outside mailbox to confirm it may be used as Reply-To ({ address }). The link goes only to
// that mailbox (through the WP-J send hook); it is never returned here.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await requestReplyToConfirmation(user, await jsonBody(request)), 202);
  } catch (error) {
    return senderErrorResponse(error, "Failed to request the Reply-To confirmation");
  }
}
