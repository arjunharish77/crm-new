import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { deleteTicketCategory, saveTicketCategory } from "@/lib/server/internal-tickets/categories";

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveTicketCategory(user, (await params).id, await request.json().catch(() => null)));
  } catch (error) {
    return ticketErrorResponse(error, "The category couldn't be saved. Try again.");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    await deleteTicketCategory(user, (await params).id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The category couldn't be deleted. Try again.");
  }
}
