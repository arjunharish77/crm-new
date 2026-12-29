import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { readTicket } from "@/lib/server/internal-tickets/messages";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    await readTicket(user, (await params).id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The ticket couldn't be marked as read.");
  }
}
