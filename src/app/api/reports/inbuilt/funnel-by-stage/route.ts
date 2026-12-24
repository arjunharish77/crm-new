import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { getFunnelByStageReportForTenant } from "@/lib/server/inbuilt-reports";
import { parseReportFilters } from "@/lib/server/report-scope";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { searchParams } = new URL(request.url);
    // ?opportunityType=<id> shows one type's own stages; without it stages are merged by name.
    const report = await getFunnelByStageReportForTenant(user, parseReportFilters(searchParams, user.id), searchParams.get("opportunityType")?.trim() || null);
    return NextResponse.json(report);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch funnel by stage report", error);
  }
}
