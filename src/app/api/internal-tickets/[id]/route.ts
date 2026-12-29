import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { readTicketDetail } from "@/lib/server/internal-tickets/list";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await readTicketDetail(user, (await params).id));
  } catch (error) {
    return ticketErrorResponse(error, "The ticket couldn't be loaded. Try again.");
  }
}
