import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { activityRange } from "@/lib/security-activity";
import { getSignInSummary } from "@/lib/server/sign-in-activity";

// Settings > Security & compliance > Sign-in activity: the figures, the chart by day, the accounts with
// the most failed sign-ins and who is locked out now. Workspace admins only, read-only.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const params = new URL(request.url).searchParams;
    const summary = await getSignInSummary(user, activityRange({ from: params.get("from"), before: params.get("before") }));
    return NextResponse.json(summary, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to load sign-in activity", error);
  }
}
