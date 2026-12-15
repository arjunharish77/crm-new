import { requireInternalUser } from "@/lib/server/auth";
import { createSendIntent } from "@/lib/server/comm-send-intent";
import { sendIntentAccepted, sendIntentErrorResponse, sendIntentRateLimit } from "@/lib/server/comm-send-intent-http";

// Communications P2 WP-J: basic bulk send (a bounded list, at most 100 recipients) on the guarded
// intent path. Workspace admins only until the bulk permission (WP-A communication.bulk_send). One
// message, one snapshot and one credit reservation per recipient, all written in one transaction;
// refused recipients come back as index + code.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const limited = await sendIntentRateLimit(`comm-send-bulk:${user.tenantId}:${user.id}`, 10);
    if (limited) return limited;
    const body = await request.json();
    return sendIntentAccepted(await createSendIntent("BULK", { kind: "USER", user }, body));
  } catch (error) {
    return sendIntentErrorResponse(error, "Failed to send the emails");
  }
}
