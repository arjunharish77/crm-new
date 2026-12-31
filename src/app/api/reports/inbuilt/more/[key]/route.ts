import { NextResponse } from "next/server";
import { isMoreReportKey } from "@/lib/more-report-keys";
import { requireCurrentUser } from "@/lib/server/auth";
import { notFound, serverError, unauthorized } from "@/lib/server/http";
import { parseReportFilters } from "@/lib/server/report-scope";
import { getMoreReportForTenant } from "@/lib/server/reports/more";

// Reports on tasks, forms, applications, lead sources, partners, campaigns, rewards and payout disputes. Who sees
// whose numbers is decided in lib/server/reports/more.
export async function GET(request: Request, { params }: { params: Promise<{ key: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { key } = await params;
    if (!isMoreReportKey(key)) return notFound("Report not found");
    return NextResponse.json(await getMoreReportForTenant(user, key, parseReportFilters(new URL(request.url).searchParams, user.id)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the report", error);
  }
}
