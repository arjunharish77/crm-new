import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { changeManyTickets } from "@/lib/server/internal-tickets/bulk";

/** One change on up to 100 tickets: { ids, runKey, action, … }. Each is checked by itself. */
export async function POST(request: Request) {
  try {
    return NextResponse.json(await changeManyTickets(await requireInternalUser(request), await request.json().catch(() => null)));
  } catch (error) {
    return ticketErrorResponse(error, "The tickets couldn't be changed. Try again.");
  }
}
