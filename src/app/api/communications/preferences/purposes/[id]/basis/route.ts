import { requireTenantAdmin } from "@/lib/server/auth";
import { changePurposeBasisForTenant } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H (owner decision Q8): switch a purpose between opt-in and opt-out. Tenant
// Admins only (the service refuses anyone else); the statement is kept append-only and audited.
// A marketing purpose on opt-out needs a lawful basis other than consent.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    return noStoreJson(await changePurposeBasisForTenant(user, id, body && typeof body === "object" ? body : {}));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to change the purpose's basis");
  }
}
