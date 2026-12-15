import { requireTenantAdmin } from "@/lib/server/auth";
import { setSenderSettings } from "@/lib/server/comm-senders";
import { jsonBody, noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// The personal-sender switch and the message categories personal senders may be used for.
export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await setSenderSettings(user, await jsonBody(request)));
  } catch (error) {
    return senderErrorResponse(error, "Failed to save the sender settings");
  }
}
