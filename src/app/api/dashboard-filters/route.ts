import { NextResponse } from "next/server";
import { ONE_PERSON_OR_TEAM } from "@/lib/dashboard-filter-default";
import { requireCurrentUser } from "@/lib/server/auth";
import { getDashboardStartingFilter, setDashboardStartingFilter } from "@/lib/server/dashboard-filter-default";
import { hasDispositionAdminAccess } from "@/lib/server/disposition-admin";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// The filter dashboards start with. Everyone reads it; only workspace admins change it.
export async function GET(request: Request) {
  try {
    return NextResponse.json({ filter: await getDashboardStartingFilter(await requireCurrentUser(request)) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the starting filter", error);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    if (!hasDispositionAdminAccess(user)) return forbidden("Only workspace admins can set the starting filter");
    const body = await request.json().catch(() => null);
    if (!body || body.filter === undefined) return badRequest("Choose the filters to start with.");
    if (body.filter?.team || (body.filter?.owner && body.filter.owner !== "me")) return badRequest(ONE_PERSON_OR_TEAM);
    return NextResponse.json({ filter: await setDashboardStartingFilter(user, body.filter) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "DASHBOARD_FILTER_INVALID") return badRequest("Choose valid dates to start with.");
    return serverError("Failed to save the starting filter", error);
  }
}
