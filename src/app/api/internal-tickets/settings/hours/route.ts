import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { saveTicketWorkingHours } from "@/lib/server/internal-tickets/categories";

export async function PUT(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveTicketWorkingHours(user, await request.json().catch(() => null)));
  } catch (error) {
    return ticketErrorResponse(error, "The working hours couldn't be saved. Try again.");
  }
}
