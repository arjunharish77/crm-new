import { requireTenantAdmin } from "@/lib/server/auth";
import { getDomainSettingsForTenantAdmin } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// Whether the Email domains page is on for this workspace (used to show it in Settings).
// Answers { enabled: false } rather than an error, and nothing else while it is off.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return noStore(await getDomainSettingsForTenantAdmin(user));
  } catch (error) {
    return domainErrorResponse(error, "Failed to load email domain settings");
  }
}
