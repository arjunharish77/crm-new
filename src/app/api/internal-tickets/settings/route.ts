import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { readTicketSettings } from "@/lib/server/internal-tickets/categories";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await readTicketSettings(user));
  } catch (error) {
    return ticketErrorResponse(error, "The settings couldn't be loaded. Try again.");
  }
}
