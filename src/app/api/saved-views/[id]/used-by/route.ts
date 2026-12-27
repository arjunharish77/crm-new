import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized, userMessage } from "@/lib/server/http";
import { getViewUsedByForTenant } from "@/lib/server/used-by";

// What reads this view (campaigns, journeys, reports …): told to those who may change it, before they do.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json({ uses: await getViewUsedByForTenant(user, (await params).id) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "SAVED_VIEW_NOT_FOUND") return userMessage("This view was deleted, or you can't open it.", 404);
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only the view's owner or an admin can change it.", 403);
    return serverError("Failed to check what uses this view", error);
  }
}
