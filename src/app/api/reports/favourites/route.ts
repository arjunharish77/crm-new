import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { MAX_FAVOURITE_REPORTS, changeReportFavouritesForUser, getReportFavouritesForUser } from "@/lib/server/report-favourites";

// The caller's own starred reports. Anyone who can open Reports may star, also with view-only access
// (module-access.ts lists this POST as one that needs no more than reading).
export async function GET(request: Request) {
  try {
    return NextResponse.json(await getReportFavouritesForUser(await requireCurrentUser(request)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load your favourite reports", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await changeReportFavouritesForUser(user, await request.json().catch(() => null)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FAVOURITES_NOTHING_TO_CHANGE") return badRequest("Choose a report to add or remove.");
    if (error instanceof Error && error.message === "FAVOURITES_LIMIT") return badRequest(`You can have up to ${MAX_FAVOURITE_REPORTS} favourite reports.`);
    return serverError("Failed to save your favourite reports", error);
  }
}
