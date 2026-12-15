import { requireTenantAdmin } from "@/lib/server/auth";
import { listSuppressionsForTenant, parseSuppressionListQuery } from "@/lib/server/comm-preferences";
import { noStoreJson, preferenceErrorResponse } from "@/lib/server/comm-preference-http";

// Communications P2 WP-H: exact-address search of the suppression list. A POST so the address stays
// out of URLs and access logs; matched by the address hash, answered masked.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    const params = new URLSearchParams();
    for (const key of ["state", "reason", "limit", "cursor"]) if (typeof body?.[key] === "string" || typeof body?.[key] === "number") params.set(key, String(body[key]));
    const filters = parseSuppressionListQuery(params);
    return noStoreJson(await listSuppressionsForTenant(user, { ...filters, address: typeof body?.address === "string" ? body.address : undefined }));
  } catch (error) {
    return preferenceErrorResponse(error, "Failed to search the suppression list");
  }
}
