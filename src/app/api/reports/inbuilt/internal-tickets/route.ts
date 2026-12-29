import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { getInternalTicketsReport } from "@/lib/server/internal-tickets/report";
import { parseReportFilters } from "@/lib/server/report-scope";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const params = new URL(request.url).searchParams;
    return NextResponse.json(await getInternalTicketsReport(user, parseReportFilters(params, user.id), params.get("categoryId")?.trim() || null));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch the internal tickets report", error);
  }
}
