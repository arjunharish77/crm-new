import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getMetricHistoryForTenant } from "@/lib/server/metrics";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

// How a metric's calculation changed, newest change first.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    return NextResponse.json(await getMetricHistoryForTenant(user, id));
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to fetch metric history");
  }
}
