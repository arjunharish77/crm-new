import { NextResponse } from "next/server";
import { isCallReportKey } from "@/lib/call-report-keys";
import { requireCurrentUser } from "@/lib/server/auth";
import { notFound, serverError, unauthorized } from "@/lib/server/http";
import { listCallReportRecords, parseCallReportFilters } from "@/lib/server/reports/calls";

// The calls, dispositions, follow-ups or leads behind the report's figures, a page at a time.
export async function GET(request: Request, { params }: { params: Promise<{ report: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { report } = await params;
    if (!isCallReportKey(report)) return notFound("Report not found");
    const search = new URL(request.url).searchParams;
    return NextResponse.json(await listCallReportRecords(user, report, parseCallReportFilters(search, user.id), { list: search.get("list"), show: search.get("show"), page: Number(search.get("page") ?? 1) }));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the records", error);
  }
}
