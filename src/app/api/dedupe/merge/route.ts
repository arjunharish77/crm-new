import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { mergeRecordsForTenant } from "@/lib/server/dedupe";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => ({}));
    if (!body?.matchId || !body?.survivorId) return badRequest("matchId and survivorId are required");
    const keepFrom = body.keepFrom && typeof body.keepFrom === "object" && !Array.isArray(body.keepFrom)
      ? Object.fromEntries(Object.entries(body.keepFrom).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
      : undefined;
    const result = await mergeRecordsForTenant(user, { matchId: String(body.matchId), survivorId: String(body.survivorId), loserId: typeof body.loserId === "string" ? body.loserId : null, keepFrom });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "DEDUPE_MATCH_NOT_PENDING") return badRequest("This match is no longer pending review");
    if (error instanceof Error && error.message === "SURVIVOR_NOT_IN_MATCH") return badRequest("The chosen survivor is not one of the matched records");
    if (error instanceof Error && error.message === "NO_LOSER_IN_MATCH") return badRequest("This match has no other record to merge");
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return badRequest("One of these records has already been merged or deleted. Run the scan again.");
    return serverError("Failed to merge records", error);
  }
}
