import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { caseBulkErrorResponse } from "@/lib/server/case-bulk-http";
import { ratingRequestsFor } from "@/lib/server/cases-bulk";

/** How many of these cases could ask for a rating once they are closed: { ids }. Only reads. */
export async function POST(request: Request) {
  try {
    return NextResponse.json(await ratingRequestsFor(await requireInternalUser(request), await request.json().catch(() => null)));
  } catch (error) {
    return caseBulkErrorResponse(error, "The rating requests couldn't be counted.");
  }
}
