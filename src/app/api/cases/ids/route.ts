import { NextResponse } from "next/server";
import { BULK_MOST } from "@/lib/bulk-actions";
import { caseIdsForTenant } from "@/lib/repositories/cases-postgres";
import { requireInternalUser } from "@/lib/server/auth";
import { caseBulkErrorResponse } from "@/lib/server/case-bulk-http";
import { caseFilters } from "@/lib/server/case-filters";

/** What "Select all matching" selects: the ids for the list's own filters. */
export async function GET(request: Request) {
  try {
    return NextResponse.json(await caseIdsForTenant(await requireInternalUser(request), caseFilters(new URL(request.url).searchParams), BULK_MOST));
  } catch (error) {
    return caseBulkErrorResponse(error, "The cases couldn't be loaded. Try again.");
  }
}
