import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getDesignedRecordsForTenant } from "@/lib/server/designed-reports";
import { notFound } from "@/lib/server/http";
import { reportQueryErrorResponse } from "@/lib/server/report-query-errors";

/** One page of the records behind a figure, a bar or a row of a designed report (`show`). */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const search = new URL(request.url).searchParams;
    const page = Math.min(Math.max(Math.trunc(Number(search.get("page")) || 1), 1), 10_000);
    const records = await getDesignedRecordsForTenant(user, id, search, page);
    return records ? NextResponse.json(records) : notFound("These records are no longer part of the report");
  } catch (error) {
    return reportQueryErrorResponse(error, "The records couldn't be loaded");
  }
}
