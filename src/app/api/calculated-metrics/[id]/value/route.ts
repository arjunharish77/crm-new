import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getCalculatedMetricValueForTenant } from "@/lib/server/calculated-metrics";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const result = await getCalculatedMetricValueForTenant(user, id);
    return NextResponse.json(result);
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to compute calculated metric value");
  }
}
