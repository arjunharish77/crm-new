import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { deleteTicketMessage, earlierVersions, editTicketMessage } from "@/lib/server/internal-tickets/messages";

export async function GET(request: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    // How it read before it was changed or deleted: for admins who may see it.
    const { id, messageId } = await params;
    return NextResponse.json({ versions: await earlierVersions(user, id, messageId) });
  } catch (error) {
    return ticketErrorResponse(error, "The earlier versions couldn't be loaded.");
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, messageId } = await params;
    await editTicketMessage(user, id, messageId, await request.json().catch(() => null));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The message couldn't be changed. Try again.");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id, messageId } = await params;
    await deleteTicketMessage(user, id, messageId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The message couldn't be deleted. Try again.");
  }
}
