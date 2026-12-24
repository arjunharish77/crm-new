import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { compareDedupeMatchForTenant } from "@/lib/server/dedupe";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

// Two records of a match side by side, before they are merged (?keep=<record id>&other=<record id>).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const search = new URL(request.url).searchParams;
    return NextResponse.json(await compareDedupeMatchForTenant(user, { matchId: id, survivorId: search.get("keep") ?? "", loserId: search.get("other") ?? "" }));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "DEDUPE_MATCH_NOT_PENDING") return badRequest("This match is no longer pending review");
    if (error instanceof Error && error.message === "SURVIVOR_NOT_IN_MATCH") return badRequest("Choose two of the matched records");
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return badRequest("One of these records has already been merged or deleted. Run the scan again.");
    return serverError("Failed to compare the records", error);
  }
}
