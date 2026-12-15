import { requireTenantAdmin } from "@/lib/server/auth";
import { previewRouting } from "@/lib/server/comm-routing-rules";
import { jsonBody, noStore } from "@/lib/server/comm-sender-http";
import { routingErrorResponse } from "@/lib/server/comm-routing-http";

// Test which sender a message would get now (kind of message, entry point, a sample lead or opportunity,
// the person or automation sending, optional explicit sender, optional unsaved rule). Read only; sends nothing.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await previewRouting(user, await jsonBody(request)));
  } catch (error) {
    return routingErrorResponse(error, "Failed to test the routing rules");
  }
}
