import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { readTicketMessages, sendTicketMessage } from "@/lib/server/internal-tickets/messages";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { searchParams } = new URL(request.url);
    return NextResponse.json(await readTicketMessages(user, (await params).id, { before: searchParams.get("before"), limit: Number(searchParams.get("limit")) || undefined }));
  } catch (error) {
    return ticketErrorResponse(error, "The messages couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await sendTicketMessage(user, (await params).id, await request.json().catch(() => null)), { status: 201 });
  } catch (error) {
    return ticketErrorResponse(error, "The message couldn't be sent. Try again.");
  }
}
