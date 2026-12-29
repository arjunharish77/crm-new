import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { followersOfMany } from "@/lib/server/internal-tickets/bulk";

/** Who follows the ticked tickets: { ids }. Only reads. */
export async function POST(request: Request) {
  try {
    return NextResponse.json(await followersOfMany(await requireInternalUser(request), await request.json().catch(() => null)));
  } catch (error) {
    return ticketErrorResponse(error, "The followers couldn't be loaded.");
  }
}
