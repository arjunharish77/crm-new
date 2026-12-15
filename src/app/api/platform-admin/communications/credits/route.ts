import { requirePlatformAdmin } from "@/lib/server/auth";
import { createPriceVersion, getCreditOverviewForPlatform } from "@/lib/server/comm-credit-admin";
import { creditErrorResponse, creditJson, creditRequestContext } from "@/lib/server/comm-credit-http";

// Super Admin › Email credits (Communications P2 WP-I). GET: every workspace's credit setup, the price
// versions and the latest daily reconciliation. POST: create a price version (immutable; never
// backdated; owner input I3 decides the values; until one exists every billable send is refused).
export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    return creditJson(await getCreditOverviewForPlatform());
  } catch (error) {
    return creditErrorResponse(error, "Failed to load email credits");
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") return creditJson({ code: "USER_MESSAGE", errorCode: "INVALID_ARGUMENT", message: "A price is required." }, 400);
    return creditJson(await createPriceVersion(admin, body, creditRequestContext(request)), 201);
  } catch (error) {
    return creditErrorResponse(error, "Failed to create the price version");
  }
}
