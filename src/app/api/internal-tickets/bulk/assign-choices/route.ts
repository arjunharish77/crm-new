import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { assignChoicesForMany } from "@/lib/server/internal-tickets/actions";

/** Whom many tickets can be assigned to. */
export async function GET(request: Request) {
  try {
    return NextResponse.json(await assignChoicesForMany(await requireInternalUser(request)));
  } catch (error) {
    return ticketErrorResponse(error, "The people couldn't be loaded.");
  }
}
