import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getReportDeliveryDownload } from "@/lib/server/report-schedules";
import { safeContentDispositionFilename } from "@/lib/server/http";
import { reportDeliveryErrorResponse } from "@/lib/server/report-delivery-http";

// The file of one scheduled report, for the person it was made for, signed in (owner, 24 Dec 2026).
export async function GET(request: Request, { params }: { params: Promise<{ deliveryId: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const file = await getReportDeliveryDownload(user, (await params).deliveryId);
    return new NextResponse(file.buffer, {
      headers: {
        "Content-Type": file.contentType,
        "Content-Disposition": `attachment; filename="${safeContentDispositionFilename(file.filename)}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    return reportDeliveryErrorResponse(error);
  }
}
