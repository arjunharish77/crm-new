import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { listTickets } from "@/lib/server/internal-tickets/list";
import { ticketFilters } from "@/lib/server/internal-tickets/filters";
import { raiseTicket } from "@/lib/server/internal-tickets/raise";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listTickets(user, ticketFilters(new URL(request.url).searchParams)));
  } catch (error) {
    return ticketErrorResponse(error, "The tickets couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await raiseTicket(user, await request.json().catch(() => null)), { status: 201 });
  } catch (error) {
    return ticketErrorResponse(error, "The ticket couldn't be raised. Try again.");
  }
}
