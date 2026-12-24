import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getMetricRecordsForTenant } from "@/lib/server/metrics";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

// The records behind a metric's figure; `group` is one of its groups, as the value route names it.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    return NextResponse.json(await getMetricRecordsForTenant(user, id, new URL(request.url).searchParams.get("group")));
  } catch (error) {
    return reportQueryErrorResponse(error, "Failed to fetch metric records");
  }
}
