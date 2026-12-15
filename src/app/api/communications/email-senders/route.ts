import { requireTenantAdmin } from "@/lib/server/auth";
import { createSharedSender, listSendersForAdmin } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Communications P2 WP-G (owner decision Q7): Tenant Admins manage the workspace's Communications
// email senders. The workspace always comes from the session; the WP-A gate
// (communication.sender.manage) is applied inside the service. Legacy provider senders stay at
// /api/communications/senders.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await listSendersForAdmin(user));
  } catch (error) {
    return senderErrorResponse(error, "Failed to load email senders");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await createSharedSender(user, await jsonBody(request)), 201);
  } catch (error) {
    return senderErrorResponse(error, "Failed to add the email sender");
  }
}
