import { requireInternalUser } from "@/lib/server/auth";
import { createSendIntent } from "@/lib/server/comm-send-intent";
import { sendIntentAccepted, sendIntentErrorResponse, sendIntentRateLimit } from "@/lib/server/comm-send-intent-http";

// Communications P2 WP-J: individual send (one recipient) on the guarded intent path. The workspace
// and the actor come from the session; the body is strict (no tenant, no actor, no sender address).
// 202 + message reference; nothing is sent here.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const limited = await sendIntentRateLimit(`comm-send:${user.tenantId}:${user.id}`, 120);
    if (limited) return limited;
    const body = await request.json();
    return sendIntentAccepted(await createSendIntent("INDIVIDUAL", { kind: "USER", user }, body));
  } catch (error) {
    return sendIntentErrorResponse(error, "Failed to send the email");
  }
}
