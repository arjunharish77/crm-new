import { requireTenantAdmin } from "@/lib/server/auth";
import { setSenderDefault } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// The default shared sender for one message category ({ category, senderId | null }).
export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await setSenderDefault(user, await jsonBody(request)));
  } catch (error) {
    return senderErrorResponse(error, "Failed to save the default sender");
  }
}
