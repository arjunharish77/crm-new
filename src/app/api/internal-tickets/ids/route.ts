import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { BULK_MOST } from "@/lib/bulk-actions";
import { ticketFilters } from "@/lib/server/internal-tickets/filters";
import { ticketIds } from "@/lib/server/internal-tickets/list";

/** What "Select all matching" selects: the ids for the list's own filters. */
export async function GET(request: Request) {
  try {
    return NextResponse.json(await ticketIds(await requireInternalUser(request), ticketFilters(new URL(request.url).searchParams), BULK_MOST));
  } catch (error) {
    return ticketErrorResponse(error, "The tickets couldn't be loaded. Try again.");
  }
}
