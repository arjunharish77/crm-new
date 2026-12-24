import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { getReassignmentImpactReportForTenant } from "@/lib/server/inbuilt-reports";
import { parseReportFilters } from "@/lib/server/report-scope";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const url = new URL(request.url);
    // Only for this run; without it the workspace's own limit applies.
    const thresholdHours = Number(url.searchParams.get("thresholdHours")) || undefined;
    const report = await getReassignmentImpactReportForTenant(user, thresholdHours, parseReportFilters(new URL(request.url).searchParams, user.id));
    return NextResponse.json(report);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch reassignment impact report", error);
  }
}
