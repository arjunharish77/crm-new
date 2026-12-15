import { requirePlatformAdmin } from "@/lib/server/auth";
import { listDomainsForPlatform } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// Super Admin, read only: every workspace's email-domain switch and limit, and every domain's state.
// GET only; there is no write on this path.
export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    return noStore(await listDomainsForPlatform());
  } catch (error) {
    return domainErrorResponse(error, "Failed to load email domains");
  }
}
