import { NextResponse } from "next/server";
import { DashboardCrossFilter, getDashboardWidgetDataForTenant } from "@/lib/server/crm";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";
import { parseReportFilters } from "@/lib/server/report-scope";
import { requireCurrentUser } from "@/lib/server/auth";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const filterModule = searchParams.get("filterModule");
    const filterField = searchParams.get("filterField");
    const filterValue = searchParams.get("filterValue");
    const crossFilter: DashboardCrossFilter = filterModule === "LEADS" || filterModule === "OPPORTUNITIES"
      ? (filterField && filterValue !== null ? { module: filterModule, field: filterField, value: filterValue } : null)
      : null;
    const data = await getDashboardWidgetDataForTenant(user, id, crossFilter, parseReportFilters(searchParams, user.id));
    // null is a real answer for a number widget: there is no honest figure, so it shows "—", not 0.
    return NextResponse.json(data === undefined ? [] : data);
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to fetch widget data");
  }
}
