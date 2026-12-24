import { NextResponse } from "next/server";
import { isCallReportKey } from "@/lib/call-report-keys";
import { requireCurrentUser } from "@/lib/server/auth";
import { notFound, serverError, unauthorized } from "@/lib/server/http";
import { getCallReportForTenant, parseCallReportFilters } from "@/lib/server/reports/calls";

// The call, disposition and counsellor reports CP1–CP12. Who sees whose numbers is decided in
// lib/server/reports/calls.
export async function GET(request: Request, { params }: { params: Promise<{ report: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { report } = await params;
    if (!isCallReportKey(report)) return notFound("Report not found");
    return NextResponse.json(await getCallReportForTenant(user, report, parseCallReportFilters(new URL(request.url).searchParams, user.id)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the report", error);
  }
}
