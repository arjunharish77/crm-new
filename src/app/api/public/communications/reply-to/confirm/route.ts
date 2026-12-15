import { clientIpFromRequest } from "@/lib/server/rate-limit";
import { confirmReplyTo } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Public, unauthenticated by design: the owner of an outside mailbox confirms it may be used as a
// Reply-To. POST only (a link scanner's GET never confirms anything). The token is signed, expires,
// is single-use, and only its hash is stored. Limited per address; errors never say which part failed.
export async function POST(request: Request) {
  try {
    const body = await jsonBody(request);
    return noStore(await confirmReplyTo({ token: body.token }, { sourceIp: clientIpFromRequest(request) }));
  } catch (error) {
    return senderErrorResponse(error, "Failed to confirm the Reply-To address");
  }
}
