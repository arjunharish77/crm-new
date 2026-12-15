import { requireInternalUser } from "@/lib/server/auth";
import { listAvailableSenders } from "@/lib/server/comm-senders";
import { noStore, senderErrorResponse } from "@/lib/server/comm-sender-http";

// Any internal user: ONLY the senders they may use now (permissions, categories, verified domain,
// confirmed Reply-To), the defaults they may use, and their own personal sender. Partners are refused.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const category = new URL(request.url).searchParams.get("category");
    return noStore(await listAvailableSenders(user, { category }));
  } catch (error) {
    return senderErrorResponse(error, "Failed to load your email senders");
  }
}
