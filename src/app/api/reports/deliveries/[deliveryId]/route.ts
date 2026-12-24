import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getReportDeliveryInfo } from "@/lib/server/report-schedules";
import { reportDeliveryErrorResponse } from "@/lib/server/report-delivery-http";

// What the file page shows before the download: the report's name and how long the file is kept.
export async function GET(request: Request, { params }: { params: Promise<{ deliveryId: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await getReportDeliveryInfo(user, (await params).deliveryId));
  } catch (error) {
    return reportDeliveryErrorResponse(error);
  }
}
