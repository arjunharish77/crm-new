import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getDesignedReportForTenant } from "@/lib/server/designed-reports";
import { notFound } from "@/lib/server/http";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

/** A designed report worked out for the person who opens it, for the dates, owner and team in the address. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const result = await getDesignedReportForTenant(user, id, new URL(request.url).searchParams);
    return result ? NextResponse.json(result) : notFound("Report not found");
  } catch (error) {
    return reportQueryErrorResponse(error, "The report couldn't be loaded");
  }
}
